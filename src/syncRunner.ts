import {
  isSubscriptionWindowIst,
  shouldRunCatalogInAllMode
} from "./dates.js";
import type { SyncStore } from "./firestore.js";
import {
  computeIposHash,
  MAX_BUNDLE_BYTES,
  mergeIpoCatalogWithStats,
  parseMaxIpos,
  patchCatalogWithIncrementalUpdates,
  trimBundleToByteLimit
} from "./merge.js";
import type { SyncPhases } from "./sources.js";
import type {
  IpoLiveBundleDoc,
  RawIpoRecord,
  RawSubscriptionRecord,
  RunMode,
  SelectionStats,
  SourceFetchResult
} from "./types.js";

/** Refresh unchanged bundle on catalog runs at least every 12h so lastSeenAtMs stays inside the 24h merge window. */
const LAST_SEEN_REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

export interface SyncRunSummary {
  runMode: RunMode;
  phases: SyncPhases;
  sourcesOk: string[];
  sourcesFailed: string[];
  wroteBundle: boolean;
  skippedUnchanged: boolean;
  abortedByDataLossGuard: boolean;
  allSourcesFailed: boolean;
  ipoCount: number;
  bundleBytes: number;
  geminiCallsUsed: number;
  selectionStats?: SelectionStats;
}

export function parseRunMode(raw: string | undefined): RunMode {
  const normalized = (raw ?? "all").trim().toLowerCase();
  if (
    normalized === "all" ||
    normalized === "catalog" ||
    normalized === "gmp" ||
    normalized === "subscription"
  ) {
    return normalized;
  }
  return "all";
}

export function resolvePhasesForRun(
  runMode: RunMode,
  lastCatalogSyncAtMs: number | undefined,
  nowMs: number
): SyncPhases {
  if (runMode === "catalog") {
    return { runCatalog: true, runGmp: false, runSubscription: false };
  }
  if (runMode === "gmp") {
    return { runCatalog: false, runGmp: true, runSubscription: false };
  }
  if (runMode === "subscription") {
    return { runCatalog: false, runGmp: false, runSubscription: true };
  }

  // "all" mode: decide by IST time
  return {
    runCatalog: shouldRunCatalogInAllMode(lastCatalogSyncAtMs, nowMs),
    runGmp: true,
    runSubscription: isSubscriptionWindowIst(nowMs)
  };
}

export interface RunSyncDependencies {
  store: SyncStore;
  fetchSources: (phases: SyncPhases) => Promise<SourceFetchResult[]>;
  getGeminiCallsUsed?: () => number;
  runMode?: RunMode;
  nowMs?: number;
  maxBundleBytes?: number;
  maxIpos?: number;
  log?: (line: string) => void;
}

/**
 * Orchestrates read-before-write sync:
 * 1. Always loads existing ipo_live_bundle/current ipos array as the base list.
 * 2. When runCatalog is false (GMP-only / subscription-only), patches ONLY matched
 *    base items' GMP or subscription fields without re-filtering or shrinking the base list.
 * 3. When runCatalog is true, runs full selection (20-IPO cap and IST windows).
 * 4. Enforces data-loss guard before writing: aborts if new ipos is empty or < 50% of existing count.
 * 5. Emits single-line JSON logs with status, boardType, drop reasons, field coverage, and item source counts.
 */
export async function runSyncPipeline(
  deps: RunSyncDependencies
): Promise<SyncRunSummary> {
  const nowMs = deps.nowMs ?? Date.now();
  const runMode = deps.runMode ?? "all";
  const maxBundleBytes = deps.maxBundleBytes ?? MAX_BUNDLE_BYTES;
  const maxIpos = parseMaxIpos(deps.maxIpos ?? process.env.MAX_IPOS);
  const log = deps.log ?? console.log;

  // 1. Always load existing ipo_live_bundle/current ipos array as the base list regardless of phases
  const [existingBundle, existingMeta] = await Promise.all([
    deps.store.readBundle(),
    deps.store.readMeta()
  ]);
  const baseList = existingBundle?.ipos ?? [];

  const phases = resolvePhasesForRun(
    runMode,
    existingMeta?.lastCatalogSyncAtMs,
    nowMs
  );

  const results = await deps.fetchSources(phases);
  const sourcesOk = results.filter((r) => r.ok).map((r) => r.sourceName).sort();
  const sourcesFailed = results
    .filter((r) => !r.ok)
    .map((r) => r.sourceName)
    .sort();

  const geminiCallsUsed = deps.getGeminiCallsUsed?.() ?? 0;

  // If every source fails, write NOTHING to ipo_live_bundle/current.
  // Only update sourcesFailed and lastError in ipo_live_meta/sync.
  if (sourcesOk.length === 0) {
    const errorSummary = results
      .filter((r) => !r.ok)
      .map((r) => `${r.sourceName}: ${r.error ?? "failed"}`)
      .join("; ")
      .slice(0, 1000);

    await deps.store.writeMeta({
      lastRunMode: runMode,
      sourcesOk: [],
      sourcesFailed,
      lastError: errorSummary || "All sources failed",
      lastEvent: "sync_all_sources_failed",
      lastCatalogSyncAtMs: existingMeta?.lastCatalogSyncAtMs,
      lastBundleHash: existingMeta?.lastBundleHash,
      geminiCallsUsed
    });

    return {
      runMode,
      phases,
      sourcesOk: [],
      sourcesFailed,
      wroteBundle: false,
      skippedUnchanged: false,
      abortedByDataLossGuard: false,
      allSourcesFailed: true,
      ipoCount: baseList.length,
      bundleBytes: 0,
      geminiCallsUsed
    };
  }

  const allIpoRecords: RawIpoRecord[] = [];
  const allSubRecords: RawSubscriptionRecord[] = [];
  for (const r of results) {
    if (!r.ok) continue;
    allIpoRecords.push(...r.ipoRecords);
    allSubRecords.push(...r.subscriptionRecords);
  }

  // 2 & 3. Full selection when runCatalog is true; incremental in-place patch when runCatalog is false
  const { ipos: nextIpos, stats: selectionStats } = phases.runCatalog
    ? mergeIpoCatalogWithStats(baseList, allIpoRecords, allSubRecords, nowMs, maxIpos)
    : patchCatalogWithIncrementalUpdates(baseList, allIpoRecords, allSubRecords, nowMs, maxIpos);

  // Single-line structured JSON log after selection (no secrets, no raw HTML)
  log(
    JSON.stringify({
      event: "ipo_selection",
      runCatalog: phases.runCatalog,
      maxIpos: selectionStats.maxIpos,
      beforeCap: selectionStats.beforeCap,
      afterCap: selectionStats.afterCap,
      byStatus: selectionStats.byStatus,
      byBoardType: selectionStats.byBoardType,
      droppedByReason: selectionStats.droppedByReason,
      fieldCoverage: selectionStats.fieldCoverage,
      source: selectionStats.source
    })
  );

  const candidateDoc: Omit<IpoLiveBundleDoc, "updatedAt"> = {
    version: 1,
    lastSuccessAt: new Date(nowMs).toISOString(),
    sourcesOk,
    sourcesFailed,
    ipos: nextIpos
  };

  const trimmedDoc = trimBundleToByteLimit(candidateDoc, nowMs, maxBundleBytes);
  const bundleBytes = Buffer.byteLength(JSON.stringify(trimmedDoc), "utf8");

  // 4. Data-loss guard: never write an empty array or an array with < 50% as many items as existing
  const existingCount = baseList.length;
  const newCount = trimmedDoc.ipos.length;
  const isShrunkBelowHalf = existingCount > 0 && newCount < existingCount * 0.5;

  if (newCount === 0 || isShrunkBelowHalf) {
    log(
      JSON.stringify({
        event: "sync_aborted_data_loss_guard",
        existingCount,
        newCount,
        runMode,
        runCatalog: phases.runCatalog
      })
    );

    await deps.store.writeMeta({
      lastRunMode: runMode,
      sourcesOk,
      sourcesFailed,
      lastError: `sync_aborted_data_loss_guard: existingCount=${existingCount}, newCount=${newCount}`,
      lastEvent: "sync_aborted_data_loss_guard",
      lastDataLossGuard: {
        event: "sync_aborted_data_loss_guard",
        existingCount,
        newCount,
        atMs: nowMs
      },
      lastCatalogSyncAtMs: existingMeta?.lastCatalogSyncAtMs,
      lastBundleHash: existingMeta?.lastBundleHash,
      geminiCallsUsed
    });

    return {
      runMode,
      phases,
      sourcesOk,
      sourcesFailed,
      wroteBundle: false,
      skippedUnchanged: false,
      abortedByDataLossGuard: true,
      allSourcesFailed: false,
      ipoCount: existingCount,
      bundleBytes: 0,
      geminiCallsUsed,
      selectionStats
    };
  }

  const prevHash = existingBundle ? computeIposHash(existingBundle.ipos) : "";
  const nextHash = computeIposHash(trimmedDoc.ipos);

  const catalogSucceeded =
    phases.runCatalog && results.some((r) => r.kind === "catalog" && r.ok);
  const nextCatalogSyncAtMs = catalogSucceeded
    ? nowMs
    : existingMeta?.lastCatalogSyncAtMs;

  const needsLastSeenRefresh =
    phases.runCatalog &&
    existingBundle !== null &&
    existingBundle.ipos.some(
      (item) =>
        typeof item.lastSeenAtMs !== "number" ||
        !Number.isFinite(item.lastSeenAtMs) ||
        nowMs - item.lastSeenAtMs >= LAST_SEEN_REFRESH_INTERVAL_MS
    );

  if (existingBundle && prevHash === nextHash && !needsLastSeenRefresh) {
    await deps.store.writeMeta({
      lastRunMode: runMode,
      sourcesOk,
      sourcesFailed,
      lastError: "",
      lastEvent: "sync_skipped_unchanged",
      lastCatalogSyncAtMs: nextCatalogSyncAtMs,
      lastBundleHash: nextHash,
      geminiCallsUsed
    });

    return {
      runMode,
      phases,
      sourcesOk,
      sourcesFailed,
      wroteBundle: false,
      skippedUnchanged: true,
      abortedByDataLossGuard: false,
      allSourcesFailed: false,
      ipoCount: trimmedDoc.ipos.length,
      bundleBytes,
      geminiCallsUsed,
      selectionStats
    };
  }

  // Write the updated or newly selected bundle document
  await deps.store.writeBundle(trimmedDoc);
  await deps.store.writeMeta({
    lastRunMode: runMode,
    sourcesOk,
    sourcesFailed,
    lastError: "",
    lastEvent: "sync_complete",
    lastCatalogSyncAtMs: nextCatalogSyncAtMs,
    lastBundleHash: nextHash,
    geminiCallsUsed
  });

  return {
    runMode,
    phases,
    sourcesOk,
    sourcesFailed,
    wroteBundle: true,
    skippedUnchanged: false,
    abortedByDataLossGuard: false,
    allSourcesFailed: false,
    ipoCount: trimmedDoc.ipos.length,
    bundleBytes,
    geminiCallsUsed,
    selectionStats
  };
}
