import { fetchBseSmeDocuments } from "./bseSmeDocuments.js";
import { FirebaseAdminStore, FIRESTORE_DATABASE_ID } from "./firestore.js";
import { GeminiFallbackExtractor } from "./geminiFallback.js";
import { PoliteHttpClient } from "./http.js";
import { enrichBundleWithProspectusSummaries } from "./prospectusSummary.js";
import { fetchSebiOfferDocuments } from "./sebiDocuments.js";
import { fetchAllEnabledSources } from "./sources.js";
import {
  isManualWorkflowDispatch,
  parseRunMode,
  runSyncPipeline
} from "./syncRunner.js";

async function main(): Promise<void> {
  const runMode = parseRunMode(process.env.RUN_MODE);
  const manualDispatch = isManualWorkflowDispatch(process.env.GITHUB_EVENT_NAME);
  const nowMs = Date.now();

  console.log(
    JSON.stringify({
      event: "sync_start",
      runMode,
      githubEvent: process.env.GITHUB_EVENT_NAME ?? "local",
      isManualDispatch: manualDispatch,
      databaseId: FIRESTORE_DATABASE_ID,
      timestamp: new Date(nowMs).toISOString()
    })
  );

  const store = new FirebaseAdminStore(FIRESTORE_DATABASE_ID);
  const httpClient = new PoliteHttpClient({
    minHostDelayMs: 1_000,
    nseBaseUrl: process.env.NSE_BASE_URL,
    log: console.log
  });
  const gemini = new GeminiFallbackExtractor();

  const summary = await runSyncPipeline({
    store,
    runMode,
    isManualDispatch: manualDispatch,
    nowMs,
    fetchSources: (phases, context) =>
      fetchAllEnabledSources(
        httpClient,
        gemini,
        phases,
        nowMs,
        console.log,
        context?.liveNseSymbols ?? [],
        context?.rememberedSmeSeries ?? null,
        context?.dailySubTargets ?? [],
        context?.existingItems ?? []
      ),
    fetchOfferDocuments: (listTypes) =>
      fetchSebiOfferDocuments(httpClient, console.log, listTypes ? { listTypes } : {}),
    fetchBseSmeDocuments: () => fetchBseSmeDocuments(httpClient, console.log),
    enrichProspectusSummaries: (items, log, runNowMs, queuePosition) =>
      enrichBundleWithProspectusSummaries(items, {
        httpClient,
        nowMs: runNowMs ?? nowMs,
        log: log ?? console.log,
        queuePosition
      }),
    getGeminiCallsUsed: () => gemini.getCallsUsed()
  });

  if (summary.allSourcesFailed) {
    // Exit 0 so scheduled GitHub Actions does not spam failure emails on transient upstream outages
    // while recording the exact failure in ipo_live_meta/sync.
    console.warn("All sources failed; ipo_live_bundle/current was preserved untouched.");
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  // Never dump full objects/env vars to avoid leaking secrets
  console.error(`Fatal sync error: ${message}`);
  process.exitCode = 1;
});
