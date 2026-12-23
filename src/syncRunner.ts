import { applyBseSmeDocumentsToBundle } from "./bseSmeDocuments.js";
import {
  computeIpoStatus,
  getSubscriptionRefreshPhase,
  isIpoListed,
  isListed,
  isSubscriptionWindowIst,
  parseFlexibleDateMs,
  toIstParts
} from "./dates.js";
import type { SyncStore } from "./firestore.js";
import {
  applyListedLiteRecords,
  applyNseIpoDetailsToBundle,
  applyPriceOverridesWithStats,
  applyRegistrarOverridesWithStats,
  areCanonicalSameCompanyWithDates,
  assertNoDuplicatesBeforeWrite,
  canonicalizeOverridesOnLoad,
  cleanAndDedupeBaseList,
  computeDetailFetchNeeds,
  computeIposHash,
  evaluateSubscriptionFreeze,
  finalizePriceBandsForWrite,
  hasLegacyGmpFields,
  hasLegacyGmpSourceNames,
  isClosedSubscriptionFrozen,
  isIpoClosedBeforeTodayIst,
  isItemEffectivelyListed,
  isListedLiteItemShape,
  isSubscriptionOnlySource,
  MAX_BUNDLE_BYTES,
  mergeIpoCatalogWithStats,
  normalizeAnchorInvestorsList,
  parseMaxIposActive,
  parseMaxIposListed,
  patchCatalogWithIncrementalUpdates,
  reconcileIssueSizeChanges,
  resolveStoredLastRealBand,
  sanitizeSourceName,
  stripLegacyGmpFields,
  trimBundleToByteLimit
} from "./merge.js";
import { areSameCompany } from "./normalize.js";
import {
  isLoadedRegistrarOverrides,
  loadRegistrarOverridesFromFile,
  parseRegistrarOverrides,
  type LoadedRegistrarOverrides,
  type RawRegistrarOverridesFile
} from "./registrars.js";
import {
  applyDocumentOverridesToBundle,
  isLoadedDocumentOverrides,
  loadDocumentOverridesFromFile,
  parseDocumentOverrides,
  type LoadedDocumentOverrides,
  type RawDocumentOverridesFile
} from "./documentOverrides.js";
import {
  applyLogoOverridesToBundle,
  isLoadedLogoOverrides,
  loadLogoOverridesFromFile,
  parseLogoOverrides,
  type LoadedLogoOverrides,
  type RawLogoOverridesFile
} from "./logoOverrides.js";
import {
  applyOfferDocumentsToBundle,
  getNeededSebiListTypes,
  needsOfferDocumentScan,
  SEBI_MAX_NOT_MATCHED_LOG
} from "./sebiDocuments.js";
import {
  computeProspectusSummaryCoverage,
  hasStoredDocumentAndCompleteOverview,
  needsProspectusOverview,
  type ProspectusEnrichmentResult,
  type ProspectusTextSummaryStats
} from "./prospectusSummary.js";
import {
  DISABLED_SOURCES,
  getRememberedNseSmeSeries,
  type SyncPhases
} from "./sources.js";
import type {
  BandRestoredNotice,
  BseSmeDocumentFetchResult,
  CatalogTriggerReason,
  InvestorGainDailyTarget,
  IpoBundleItem,
  NseIpoDetailRecord,
  IpoLiveBundleDoc,
  LiveNseSymbolTarget,
  RawIpoRecord,
  RawSubscriptionRecord,
  RunMode,
  SebiListType,
  SebiOfferDocumentFetchResult,
  SelectionStats,
  SourceFetchResult
} from "./types.js";

/** Refresh unchanged bundle on catalog runs at least every 12h so lastSeenAtMs stays inside the 24h merge window. */
const LAST_SEEN_REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

/** Re-run catalog in "all" mode if lastCatalogRunAt is older than 60 minutes. */
export const CATALOG_STALE_WINDOW_MS = 60 * 60 * 1000;

/** Force catalog phase in "all" mode if the stored bundle has fewer than 8 IPOs. */
export const MIN_STORED_IPOS_FOR_CATALOG = 8;

export interface ResolvedSyncPhases extends SyncPhases {
  catalogReason: CatalogTriggerReason;
}

export interface SyncRunSummary {
  runMode: RunMode;
  phases: SyncPhases;
  catalogReason: CatalogTriggerReason;
  sourcesOk: string[];
  sourcesFailed: string[];
  disabledSources: string[];
  sourceErrors: Record<string, string>;
  wroteBundle: boolean;
  skippedUnchanged: boolean;
  abortedByDataLossGuard: boolean;
  allSourcesFailed: boolean;
  ipoCount: number;
  bundleBytes: number;
  geminiCallsUsed: number;
  junkPurged?: number;
  duplicatesMerged?: number;
  selectionStats?: SelectionStats;
}

export function parseRunMode(raw: string | undefined): RunMode {
  const normalized = (raw ?? "all").trim().toLowerCase();
  if (
    normalized === "all" ||
    normalized === "catalog" ||
    normalized === "subscription"
  ) {
    return normalized;
  }
  return "all";
}

export function isManualWorkflowDispatch(
  eventName: string | undefined = process.env.GITHUB_EVENT_NAME
): boolean {
  return (eventName ?? "").trim().toLowerCase() === "workflow_dispatch";
}

/**
 * Parses a timestamp stored in Firestore meta (`lastCatalogRunAt` or `lastCatalogSyncAtMs`),
 * supporting Firestore Timestamp (`toMillis()`), `{ seconds: number }`, `Date`, epoch ms, or ISO string.
 */
export function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
  if (raw && typeof raw === "object") {
    const candidate = raw as {
      toMillis?: () => unknown;
      seconds?: unknown;
      _seconds?: unknown;
    };
    if (typeof candidate.toMillis === "function") {
      const ms = candidate.toMillis();
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) {
        return ms;
      }
    }
    const sec =
      typeof candidate.seconds === "number"
        ? candidate.seconds
        : typeof candidate._seconds === "number"
          ? candidate._seconds
          : undefined;
    if (sec !== undefined && Number.isFinite(sec) && sec > 0) {
      return sec * 1000;
    }
  }
  return undefined;
}

/**
 * Formats a concise, sanitized per-source diagnostic string for `ipo_live_meta/sync.sourceErrors`.
 * Never includes secrets, URLs, or HTML payloads.
 */
export function formatSourceDiagnostic(result: SourceFetchResult): string {
  if (result.ok) {
    const rows = result.ipoRecords.length + result.subscriptionRecords.length;
    return `ok (${rows} rows)`;
  }

  if (result.skippedBlocked) {
    return result.httpStatus ? `blocked (HTTP ${result.httpStatus})` : "blocked";
  }

  const raw = (result.error ?? "").trim();

  // Check for non-2xx HTTP status codes (e.g., HTTP 403, HTTP 429, HTTP 503)
  const httpMatch = raw.match(/\bHTTP\s*([345]\d{2})\b/i);
  if (httpMatch) {
    return `HTTP ${httpMatch[1]}`;
  }

  // Timeout / abort errors
  if (/timeout|timed\s*out|aborted|ETIMEDOUT|TimeoutError|AbortError/i.test(raw)) {
    return "timeout";
  }

  // HTTP 200 empty response or 0 rows parsed
  if (
    /0\s+valid|0\s+rows|empty\s+.*payload|empty\s+response|HTTP\s*200\s*\/\s*empty/i.test(raw)
  ) {
    return "0 rows parsed";
  }

  // Sanitized short fallback (strip HTML, URLs, and key/token/secret patterns)
  const sanitized = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/(?:bearer|token|api[_-]?key|secret|password|authorization|cookie)\s*[:=]\s*\S+/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);

  return sanitized || "fetch error";
}

export function buildSourceErrorsMap(
  results: SourceFetchResult[]
): Record<string, string> {
  const entries = [...results]
    .sort((a, b) => sanitizeSourceName(a.sourceName).localeCompare(sanitizeSourceName(b.sourceName)))
    .map((r) => [sanitizeSourceName(r.sourceName), formatSourceDiagnostic(r)] as const);
  return Object.fromEntries(entries);
}

export interface ResolvePhasesOptions {
  isManualDispatch?: boolean;
  storedIpoCount?: number;
}

/**
 * Resolves which phases run and records the exact `catalogReason`:
 * - RUN_MODE === "catalog" -> runCatalog: true ("run_mode_catalog")
 * - RUN_MODE === "subscription" -> runCatalog: false ("skipped_non_catalog_mode")
 * - RUN_MODE === "all" -> runCatalog: true if ANY of:
 *   1. Manual workflow_dispatch ("manual_workflow_dispatch")
 *   2. lastCatalogRunAt is missing ("last_catalog_missing")
 *   3. lastCatalogRunAt is older than 60 minutes ("last_catalog_stale")
 *   4. Stored bundle has fewer than 8 IPOs ("bundle_below_min_ipos")
 */
export function resolvePhasesForRun(
  runMode: RunMode,
  lastCatalogRunAtMs: number | undefined,
  nowMs: number,
  options: ResolvePhasesOptions = {}
): ResolvedSyncPhases {
  if (runMode === "catalog") {
    return {
      runCatalog: true,
      runSubscription: false,
      catalogReason: "run_mode_catalog"
    };
  }
  if (runMode === "subscription") {
    return {
      runCatalog: false,
      runSubscription: true,
      catalogReason: "skipped_non_catalog_mode"
    };
  }

  // "all" mode
  let runCatalog = false;
  let catalogReason: CatalogTriggerReason = "skipped_recent_catalog";

  if (options.isManualDispatch) {
    runCatalog = true;
    catalogReason = "manual_workflow_dispatch";
  } else if (lastCatalogRunAtMs === undefined || lastCatalogRunAtMs <= 0) {
    runCatalog = true;
    catalogReason = "last_catalog_missing";
  } else if (nowMs - lastCatalogRunAtMs >= CATALOG_STALE_WINDOW_MS) {
    runCatalog = true;
    catalogReason = "last_catalog_stale";
  } else if (
    options.storedIpoCount !== undefined &&
    options.storedIpoCount < MIN_STORED_IPOS_FOR_CATALOG
  ) {
    runCatalog = true;
    catalogReason = "bundle_below_min_ipos";
  }

  return {
    runCatalog,
    runSubscription: isSubscriptionWindowIst(nowMs),
    catalogReason
  };
}

export interface FetchSourcesContext {
  liveNseSymbols: LiveNseSymbolTarget[];
  rememberedSmeSeries?: string | null;
  dailySubTargets?: InvestorGainDailyTarget[];
  existingItems?: readonly IpoBundleItem[];
}

export interface RunSyncDependencies {
  store: SyncStore;
  fetchSources: (
    phases: SyncPhases,
    context?: FetchSourcesContext
  ) => Promise<SourceFetchResult[]>;
  fetchOfferDocuments?: (listTypes?: readonly SebiListType[]) => Promise<SebiOfferDocumentFetchResult>;
  fetchBseSmeDocuments?: () => Promise<BseSmeDocumentFetchResult>;
  enrichProspectusSummaries?: (
    items: IpoBundleItem[],
    log?: (line: string) => void,
    nowMs?: number,
    queuePosition?: number
  ) => Promise<ProspectusEnrichmentResult>;
  getGeminiCallsUsed?: () => number;
  runMode?: RunMode;
  isManualDispatch?: boolean;
  nowMs?: number;
  maxBundleBytes?: number;
  maxIpos?: number;
  maxIposActive?: number;
  maxIposListed?: number;
  registrarOverrides?: RawRegistrarOverridesFile | LoadedRegistrarOverrides;
  registrarOverridesPath?: string;
  documentOverrides?: RawDocumentOverridesFile | LoadedDocumentOverrides;
  documentOverridesPath?: string;
  logoOverrides?: RawLogoOverridesFile | LoadedLogoOverrides;
  logoOverridesPath?: string;
  log?: (line: string) => void;
}

/**
 * Orchestrates read-before-write sync:
 * 1. Always loads existing ipo_live_bundle/current ipos array as the base list.
 * 2. Decides whether to run catalog based on RUN_MODE, manual workflow_dispatch,
 *    lastCatalogRunAt staleness (>60m or missing), and stored bundle size (<8 IPOs).
 * 3. When runCatalog is false (subscription-only), patches ONLY matched
 *    base items' subscription fields without re-filtering or shrinking the base list.
 * 4. When runCatalog is true, runs full selection (MAX_IPOS_ACTIVE + MAX_IPOS_LISTED and IST windows)
 *    and stores lastCatalogRunAt in ipo_live_meta/sync whenever the catalog phase completes (even if unchanged).
 * 5. Enforces data-loss guard before writing: aborts if new ipos is empty or < 50% of existing count.
 * 6. Writes sanitized per-source diagnostics (sourceErrors) to ipo_live_meta/sync.
 */
export async function runSyncPipeline(
  deps: RunSyncDependencies
): Promise<SyncRunSummary> {
  const nowMs = deps.nowMs ?? Date.now();
  const runMode = deps.runMode ?? parseRunMode(process.env.RUN_MODE);
  const manualDispatch = deps.isManualDispatch ?? isManualWorkflowDispatch();
  const maxBundleBytes = deps.maxBundleBytes ?? MAX_BUNDLE_BYTES;
  const maxIposActive = parseMaxIposActive(
    deps.maxIposActive ?? deps.maxIpos ?? process.env.MAX_IPOS_ACTIVE ?? process.env.MAX_IPOS
  );
  const maxIposListed = parseMaxIposListed(deps.maxIposListed ?? process.env.MAX_IPOS_LISTED);
  const log = deps.log ?? console.log;

  // 1. Always load existing ipo_live_bundle/current ipos array as the base list regardless of phases
  const [existingBundle, existingMeta, rawOverrides] = await Promise.all([
    deps.store.readBundle(),
    deps.store.readMeta(),
    deps.store.readOverrides ? deps.store.readOverrides() : Promise.resolve([])
  ]);
  const overrides = canonicalizeOverridesOnLoad(rawOverrides);
  const fileRegistrarOverrides: LoadedRegistrarOverrides =
    deps.registrarOverrides !== undefined
      ? isLoadedRegistrarOverrides(deps.registrarOverrides)
        ? deps.registrarOverrides
        : parseRegistrarOverrides(deps.registrarOverrides, log)
      : loadRegistrarOverridesFromFile(deps.registrarOverridesPath, log);
  const rawBaseList = existingBundle?.ipos ?? [];
  const existingHadLegacyGmpFields =
    hasLegacyGmpFields(rawBaseList) ||
    hasLegacyGmpSourceNames(rawBaseList, existingBundle ?? undefined);
  const strippedBaseList = rawBaseList.map(stripLegacyGmpFields);

  // Requirement A: On EVERY run mode (catalog, subscription, all), purge junk and
  // re-run canonical dedupe on the stored base list BEFORE any other step.
  const baseCleanup = cleanAndDedupeBaseList(strippedBaseList, nowMs);
  const baseList = baseCleanup.cleaned;

  if (baseCleanup.purgedIds.length > 0) {
    log(
      JSON.stringify({
        event: "purgedJunkRecords",
        count: baseCleanup.purgedIds.length,
        ids: baseCleanup.purgedIds
      })
    );
  }
  for (const dropped of baseCleanup.droppedNonIpo) {
    log(
      JSON.stringify({
        event: "droppedNonIpo",
        id: dropped.id,
        companyName: dropped.companyName
      })
    );
  }

  const lastCatalogRunAtMs =
    parseTimestampMs(existingMeta?.lastCatalogRunAt) ??
    parseTimestampMs(existingMeta?.lastCatalogSyncAtMs);

  const resolvedPhases = resolvePhasesForRun(runMode, lastCatalogRunAtMs, nowMs, {
    isManualDispatch: manualDispatch,
    storedIpoCount: baseList.length
  });

  // Requirement C: In "all" mode, also run a final subscription refresh when any
  // closing/closed IPO still needs its post-17:30 IST evening (17:30-20:00 IST)
  // or next-morning first run (06:00-12:00 IST).
  const istNow = toIstParts(nowMs);
  const minutesOfDay = istNow.hour * 60 + istNow.minute;
  const needsPostCloseRefresh =
    runMode === "all" &&
    baseList.some((item) => {
      if (isItemEffectivelyListed(item, nowMs)) return false;
      const phase = getSubscriptionRefreshPhase(item, nowMs);
      if (phase === "post_close_evening") {
        return minutesOfDay >= 17 * 60 + 30 && minutesOfDay <= 20 * 60;
      }
      if (phase === "post_close_next_morning") {
        return minutesOfDay >= 6 * 60 && minutesOfDay < 12 * 60;
      }
      return false;
    });

  const phases: SyncPhases = {
    runCatalog: resolvedPhases.runCatalog,
    runSubscription: resolvedPhases.runSubscription || needsPostCloseRefresh
  };
  const catalogReason = resolvedPhases.catalogReason;

  // Outside subscription hours when catalog is fresh: nothing to fetch,
  // EXCEPT if existing stored items carried legacy GMP fields, junk, duplicates, or non-lite listed items, persist the cleaned bundle.
  if (!phases.runCatalog && !phases.runSubscription) {
    const hasNonLiteListed = rawBaseList.some(
      (item) =>
        isItemEffectivelyListed(item, nowMs) &&
        (!isListedLiteItemShape(item) ||
          (item.sources ?? []).some((s) => isSubscriptionOnlySource(s)))
    );
    const hasRestorablePriceBand = baseList.some((item) => {
      if (isItemEffectivelyListed(item, nowMs)) return false;
      const { lastRealPriceLow, lastRealPriceHigh } = resolveStoredLastRealBand(item);
      const hasCurrentReal = item.priceLow > 0 && item.priceHigh > item.priceLow;
      return (
        (!hasCurrentReal && lastRealPriceLow > 0 && lastRealPriceHigh > lastRealPriceLow) ||
        (hasCurrentReal && Boolean(item.priceBandIncomplete))
      );
    });
    const previewPriceOverride = applyPriceOverridesWithStats(baseList, overrides, nowMs);
    const hasOverridePriceChange = previewPriceOverride.items.some((next, idx) => {
      const prev = baseList[idx];
      return (
        next.priceLow !== prev.priceLow ||
        next.priceHigh !== prev.priceHigh ||
        Boolean(next.priceBandIncomplete) !== Boolean(prev.priceBandIncomplete) ||
        (next.lastRealPriceLow ?? 0) !== (prev.lastRealPriceLow ?? 0) ||
        (next.lastRealPriceHigh ?? 0) !== (prev.lastRealPriceHigh ?? 0)
      );
    });
    const needsCleanupWrite =
      existingHadLegacyGmpFields ||
      baseCleanup.junkPurged > 0 ||
      baseCleanup.duplicatesMerged > 0 ||
      hasNonLiteListed ||
      hasRestorablePriceBand ||
      hasOverridePriceChange;

    if (existingBundle && needsCleanupWrite && baseList.length > 0) {
      log(
        JSON.stringify({
          event: "dedupe_and_purge_summary",
          duplicatesMerged: baseCleanup.duplicatesMerged,
          junkPurged: baseCleanup.junkPurged
        })
      );
      const cleanupRestored: BandRestoredNotice[] = [];
      const cleanedBands = finalizePriceBandsForWrite(baseList, (notice) =>
        cleanupRestored.push(notice)
      );
      const cleanupPriceOverrides = applyPriceOverridesWithStats(cleanedBands, overrides, nowMs);
      const cleanupLiteResult = applyListedLiteRecords(cleanupPriceOverrides.items, nowMs);
      const cleanedIpos = cleanupLiteResult.items;
      for (const restored of cleanupRestored) {
        log(
          JSON.stringify({
            event: "bandRestoredFromHistory",
            ...restored
          })
        );
      }
      for (const applied of cleanupPriceOverrides.applied) {
        log(
          JSON.stringify({
            event: "overridePriceApplied",
            id: applied.id,
            companyName: applied.companyName,
            priceLow: applied.priceLow,
            priceHigh: applied.priceHigh
          })
        );
      }
      log(
        JSON.stringify({
          event: "listedLiteApplied",
          count: cleanupLiteResult.count
        })
      );
      const sanitizedPrevOk = Array.from(
        new Set((existingBundle.sourcesOk ?? []).map(sanitizeSourceName))
      ).sort();
      const sanitizedPrevFailed = Array.from(
        new Set((existingBundle.sourcesFailed ?? []).map(sanitizeSourceName))
      ).sort();
      const cleanedDoc = trimBundleToByteLimit(
        {
          version: existingBundle.version ?? 1,
          lastSuccessAt: new Date(nowMs).toISOString(),
          sourcesOk: sanitizedPrevOk,
          sourcesFailed: sanitizedPrevFailed,
          ipos: cleanedIpos
        },
        nowMs,
        maxBundleBytes
      );
      assertNoDuplicatesBeforeWrite(cleanedDoc.ipos);
      const bundleBytes = Buffer.byteLength(JSON.stringify(cleanedDoc), "utf8");
      const nextHash = computeIposHash(cleanedDoc.ipos);
      await deps.store.writeBundle(cleanedDoc);
      await deps.store.writeMeta({
        lastRunMode: runMode,
        sourcesOk: sanitizedPrevOk,
        sourcesFailed: sanitizedPrevFailed,
        sourceErrors: existingMeta?.sourceErrors ?? {},
        lastError: "",
        lastEvent: existingHadLegacyGmpFields
          ? "sync_cleaned_legacy_fields"
          : "sync_cleaned_base_list",
        lastCatalogReason: catalogReason,
        lastCatalogRunAt: existingMeta?.lastCatalogRunAt,
        lastCatalogSyncAtMs: existingMeta?.lastCatalogSyncAtMs,
        lastBundleHash: nextHash,
        ...(existingMeta?.prospectusQueuePosition !== undefined
          ? { prospectusQueuePosition: existingMeta.prospectusQueuePosition }
          : {}),
        geminiCallsUsed: deps.getGeminiCallsUsed?.() ?? 0
      });
      const cleanedSummary: SyncRunSummary = {
        runMode,
        phases,
        catalogReason,
        sourcesOk: [],
        sourcesFailed: [],
        disabledSources: [...DISABLED_SOURCES],
        sourceErrors: {},
        wroteBundle: true,
        skippedUnchanged: false,
        abortedByDataLossGuard: false,
        allSourcesFailed: false,
        ipoCount: cleanedDoc.ipos.length,
        bundleBytes,
        geminiCallsUsed: deps.getGeminiCallsUsed?.() ?? 0,
        junkPurged: baseCleanup.junkPurged,
        duplicatesMerged: baseCleanup.duplicatesMerged
      };
      log(JSON.stringify({ event: "sync_complete", ...cleanedSummary }));
      return cleanedSummary;
    }

    const noopSummary: SyncRunSummary = {
      runMode,
      phases,
      catalogReason,
      sourcesOk: [],
      sourcesFailed: [],
      disabledSources: [...DISABLED_SOURCES],
      sourceErrors: {},
      wroteBundle: false,
      skippedUnchanged: true,
      abortedByDataLossGuard: false,
      allSourcesFailed: false,
      ipoCount: baseList.length,
      bundleBytes: 0,
      geminiCallsUsed: deps.getGeminiCallsUsed?.() ?? 0,
      junkPurged: baseCleanup.junkPurged,
      duplicatesMerged: baseCleanup.duplicatesMerged
    };
    log(JSON.stringify({ event: "sync_complete", ...noopSummary }));
    return noopSummary;
  }

  const liveNseSymbols: LiveNseSymbolTarget[] = baseList
    .filter(
      (item) =>
        !isItemEffectivelyListed(item, nowMs) &&
        Boolean(item.nseSymbol && item.nseSymbol.trim()) &&
        computeIpoStatus(item, nowMs, item.status) === "LIVE"
    )
    .map((item) => ({
      symbol: item.nseSymbol!.trim(),
      companyName: item.companyName,
      boardType: item.boardType,
      ...(item.smeExchange ? { smeExchange: item.smeExchange } : {})
    }));

  const dailySubTargets: InvestorGainDailyTarget[] = [];
  for (const item of baseList) {
    if (!item.subscriptionPagePath || !item.subscriptionPagePath.trim()) continue;
    const needs = computeDetailFetchNeeds(item, nowMs, phases.runSubscription);
    if (needs.isListed) continue;
    if (!needs.needDaily && !needs.needEmp && !needs.needAnchor) continue;
    dailySubTargets.push({
      companyName: item.companyName,
      boardType: item.boardType,
      ...(item.smeExchange ? { smeExchange: item.smeExchange } : {}),
      ...(item.investorgainId ? { investorgainId: item.investorgainId } : {}),
      subscriptionPagePath: item.subscriptionPagePath.trim(),
      needDaily: needs.needDaily,
      needEmp: needs.needEmp,
      needAnchor: needs.needAnchor
    });
  }

  const rawResults = await deps.fetchSources(phases, {
    liveNseSymbols,
    rememberedSmeSeries: existingMeta?.nseSmeSeries ?? null,
    dailySubTargets,
    existingItems: baseList
  });
  const results = rawResults.map((r) => ({
    ...r,
    sourceName: sanitizeSourceName(r.sourceName),
    ipoRecords: r.ipoRecords.map((rec) => ({ ...rec, source: sanitizeSourceName(rec.source) })),
    subscriptionRecords: r.subscriptionRecords.map((rec) => ({
      ...rec,
      source: sanitizeSourceName(rec.source)
    })),
    ...(r.subscriptionDebug
      ? {
          subscriptionDebug: {
            ...r.subscriptionDebug,
            source: sanitizeSourceName(r.subscriptionDebug.source)
          }
        }
      : {})
  }));
  const nextNseSmeSeries = getRememberedNseSmeSeries() ?? existingMeta?.nseSmeSeries;
  const sourcesOk = Array.from(new Set(results.filter((r) => r.ok).map((r) => r.sourceName))).sort();
  // Blocked NSE sources (403/429) are skipped cleanly and do NOT count as failed sources.
  const sourcesFailed = Array.from(
    new Set(results.filter((r) => !r.ok && !r.skippedBlocked).map((r) => r.sourceName))
  ).sort();
  const sourceErrors = buildSourceErrorsMap(results);

  // Per-source parse coverage log (rows parsed + how many have open, close, allotment, listing dates)
  for (const r of results) {
    let withOpenDate = 0;
    let withCloseDate = 0;
    let withAllotmentDate = 0;
    let withListingDate = 0;
    for (const rec of r.ipoRecords) {
      if (rec.openDate) withOpenDate += 1;
      if (rec.closeDate) withCloseDate += 1;
      if (rec.allotmentDate) withAllotmentDate += 1;
      if (rec.listingDate) withListingDate += 1;
    }
    log(
      JSON.stringify({
        event: "source_parsed",
        source: r.sourceName,
        kind: r.kind,
        ok: r.ok,
        ...(r.httpStatus !== undefined ? { httpStatus: r.httpStatus } : {}),
        rowsParsed: r.ipoRecords.length + r.subscriptionRecords.length,
        ipoRowsParsed: r.ipoRecords.length,
        subscriptionRowsParsed: r.subscriptionRecords.length,
        withOpenDate,
        withCloseDate,
        withAllotmentDate,
        withListingDate,
        diagnostic: sourceErrors[r.sourceName]
      })
    );
  }

  let geminiCallsUsed = deps.getGeminiCallsUsed?.() ?? 0;

  // If every source fails, write NOTHING to ipo_live_bundle/current.
  // Only update sourcesFailed, sourceErrors, and lastError in ipo_live_meta/sync.
  if (sourcesOk.length === 0) {
    const errorSummary = results
      .filter((r) => !r.ok)
      .map((r) => `${r.sourceName}: ${formatSourceDiagnostic(r)}`)
      .join("; ")
      .slice(0, 1000);

    await deps.store.writeMeta({
      lastRunMode: runMode,
      sourcesOk: [],
      sourcesFailed,
      sourceErrors,
      lastError: errorSummary || "All sources failed",
      lastEvent: "sync_all_sources_failed",
      lastCatalogReason: catalogReason,
      lastCatalogRunAt: existingMeta?.lastCatalogRunAt,
      lastCatalogSyncAtMs: existingMeta?.lastCatalogSyncAtMs,
      lastBundleHash: existingMeta?.lastBundleHash,
      ...(nextNseSmeSeries ? { nseSmeSeries: nextNseSmeSeries } : {}),
      ...(existingMeta?.prospectusQueuePosition !== undefined
        ? { prospectusQueuePosition: existingMeta.prospectusQueuePosition }
        : {}),
      geminiCallsUsed
    });

    const allFailedSummary: SyncRunSummary = {
      runMode,
      phases,
      catalogReason,
      sourcesOk: [],
      sourcesFailed,
      disabledSources: [...DISABLED_SOURCES],
      sourceErrors,
      wroteBundle: false,
      skippedUnchanged: false,
      abortedByDataLossGuard: false,
      allSourcesFailed: true,
      ipoCount: baseList.length,
      bundleBytes: 0,
      geminiCallsUsed
    };
    log(JSON.stringify({ event: "sync_complete", ...allFailedSummary }));
    return allFailedSummary;
  }

  const allIpoRecords: RawIpoRecord[] = [];
  const allSubRecords: RawSubscriptionRecord[] = [];
  for (const r of results) {
    if (!r.ok) continue;
    allIpoRecords.push(...r.ipoRecords);
    allSubRecords.push(...r.subscriptionRecords);
  }

  // 2 & 3. Full selection when runCatalog is true; incremental in-place patch when runCatalog is false
  const mergeResult = phases.runCatalog
    ? mergeIpoCatalogWithStats(
        baseList,
        allIpoRecords,
        allSubRecords,
        nowMs,
        maxIposActive,
        phases.runSubscription,
        maxIposListed,
        overrides
      )
    : patchCatalogWithIncrementalUpdates(
        baseList,
        allSubRecords,
        nowMs,
        maxIposActive,
        phases.runSubscription,
        maxIposListed
      );
  // Final write step ONLY: strip any legacy GMP fields, restore/normalize price bands,
  // apply published admin price overrides (ipo_overrides), and enforce registrar invariants
  // (with registrars/overrides.json and ipo_overrides always winning)
  const finalizeBandRestored: BandRestoredNotice[] = [];
  const finalizedBands = finalizePriceBandsForWrite(mergeResult.ipos, (notice) =>
    finalizeBandRestored.push(notice)
  );
  const priceOverrideResult = applyPriceOverridesWithStats(finalizedBands, overrides, nowMs);
  const registrarResult = applyRegistrarOverridesWithStats(
    priceOverrideResult.items,
    overrides,
    fileRegistrarOverrides,
    nowMs
  );
  const allNseIpoDetails: NseIpoDetailRecord[] = [];
  if (phases.runCatalog) {
    for (const r of results) {
      if (r.ok && r.nseIpoDetails && r.nseIpoDetails.length > 0) {
        allNseIpoDetails.push(...r.nseIpoDetails);
      }
    }
  }
  const nseDetailApplied = phases.runCatalog && allNseIpoDetails.length > 0
    ? applyNseIpoDetailsToBundle(
        registrarResult.items,
        allNseIpoDetails,
        overrides,
        fileRegistrarOverrides,
        nowMs,
        log
      )
    : { items: registrarResult.items, appliedIds: [], registrarMismatchCount: 0 };
  const issueSizeReconciled = reconcileIssueSizeChanges({
    previousItems: baseList,
    nextItems: nseDetailApplied.items,
    recordedChanges: mergeResult.issueSizeChanged,
    ipoRecords: allIpoRecords,
    subRecords: allSubRecords,
    nowMs
  });
  const activeBeforeDocs = issueSizeReconciled.items.filter((item) => !isListed(item, nowMs));
  const docScanCandidates = activeBeforeDocs.filter((item) => needsOfferDocumentScan(item, nowMs));
  const neededSebiListTypes = getNeededSebiListTypes(docScanCandidates, nowMs);
  const fetchPlanNeedDocuments = docScanCandidates.length;
  const fetchPlanNeedBandOrLot = activeBeforeDocs.filter(
    (item) =>
      item.priceBandIncomplete === true ||
      !(item.priceLow > 0 && item.priceHigh > item.priceLow) ||
      !(item.lotSize > 0)
  ).length;
  const fetchPlanSkippedAlreadyComplete = activeBeforeDocs.filter(
    (item) => !needsOfferDocumentScan(item, nowMs) && hasStoredDocumentAndCompleteOverview(item, nowMs)
  ).length;

  let fetchedOfferDocs: SebiOfferDocumentFetchResult | null = null;
  let documentScanSent = 0;
  if (phases.runCatalog && deps.fetchOfferDocuments && docScanCandidates.length > 0) {
    documentScanSent = docScanCandidates.length;
    try {
      fetchedOfferDocs = await deps.fetchOfferDocuments(neededSebiListTypes);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(
        JSON.stringify({
          event: "sebi_documents_fetch_error",
          error: message.slice(0, 200)
        })
      );
    }
  }
  const offerDocsResult = applyOfferDocumentsToBundle(
    issueSizeReconciled.items,
    fetchedOfferDocs?.documents ?? [],
    nowMs,
    log
  );
  let itemsAfterBseDocs = offerDocsResult.items;
  if (phases.runCatalog && deps.fetchBseSmeDocuments) {
    const hasSmeCandidates = itemsAfterBseDocs.some(
      (item) => item.boardType === "SME" && !isListed(item, nowMs)
    );
    if (hasSmeCandidates) {
      let fetchedBseDocs: BseSmeDocumentFetchResult | null = null;
      try {
        fetchedBseDocs = await deps.fetchBseSmeDocuments();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(
          JSON.stringify({
            event: "bse_sme_documents",
            ok: false,
            status: 0,
            first200chars: message.slice(0, 200)
          })
        );
      }
      if (fetchedBseDocs?.ok && fetchedBseDocs.documents.length > 0) {
        itemsAfterBseDocs = applyBseSmeDocumentsToBundle(
          itemsAfterBseDocs,
          fetchedBseDocs.documents,
          nowMs,
          log
        ).items;
      }
    }
  }
  let docOverridesResult = {
    items: itemsAfterBseDocs,
    appliedIds: [] as string[],
    appliedEntries: [] as Array<{
      id: string;
      companyName: string;
      documentTypes: string[];
      documentsSource: string;
    }>
  };
  if (phases.runCatalog) {
    const loadedDocumentOverrides: LoadedDocumentOverrides =
      deps.documentOverrides !== undefined
        ? isLoadedDocumentOverrides(deps.documentOverrides)
          ? deps.documentOverrides
          : parseDocumentOverrides(deps.documentOverrides, log)
        : loadDocumentOverridesFromFile(deps.documentOverridesPath, log);
    docOverridesResult = applyDocumentOverridesToBundle(
      itemsAfterBseDocs,
      loadedDocumentOverrides,
      nowMs
    );
  }
  const loadedLogoOverrides: LoadedLogoOverrides =
    deps.logoOverrides !== undefined
      ? isLoadedLogoOverrides(deps.logoOverrides)
        ? deps.logoOverrides
        : parseLogoOverrides(deps.logoOverrides, log)
      : loadLogoOverridesFromFile(deps.logoOverridesPath, log);
  const logoOverridesResult = applyLogoOverridesToBundle(
    docOverridesResult.items,
    loadedLogoOverrides,
    nowMs
  );
  const existingProspectusQueuePosition =
    typeof existingMeta?.prospectusQueuePosition === "number" &&
    Number.isInteger(existingMeta.prospectusQueuePosition) &&
    existingMeta.prospectusQueuePosition >= 0
      ? existingMeta.prospectusQueuePosition
      : 0;
  let nextProspectusQueuePosition = existingProspectusQueuePosition;
  let prospectusSummaryStats: ProspectusTextSummaryStats = {
    idsProcessed: [],
    pagesFound: [],
    geminiCallsUsed: 0,
    rejected: []
  };

  const finalIssueSizeChanged = issueSizeReconciled.issueSizeChanged;
  const finalKeptStoredValue = [
    ...mergeResult.keptStoredValue,
    ...issueSizeReconciled.keptStoredValue
  ];
  const overridesApplied = registrarResult.overridesApplied;
  const selectionStats = mergeResult.stats;
  const totalJunkPurged = baseCleanup.junkPurged;
  const totalDuplicatesMerged = baseCleanup.duplicatesMerged + mergeResult.duplicatesMerged;

  const listedLiteResult = applyListedLiteRecords(logoOverridesResult.items, nowMs);

  const firstCandidateDoc: Omit<IpoLiveBundleDoc, "updatedAt"> = {
    version: 1,
    lastSuccessAt: new Date(nowMs).toISOString(),
    sourcesOk,
    sourcesFailed,
    ipos: listedLiteResult.items
  };
  const firstTrimmedDoc = trimBundleToByteLimit(firstCandidateDoc, nowMs, maxBundleBytes);

  // 4. Data-loss guard: compare against the cleaned, deduplicated base count (`baseList.length`),
  // so purging junk or collapsing duplicates never triggers an abort.
  const existingCount = baseList.length;
  const newCount = firstTrimmedDoc.ipos.length;
  const isShrunkBelowHalf = existingCount > 0 && newCount < existingCount * 0.5;

  if (newCount === 0 || isShrunkBelowHalf) {
    log(
      JSON.stringify({
        event: "sync_aborted_data_loss_guard",
        existingCount,
        newCount,
        runMode,
        runCatalog: phases.runCatalog,
        catalogReason
      })
    );

    await deps.store.writeMeta({
      lastRunMode: runMode,
      sourcesOk,
      sourcesFailed,
      sourceErrors,
      lastError: `sync_aborted_data_loss_guard: existingCount=${existingCount}, newCount=${newCount}`,
      lastEvent: "sync_aborted_data_loss_guard",
      lastCatalogReason: catalogReason,
      lastDataLossGuard: {
        event: "sync_aborted_data_loss_guard",
        existingCount,
        newCount,
        atMs: nowMs
      },
      lastCatalogRunAt: existingMeta?.lastCatalogRunAt,
      lastCatalogSyncAtMs: existingMeta?.lastCatalogSyncAtMs,
      lastBundleHash: existingMeta?.lastBundleHash,
      ...(nextNseSmeSeries ? { nseSmeSeries: nextNseSmeSeries } : {}),
      ...(existingMeta?.prospectusQueuePosition !== undefined
        ? { prospectusQueuePosition: existingMeta.prospectusQueuePosition }
        : {}),
      geminiCallsUsed
    });

    const abortSummary: SyncRunSummary = {
      runMode,
      phases,
      catalogReason,
      sourcesOk,
      sourcesFailed,
      disabledSources: [...DISABLED_SOURCES],
      sourceErrors,
      wroteBundle: false,
      skippedUnchanged: false,
      abortedByDataLossGuard: true,
      allSourcesFailed: false,
      ipoCount: existingCount,
      bundleBytes: 0,
      geminiCallsUsed,
      junkPurged: totalJunkPurged,
      duplicatesMerged: totalDuplicatesMerged,
      selectionStats
    };
    log(
      JSON.stringify({
        event: "sync_complete",
        ...abortSummary
      })
    );
    return abortSummary;
  }

  // Requirement A.4: Assert no two items share a canonical name or an id before writing
  assertNoDuplicatesBeforeWrite(firstTrimmedDoc.ipos);

  const prevHash = existingBundle ? computeIposHash(baseList) : "";
  const firstHash = computeIposHash(firstTrimmedDoc.ipos);

  const needsLastSeenRefresh =
    phases.runCatalog &&
    existingBundle !== null &&
    baseList.some(
      (item) =>
        !isItemEffectivelyListed(item, nowMs) &&
        (typeof item.lastSeenAtMs !== "number" ||
          !Number.isFinite(item.lastSeenAtMs) ||
          nowMs - item.lastSeenAtMs >= LAST_SEEN_REFRESH_INTERVAL_MS)
    );

  const rawHasNonLiteListed = rawBaseList.some(
    (item) =>
      isItemEffectivelyListed(item, nowMs) &&
      (!isListedLiteItemShape(item) ||
        (item.sources ?? []).some((s) => isSubscriptionOnlySource(s)))
  );

  // 1. WRITE THE BUNDLE FIRST: write ipo_live_bundle/current as soon as catalog + subscription merge
  // completes, BEFORE any prospectus or Gemini step, so prospectus failures/timeouts never block it.
  const shouldSkipFirstWrite = Boolean(
    existingBundle &&
      !existingHadLegacyGmpFields &&
      !rawHasNonLiteListed &&
      totalJunkPurged === 0 &&
      totalDuplicatesMerged === 0 &&
      prevHash === firstHash &&
      !needsLastSeenRefresh
  );
  let wroteFirstBundle = false;
  if (!shouldSkipFirstWrite) {
    await deps.store.writeBundle(firstTrimmedDoc);
    wroteFirstBundle = true;
  }

  // 2. Run the prospectus summary step wrapped in try/catch; write the bundle a second time ONLY
  // if the summary step actually changed any item.
  let finalTrimmedDoc = firstTrimmedDoc;
  let finalHash = firstHash;
  let wroteSecondBundle = false;

  const fetchPlanNeedOverview = firstTrimmedDoc.ipos.filter(
    (item) => !isListed(item, nowMs) && needsProspectusOverview(item, nowMs)
  ).length;

  if (phases.runCatalog && deps.enrichProspectusSummaries) {
    try {
      const prospectusResult = await deps.enrichProspectusSummaries(
        firstTrimmedDoc.ipos,
        log,
        nowMs,
        existingProspectusQueuePosition
      );
      prospectusSummaryStats = prospectusResult.summary;
      if (
        typeof prospectusResult.nextQueuePosition === "number" &&
        Number.isInteger(prospectusResult.nextQueuePosition) &&
        prospectusResult.nextQueuePosition >= 0
      ) {
        nextProspectusQueuePosition = prospectusResult.nextQueuePosition;
      }
      geminiCallsUsed += prospectusSummaryStats.geminiCallsUsed;

      const secondCandidateDoc: Omit<IpoLiveBundleDoc, "updatedAt"> = {
        version: 1,
        lastSuccessAt: new Date(nowMs).toISOString(),
        sourcesOk,
        sourcesFailed,
        ipos: prospectusResult.items
      };
      const secondTrimmedDoc = trimBundleToByteLimit(
        secondCandidateDoc,
        nowMs,
        maxBundleBytes
      );
      const secondHash = computeIposHash(secondTrimmedDoc.ipos);
      if (secondHash !== firstHash) {
        assertNoDuplicatesBeforeWrite(secondTrimmedDoc.ipos);
        await deps.store.writeBundle(secondTrimmedDoc);
        wroteSecondBundle = true;
        finalTrimmedDoc = secondTrimmedDoc;
        finalHash = secondHash;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(
        JSON.stringify({
          event: "prospectusStepFailed",
          message: message.slice(0, 500)
        })
      );
      prospectusSummaryStats = {
        ...prospectusSummaryStats,
        rejected: [{ id: "_pipeline", reason: message.slice(0, 200) }]
      };
    }
  }

  const finalizedIpos = finalTrimmedDoc.ipos;
  const bundleBytes = Buffer.byteLength(JSON.stringify(finalTrimmedDoc), "utf8");

  log(
    JSON.stringify({
      event: "dedupe_and_purge_summary",
      duplicatesMerged: totalDuplicatesMerged,
      junkPurged: totalJunkPurged
    })
  );

  for (const dropped of mergeResult.droppedNonIpo) {
    log(
      JSON.stringify({
        event: "droppedNonIpo",
        id: dropped.id,
        companyName: dropped.companyName
      })
    );
  }

  // Log any field/date/subscription/issueSize/boardType conflicts resolved by priority
  for (const conflict of mergeResult.conflicts) {
    log(
      JSON.stringify({
        event: "merge_conflict",
        ...conflict
      })
    );
  }

  // Log explicit subscriptionInconsistent events whenever a totalSubX candidate fails category bounds
  for (const inconsistency of mergeResult.subscriptionInconsistencies) {
    log(
      JSON.stringify({
        event: "subscriptionInconsistent",
        ...inconsistency
      })
    );
  }

  // Log explicit nseSetRejected events whenever an NSE bid-details set fails validity checks
  for (const rejected of mergeResult.nseSetsRejected) {
    log(
      JSON.stringify({
        event: "nseSetRejected",
        ...rejected
      })
    );
  }

  // Log explicit subscriptionKeptStored events whenever a lower incoming total from another source is rejected
  for (const kept of mergeResult.subscriptionKeptStored) {
    log(
      JSON.stringify({
        event: "subscriptionKeptStored",
        ...kept
      })
    );
  }

  // Log explicit subscriptionNseIgnored events whenever NSE subscription records are excluded from headline
  for (const ignored of mergeResult.subscriptionNseIgnored) {
    log(
      JSON.stringify({
        event: "subscriptionNseIgnored",
        id: ignored.id,
        companyName: ignored.companyName,
        source: ignored.source,
        values: ignored.values
      })
    );
  }

  // Log explicit boardTypeConflict events whenever sources disagree on MAINBOARD vs SME
  for (const btConflict of mergeResult.boardTypeConflicts) {
    log(
      JSON.stringify({
        event: "boardTypeConflict",
        ...btConflict
      })
    );
  }

  // Log explicit bandRestoredFromHistory events whenever a real price band is restored from history
  const selectedFinalIds = new Set(finalizedIpos.map((item) => item.id));
  const seenRestoredIds = new Set<string>();
  const allBandRestored = [
    ...mergeResult.bandRestoredFromHistory.filter((n) => selectedFinalIds.has(n.id)),
    ...finalizeBandRestored.filter((n) => selectedFinalIds.has(n.id))
  ].filter((n) => {
    if (seenRestoredIds.has(n.id)) return false;
    seenRestoredIds.add(n.id);
    return true;
  });
  for (const restored of allBandRestored) {
    log(
      JSON.stringify({
        event: "bandRestoredFromHistory",
        ...restored
      })
    );
  }

  // Log explicit keptStoredValue events whenever a zero or blank incoming value is ignored
  for (const kept of finalKeptStoredValue.filter((n) => selectedFinalIds.has(n.id))) {
    log(
      JSON.stringify({
        event: "keptStoredValue",
        id: kept.id,
        companyName: kept.companyName,
        field: kept.field,
        stored: kept.stored,
        incoming: kept.incoming,
        ...(kept.source ? { source: kept.source } : {})
      })
    );
  }

  // Log explicit issueSizeChanged events whenever a stored issueSizeCr value is changed by a source
  for (const changed of finalIssueSizeChanged.filter((n) => selectedFinalIds.has(n.id))) {
    log(
      JSON.stringify({
        event: "issueSizeChanged",
        id: changed.id,
        companyName: changed.companyName,
        oldValue: changed.oldValue,
        newValue: changed.newValue,
        source: changed.source
      })
    );
  }

  // Log explicit overridePriceApplied events for published ipo_overrides price bands applied this run
  for (const applied of priceOverrideResult.applied) {
    log(
      JSON.stringify({
        event: "overridePriceApplied",
        id: applied.id,
        companyName: applied.companyName,
        priceLow: applied.priceLow,
        priceHigh: applied.priceHigh
      })
    );
  }

  // ONE summary line per run for incomplete price bands (count + first 10 ids),
  // strictly reflecting items that STILL have priceBandIncomplete after restoration & overrides
  const incompleteIds = Array.from(
    new Set(
      finalizedIpos
        .filter((item) => Boolean(item.priceBandIncomplete))
        .map((item) => item.id)
    )
  );
  if (incompleteIds.length > 0) {
    log(
      JSON.stringify({
        event: "priceBandIncomplete",
        count: incompleteIds.length,
        ids: incompleteIds.slice(0, 10)
      })
    );
  }

  // ONE subscription_columns_debug line per run when InvestorGain subscription HTML was parsed
  const subDebug = results.find((r) => r.subscriptionDebug)?.subscriptionDebug;
  if (subDebug) {
    const liveItems = finalizedIpos.filter((item) => item.status === "LIVE");
    const matchedLiveRows = subDebug.rows.filter((row) =>
      liveItems.some((liveItem) => {
        if (
          row.investorgainId &&
          liveItem.investorgainId &&
          row.investorgainId.trim() === liveItem.investorgainId.trim()
        ) {
          return true;
        }
        return areSameCompany(liveItem, {
          companyName: row.companyName,
          normalizedKey: row.normalizedKey,
          boardType: row.boardType
        });
      })
    );
    log(
      JSON.stringify({
        event: "subscription_columns_debug",
        source: subDebug.source,
        ...(subDebug.mappingMode ? { mappingMode: subDebug.mappingMode } : {}),
        normalizedHeaders: subDebug.normalizedHeaders,
        missingHeaders: subDebug.missingHeaders,
        matchedLiveIpos: matchedLiveRows.map((row) => ({
          companyName: row.companyName,
          boardType: row.boardType,
          ...(row.investorgainId ? { investorgainId: row.investorgainId } : {}),
          rawCells: row.rawCells.map((c) => c.slice(0, 60)),
          parsed: row.parsed
        }))
      })
    );
  }

  // Per-run subscription summary log: rows parsed, rows matched, and category coverage counts
  if (phases.runSubscription || allSubRecords.length > 0) {
    log(
      JSON.stringify({
        event: "subscription_summary",
        runMode,
        runSubscription: phases.runSubscription,
        rowsParsed: allSubRecords.length,
        rowsMatched: mergeResult.subscriptionRowsMatched,
        coverage: {
          totalSubX: selectionStats.fieldCoverage.totalSubX,
          qibSubX: selectionStats.fieldCoverage.qibSubX,
          sNiiSubX: selectionStats.fieldCoverage.sNiiSubX,
          bNiiSubX: selectionStats.fieldCoverage.bNiiSubX,
          niiSubX: selectionStats.fieldCoverage.niiSubX,
          retailSubX: selectionStats.fieldCoverage.retailSubX
        }
      })
    );
  }

  // Single-line structured JSON log after selection (lists disabledSources once; no secrets, no raw HTML)
  log(
    JSON.stringify({
      event: "ipo_selection",
      runCatalog: phases.runCatalog,
      catalogReason,
      disabledSources: [...DISABLED_SOURCES],
      maxIpos: selectionStats.maxIpos,
      maxIposActive: selectionStats.maxIposActive,
      maxIposListed: selectionStats.maxIposListed,
      beforeCap: selectionStats.beforeCap,
      afterCap: selectionStats.afterCap,
      activeBeforeCap: selectionStats.activeBeforeCap,
      listedBeforeCap: selectionStats.listedBeforeCap,
      activeCount: selectionStats.activeCount,
      listedCount: selectionStats.listedCount,
      byStatus: selectionStats.byStatus,
      byBoardType: selectionStats.byBoardType,
      droppedByReason: selectionStats.droppedByReason,
      fieldCoverage: selectionStats.fieldCoverage,
      source: selectionStats.source
    })
  );

  // ONE registrar_summary event per run: overridesApplied count, resolved count, and company names with no registrar (max 30)
  // Listed items use the lite record (no registrar fields) and are excluded from registrar coverage.
  const nonListedFinalized = finalizedIpos.filter((item) => !isItemEffectivelyListed(item, nowMs));
  const registrarResolvedCount = nonListedFinalized.filter((item) =>
    Boolean((item.registrarUrl ?? "").trim())
  ).length;
  const registrarMissingCompanies = nonListedFinalized
    .filter((item) => !(item.registrarUrl ?? "").trim())
    .map((item) => item.companyName)
    .slice(0, 30);
  log(
    JSON.stringify({
      event: "registrar_summary",
      overridesApplied,
      resolvedCount: registrarResolvedCount,
      missingCompanies: registrarMissingCompanies
    })
  );

  // Log any listingPrice skipped due to canonical company name mismatch
  for (const mismatch of mergeResult.listingPriceNameMismatch) {
    log(
      JSON.stringify({
        event: "listingPriceNameMismatch",
        id: mismatch.id,
        companyName: mismatch.companyName,
        candidateCompanyName: mismatch.candidateCompanyName,
        listingPrice: mismatch.candidateListingPrice,
        source: mismatch.source
      })
    );
  }

  // Log listingPriceSuspect whenever ipowatch_listed gives listingPrice === priceHigh for 3+ listed IPOs
  if (mergeResult.listingPriceSuspectIds.length > 0) {
    log(
      JSON.stringify({
        event: "listingPriceSuspect",
        count: mergeResult.listingPriceSuspectIds.length,
        ids: mergeResult.listingPriceSuspectIds
      })
    );
  }

  // ONE subscriptionFrozen event per run: count of frozen closed IPOs and their ids
  const frozenClosedIds = nonListedFinalized
    .filter((item) => isClosedSubscriptionFrozen(item, nowMs))
    .map((item) => item.id);
  log(
    JSON.stringify({
      event: "subscriptionFrozen",
      count: frozenClosedIds.length,
      ids: frozenClosedIds
    })
  );

  // ONE anchorFetched and ONE empFetched event per run for active items whose list was written in this run
  const activeFinalIdSet = new Set(nonListedFinalized.map((item) => item.id));
  const mergeAnchorFetchedSet = new Set(mergeResult.anchorFetchedIds);
  const anchorFetchedIds: string[] = [];
  for (const item of nonListedFinalized) {
    const nextAnchors = normalizeAnchorInvestorsList(item.anchorInvestors);
    if (nextAnchors.length === 0) continue;
    const prev =
      baseList.find(
        (e) =>
          (item.id && e.id === item.id) ||
          (Boolean(item.investorgainId) && e.investorgainId?.trim() === item.investorgainId?.trim())
      ) ??
      baseList.find((e) => areSameCompany(e, item)) ??
      baseList.find((e) => areCanonicalSameCompanyWithDates(e, item, nowMs));
    const prevAnchors = prev ? normalizeAnchorInvestorsList(prev.anchorInvestors) : [];
    const writtenThisRun =
      prevAnchors.length === 0 ||
      JSON.stringify(prevAnchors) !== JSON.stringify(nextAnchors) ||
      mergeAnchorFetchedSet.has(item.id);
    if (writtenThisRun) {
      anchorFetchedIds.push(item.id);
    }
  }
  log(
    JSON.stringify({
      event: "anchorFetched",
      count: anchorFetchedIds.length,
      ids: anchorFetchedIds
    })
  );

  const empFetchedIds = Array.from(new Set(mergeResult.empFetchedIds)).filter((id) =>
    activeFinalIdSet.has(id)
  );
  log(
    JSON.stringify({
      event: "empFetched",
      count: empFetchedIds.length,
      ids: empFetchedIds
    })
  );

  const empNotFoundIds = Array.from(new Set(mergeResult.empNotFoundIds)).filter((id) =>
    activeFinalIdSet.has(id)
  );
  for (const id of empNotFoundIds) {
    log(
      JSON.stringify({
        event: "empNotFound",
        id
      })
    );
  }

  // Log subscriptionFreezeDeferred for each item whose freeze was deferred (id + reason)
  const deferredById = new Map<string, string>();
  for (const notice of mergeResult.subscriptionFreezeDeferred) {
    if (!deferredById.has(notice.id)) {
      deferredById.set(notice.id, notice.reason);
    }
  }
  for (const item of nonListedFinalized) {
    if (deferredById.has(item.id)) continue;
    if (isIpoClosedBeforeTodayIst(item, nowMs)) {
      const decision = evaluateSubscriptionFreeze(item, nowMs);
      if (!decision.canFreeze && decision.reason !== "no_subscription_metric") {
        deferredById.set(item.id, decision.reason);
      }
    }
  }
  for (const [id, reason] of deferredById.entries()) {
    log(
      JSON.stringify({
        event: "subscriptionFreezeDeferred",
        id,
        reason
      })
    );
  }

  // ONE listedByDate event per run: ids of IPOs classified as listed by listingDate (IST)
  const listedByDateIds = finalizedIpos
    .filter((item) => isIpoListed(item, nowMs))
    .map((item) => item.id);
  log(
    JSON.stringify({
      event: "listedByDate",
      count: listedByDateIds.length,
      ids: listedByDateIds
    })
  );

  // ONE carriedByListingWindow event per run: ids of recently listed IPOs (within 14 days IST) carried over without a fresh source
  log(
    JSON.stringify({
      event: "carriedByListingWindow",
      count: mergeResult.carriedByListingWindow.length,
      ids: mergeResult.carriedByListingWindow
    })
  );

  // ONE allotmentCarriedOver event per run: ids of CLOSED allotment-phase IPOs carried over without a fresh source
  log(
    JSON.stringify({
      event: "allotmentCarriedOver",
      count: mergeResult.allotmentCarriedOver.length,
      ids: mergeResult.allotmentCarriedOver
    })
  );

  // Log listingDateMissingKept for CLOSED IPOs kept as CLOSED because listingDate is missing or "TBA"
  for (const item of nonListedFinalized) {
    if (
      computeIpoStatus(item, nowMs, item.status) === "CLOSED" &&
      parseFlexibleDateMs(item.listingDate, nowMs) === null
    ) {
      log(
        JSON.stringify({
          event: "listingDateMissingKept",
          id: item.id,
          listingDate: item.listingDate || ""
        })
      );
    }
  }

  // Log incompleteItemKept for LIVE/CLOSED IPOs kept in the bundle with missing lot, issue size, or real price band
  for (const item of nonListedFinalized) {
    if (item.status !== "LIVE" && item.status !== "CLOSED") continue;
    const missingFields: string[] = [];
    if (!(item.lotSize > 0)) missingFields.push("lotSize");
    if (!(item.issueSizeCr > 0)) missingFields.push("issueSizeCr");
    if (
      !(item.priceLow > 0 && item.priceHigh >= item.priceLow) ||
      Boolean(item.priceBandIncomplete)
    ) {
      missingFields.push("priceBand");
    }
    if (missingFields.length > 0) {
      log(
        JSON.stringify({
          event: "incompleteItemKept",
          id: item.id,
          status: item.status,
          missingFields
        })
      );
    }
  }

  // ONE listedFromIpowatch event per run: ids of recently listed IPOs restored/sourced from IPOWatch listed table
  log(
    JSON.stringify({
      event: "listedFromIpowatch",
      count: mergeResult.listedFromIpowatch.length,
      ids: mergeResult.listedFromIpowatch
    })
  );

  // ONE listedCapApplied event per run: count and dropped ids when MAX_IPOS_LISTED trims listed IPOs
  log(
    JSON.stringify({
      event: "listedCapApplied",
      count: mergeResult.listedCapDroppedIds.length,
      ids: mergeResult.listedCapDroppedIds
    })
  );

  // Log activeDroppedByCap for each non-LIVE/non-CLOSED active IPO dropped by the active cap
  for (const dropped of mergeResult.activeDroppedByCap) {
    log(
      JSON.stringify({
        event: "activeDroppedByCap",
        id: dropped.id,
        companyName: dropped.companyName
      })
    );
  }

  // ONE listedLiteApplied event per run: count of listed IPOs written in minimal lite record form
  const listedLiteCount = finalizedIpos.filter((item) => isListedLiteItemShape(item)).length;
  log(
    JSON.stringify({
      event: "listedLiteApplied",
      count: listedLiteCount
    })
  );

  // ONE offer_documents_summary event per run: found counts per type, matchedIds, and notMatchedTitles (max 20)
  log(
    JSON.stringify({
      event: "offer_documents_summary",
      found: fetchedOfferDocs?.foundCounts ?? offerDocsResult.foundCounts,
      matchedIds: offerDocsResult.matchedIds,
      notMatchedTitles: offerDocsResult.notMatchedTitles.slice(0, SEBI_MAX_NOT_MATCHED_LOG)
    })
  );

  // ONE document_overrides_applied event per catalog run with the ids and document types applied
  if (phases.runCatalog) {
    log(
      JSON.stringify({
        event: "document_overrides_applied",
        count: docOverridesResult.appliedIds.length,
        ids: docOverridesResult.appliedIds,
        applied: docOverridesResult.appliedEntries
      })
    );
  }

  // ONE logo_summary event per run (both catalog and subscription)
  const appliedLogoIdSet = new Set(logoOverridesResult.appliedIds);
  const appliedLogoIds = finalizedIpos
    .filter((item) => appliedLogoIdSet.has(item.id))
    .map((item) => item.id);
  const missingActiveLogos = finalizedIpos
    .filter((item) => !isListed(item, nowMs) && !item.logoUrl?.trim())
    .map((item) => item.companyName);
  log(
    JSON.stringify({
      event: "logo_summary",
      applied: appliedLogoIds,
      rejected: loadedLogoOverrides.rejectedCount,
      missingActive: missingActiveLogos
    })
  );

  // ONE prospectus_text_summary event per run
  log(
    JSON.stringify({
      event: "prospectus_text_summary",
      idsProcessed: prospectusSummaryStats.idsProcessed,
      pagesFound: prospectusSummaryStats.pagesFound,
      geminiCallsUsed: prospectusSummaryStats.geminiCallsUsed,
      rejected: prospectusSummaryStats.rejected
    })
  );

  // ONE summary_coverage event per run
  const summaryCoverage = computeProspectusSummaryCoverage(
    finalizedIpos,
    nextProspectusQueuePosition
  );
  log(
    JSON.stringify({
      event: "summary_coverage",
      ...summaryCoverage
    })
  );

  // ONE fetch_plan event per run
  log(
    JSON.stringify({
      event: "fetch_plan",
      needDocuments: fetchPlanNeedDocuments,
      needOverview: fetchPlanNeedOverview,
      needBandOrLot: fetchPlanNeedBandOrLot,
      skippedAlreadyComplete: fetchPlanSkippedAlreadyComplete,
      frozen: frozenClosedIds.length
    })
  );

  // ONE enrichment_scope event per run
  const listedSkippedIdSet = new Set<string>([
    ...offerDocsResult.listedSkippedIds,
    ...(prospectusSummaryStats.listedSkippedIds ?? [])
  ]);
  const enrichmentActiveCount = finalizedIpos.filter((item) => !isListed(item, nowMs)).length;
  const enrichmentListedCount = finalizedIpos.filter((item) => isListed(item, nowMs)).length;
  log(
    JSON.stringify({
      event: "enrichment_scope",
      activeCount: enrichmentActiveCount,
      listedCount: enrichmentListedCount,
      documentScanSent,
      geminiSent: prospectusSummaryStats.geminiCallsUsed,
      listedSkipped: listedSkippedIdSet.size
    })
  );

  // Requirement E: ONE compact final_selection log
  log(
    JSON.stringify({
      event: "final_selection",
      count: finalTrimmedDoc.ipos.length,
      items: finalTrimmedDoc.ipos.map((item) =>
        isListedLiteItemShape(item)
          ? {
              id: item.id,
              companyName: item.companyName,
              boardType: item.boardType,
              status: item.status,
              listingDate: item.listingDate,
              priceHigh: item.priceHigh,
              listingPrice: item.listingPrice ?? null,
              sources: item.sources
            }
          : {
              id: item.id,
              companyName: item.companyName,
              boardType: item.boardType,
              status: item.status,
              openDate: item.openDate,
              closeDate: item.closeDate,
              allotmentDate: item.allotmentDate,
              listingDate: item.listingDate,
              priceLow: item.priceLow,
              priceHigh: item.priceHigh,
              issueSizeCr: item.issueSizeCr,
              listingPrice: item.listingPrice ?? null,
              lotSize: item.lotSize,
              totalSubX: item.totalSubX,
              qibSubX: item.qibSubX,
              sNiiSubX: item.sNiiSubX,
              bNiiSubX: item.bNiiSubX,
              niiSubX: item.niiSubX,
              retailSubX: item.retailSubX,
              empSubX: item.empSubX ?? null,
              empShares: item.empShares ?? null,
              empLots: item.empLots ?? null,
              empPctOfTotal: item.empPctOfTotal ?? null,
              anchorInvestors: item.anchorInvestors ?? [],
              anchorCount: item.anchorCount ?? (item.anchorInvestors?.length ?? 0),
              anchorTotalCr: item.anchorTotalCr ?? 0,
              subUpdatedAtMs: item.subUpdatedAtMs,
              subscriptionSource: item.subscriptionSource ?? null,
              subscriptionScope: item.subscriptionScope ?? null,
              faceValue: item.faceValue ?? null,
              freshIssueCr: item.freshIssueCr ?? null,
              ofsCr: item.ofsCr ?? null,
              brlms: item.brlms ?? [],
              bidCloseTimeIst: item.bidCloseTimeIst ?? null,
              sources: item.sources
            }
      )
    })
  );

  // Store lastCatalogRunAt after every catalog phase that completes (even if data is unchanged)
  const nextCatalogRunAt = phases.runCatalog
    ? new Date(nowMs)
    : existingMeta?.lastCatalogRunAt;
  const nextCatalogSyncAtMs = phases.runCatalog
    ? nowMs
    : existingMeta?.lastCatalogSyncAtMs;

  const wroteAnyBundle = wroteFirstBundle || wroteSecondBundle;

  if (!wroteAnyBundle) {
    await deps.store.writeMeta({
      lastRunMode: runMode,
      sourcesOk,
      sourcesFailed,
      sourceErrors,
      lastError: "",
      lastEvent: "sync_skipped_unchanged",
      lastCatalogReason: catalogReason,
      lastCatalogRunAt: nextCatalogRunAt,
      lastCatalogSyncAtMs: nextCatalogSyncAtMs,
      lastBundleHash: finalHash,
      ...(nextNseSmeSeries ? { nseSmeSeries: nextNseSmeSeries } : {}),
      prospectusQueuePosition: nextProspectusQueuePosition,
      geminiCallsUsed
    });

    const skippedSummary: SyncRunSummary = {
      runMode,
      phases,
      catalogReason,
      sourcesOk,
      sourcesFailed,
      disabledSources: [...DISABLED_SOURCES],
      sourceErrors,
      wroteBundle: false,
      skippedUnchanged: true,
      abortedByDataLossGuard: false,
      allSourcesFailed: false,
      ipoCount: finalTrimmedDoc.ipos.length,
      bundleBytes,
      geminiCallsUsed,
      junkPurged: totalJunkPurged,
      duplicatesMerged: totalDuplicatesMerged,
      selectionStats
    };
    log(
      JSON.stringify({
        event: "sync_complete",
        ...skippedSummary
      })
    );
    return skippedSummary;
  }

  await deps.store.writeMeta({
    lastRunMode: runMode,
    sourcesOk,
    sourcesFailed,
    sourceErrors,
    lastError: "",
    lastEvent: "sync_complete",
    lastCatalogReason: catalogReason,
    lastCatalogRunAt: nextCatalogRunAt,
    lastCatalogSyncAtMs: nextCatalogSyncAtMs,
    lastBundleHash: finalHash,
    ...(nextNseSmeSeries ? { nseSmeSeries: nextNseSmeSeries } : {}),
    prospectusQueuePosition: nextProspectusQueuePosition,
    geminiCallsUsed
  });

  const completeSummary: SyncRunSummary = {
    runMode,
    phases,
    catalogReason,
    sourcesOk,
    sourcesFailed,
    disabledSources: [...DISABLED_SOURCES],
    sourceErrors,
    wroteBundle: true,
    skippedUnchanged: false,
    abortedByDataLossGuard: false,
    allSourcesFailed: false,
    ipoCount: finalTrimmedDoc.ipos.length,
    bundleBytes,
    geminiCallsUsed,
    junkPurged: totalJunkPurged,
    duplicatesMerged: totalDuplicatesMerged,
    selectionStats
  };
  log(
    JSON.stringify({
      event: "sync_complete",
      ...completeSummary
    })
  );
  return completeSummary;
}

