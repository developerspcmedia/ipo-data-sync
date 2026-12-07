import { computeIpoStatus } from "./dates.js";
import { GeminiFallbackExtractor } from "./geminiFallback.js";
import {
  DEFAULT_NSE_BASE_URL,
  PoliteHttpClient,
  resolveNseBaseUrl
} from "./http.js";
import {
  extractInvestorGainSubscriptionPathFromHref,
  hasHtmlTable,
  parseInvestorGainCatalogHtml,
  parseInvestorGainDetailDailySubscriptionHtml,
  parseInvestorGainSubscriptionHtmlWithDebug,
  parseIpoWatchListedHtml,
  parseIpoWatchUpcomingHtml
} from "./parsers/htmlTables.js";
import {
  extractNseBidDetailsLayout,
  parseNseBidDetailsPayload,
  parseNseIpoJson,
  parseNseSubscriptionJson
} from "./parsers/nse.js";
import type {
  InvestorGainDailyTarget,
  LiveNseSymbolTarget,
  RawSubscriptionRecord,
  SourceFetchResult
} from "./types.js";
import {
  filterValidIpoRecords,
  filterValidSubscriptionRecords
} from "./validation.js";

/**
 * Always-failing or JS-only sources disabled from fetching and logged once under `disabledSources`.
 */
export const DISABLED_SOURCES: readonly string[] = [
  "chittorgarh_list",
  "chittorgarh_upcoming",
  "chittorgarh_listed_mainboard",
  "chittorgarh_listed_sme",
  "investorgain_listed",
  "investorgain_prev_month",
  "nse_upcoming"
];

export interface SyncPhases {
  runCatalog: boolean;
  runSubscription: boolean;
}

export const IPOWATCH_UPCOMING_URL = "https://ipowatch.in/upcoming-ipo-list/";
export const IPOWATCH_LISTED_URL =
  "https://ipowatch.in/ipo-grey-market-premium-latest-ipo-gmp/";
export const IPOWATCH_UPCOMING_TIMEOUT_MS = 15_000;
export const IPOWATCH_UPCOMING_MAX_RETRIES = 1;
export const INVESTORGAIN_BASE_URL = "https://www.investorgain.com";
export const MAX_DAILY_SUB_BACKFILL_PER_RUN = 8;
export const INVESTORGAIN_CATALOG_HTML_URL =
  "https://www.investorgain.com/report/live-ipo-gmp/331/";
export const INVESTORGAIN_SUBSCRIPTION_HTML_URL =
  "https://www.investorgain.com/report/ipo-subscription-live/333/";
export { DEFAULT_NSE_BASE_URL, resolveNseBaseUrl };
export const NSE_CURRENT_PATH = "/api/ipo-current-issue";
export const NSE_UPCOMING_PATH = "/api/ipo-upcoming";
export const NSE_CURRENT_URL = `${DEFAULT_NSE_BASE_URL}${NSE_CURRENT_PATH}`;
export const NSE_UPCOMING_URL = `${DEFAULT_NSE_BASE_URL}${NSE_UPCOMING_PATH}`;
export const NSE_BID_DETAILS_URL_PREFIX = `${DEFAULT_NSE_BASE_URL}/api/ipo-bid-details?symbol=`;
export const NSE_ISSUE_INFO_REFERER_PREFIX = `${DEFAULT_NSE_BASE_URL}/market-data/issue-information`;
export const NSE_SME_SERIES_FALLBACK = ["SM", "SME", "EQ"] as const;

let rememberedNseSmeSeries: string | null = null;

export function getRememberedNseSmeSeries(): string | null {
  return rememberedNseSmeSeries;
}

export function setRememberedNseSmeSeries(series: string | null): void {
  const cleaned = series?.trim().toUpperCase() || null;
  rememberedNseSmeSeries = cleaned;
}

export function resetRememberedNseSmeSeries(): void {
  rememberedNseSmeSeries = null;
}

export function buildNseCurrentUrl(baseUrl?: string): string {
  return `${resolveNseBaseUrl(baseUrl)}${NSE_CURRENT_PATH}`;
}

export function buildNseUpcomingUrl(baseUrl?: string): string {
  return `${resolveNseBaseUrl(baseUrl)}${NSE_UPCOMING_PATH}`;
}

export function buildNseBidDetailsUrl(
  symbol: string,
  series: string,
  baseUrl?: string
): string {
  return `${resolveNseBaseUrl(baseUrl)}/api/ipo-bid-details?symbol=${encodeURIComponent(symbol)}&series=${encodeURIComponent(series)}`;
}

export function buildNseBidDetailsReferer(
  symbol: string,
  series: string,
  baseUrl?: string
): string {
  return `${resolveNseBaseUrl(baseUrl)}/market-data/issue-information?symbol=${encodeURIComponent(symbol)}&series=${encodeURIComponent(series)}&type=Active`;
}

interface SourceTask {
  sourceName: string;
  kind: "catalog" | "subscription";
  run: () => Promise<SourceFetchResult>;
}

function buildIpoWatchUpcomingTask(
  client: PoliteHttpClient,
  gemini: GeminiFallbackExtractor,
  nowMs: number
): SourceTask {
  const sourceName = "ipowatch_upcoming";
  return {
    sourceName,
    kind: "catalog",
    run: async (): Promise<SourceFetchResult> => {
      const res = await client.fetchText(IPOWATCH_UPCOMING_URL, {
        timeoutMs: IPOWATCH_UPCOMING_TIMEOUT_MS,
        maxRetries: IPOWATCH_UPCOMING_MAX_RETRIES
      });
      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind: "catalog",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `Empty response (HTTP ${res.status})`
        };
      }

      const parsed = parseIpoWatchUpcomingHtml(res.body, sourceName, nowMs);
      let validIpos = filterValidIpoRecords(parsed.ipoRecords, nowMs).valid;
      const validSubs = filterValidSubscriptionRecords(parsed.subscriptionRecords).valid;
      let usedGeminiFallback = false;

      if (validIpos.length === 0 && hasHtmlTable(res.body) && gemini.isEnabled()) {
        const geminiRows = await gemini.extractIpoRecordsFromHtml(
          res.body,
          sourceName,
          "MAINBOARD",
          nowMs
        );
        if (geminiRows.length > 0) {
          validIpos = geminiRows;
          usedGeminiFallback = true;
        }
      }

      if (validIpos.length === 0) {
        return {
          sourceName,
          kind: "catalog",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Parsed 0 valid IPO rows",
          usedGeminiFallback
        };
      }

      return {
        sourceName,
        kind: "catalog",
        ok: true,
        httpStatus: res.status,
        ipoRecords: validIpos,
        subscriptionRecords: validSubs,
        usedGeminiFallback
      };
    }
  };
}

function buildIpoWatchListedTask(client: PoliteHttpClient, nowMs: number): SourceTask {
  const sourceName = "ipowatch_listed";
  return {
    sourceName,
    kind: "catalog",
    run: async (): Promise<SourceFetchResult> => {
      const res = await client.fetchText(IPOWATCH_LISTED_URL, {
        timeoutMs: IPOWATCH_UPCOMING_TIMEOUT_MS,
        maxRetries: IPOWATCH_UPCOMING_MAX_RETRIES
      });
      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind: "catalog",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `Empty response (HTTP ${res.status})`
        };
      }

      const parsed = parseIpoWatchListedHtml(res.body, sourceName, nowMs);
      const validIpos = filterValidIpoRecords(parsed.ipoRecords, nowMs).valid;

      if (validIpos.length === 0) {
        return {
          sourceName,
          kind: "catalog",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Parsed 0 valid listed IPO rows"
        };
      }

      return {
        sourceName,
        kind: "catalog",
        ok: true,
        httpStatus: res.status,
        ipoRecords: validIpos,
        subscriptionRecords: []
      };
    }
  };
}

function buildInvestorGainCatalogHtmlTask(
  client: PoliteHttpClient,
  gemini: GeminiFallbackExtractor,
  nowMs: number,
  log: (line: string) => void = console.log
): SourceTask {
  const sourceName = "investorgain_catalog";
  return {
    sourceName,
    kind: "catalog",
    run: async (): Promise<SourceFetchResult> => {
      const res = await client.fetchText(INVESTORGAIN_CATALOG_HTML_URL);
      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind: "catalog",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `Empty response (HTTP ${res.status})`
        };
      }

      const parsed = parseInvestorGainCatalogHtml(res.body, sourceName, nowMs, log);
      let validIpos = filterValidIpoRecords(parsed.ipoRecords, nowMs).valid;
      const validSubs = filterValidSubscriptionRecords(parsed.subscriptionRecords).valid;
      let usedGeminiFallback = false;

      if (validIpos.length === 0 && hasHtmlTable(res.body) && gemini.isEnabled()) {
        const geminiRows = await gemini.extractIpoRecordsFromHtml(
          res.body,
          sourceName,
          "MAINBOARD",
          nowMs
        );
        if (geminiRows.length > 0) {
          validIpos = geminiRows;
          usedGeminiFallback = true;
        }
      }

      if (validIpos.length === 0) {
        return {
          sourceName,
          kind: "catalog",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Parsed 0 valid IPO rows",
          usedGeminiFallback
        };
      }

      return {
        sourceName,
        kind: "catalog",
        ok: true,
        httpStatus: res.status,
        ipoRecords: validIpos,
        subscriptionRecords: validSubs,
        usedGeminiFallback
      };
    }
  };
}

function buildInvestorGainSubscriptionHtmlTask(
  client: PoliteHttpClient,
  gemini: GeminiFallbackExtractor,
  nowMs: number,
  log: (line: string) => void = console.log
): SourceTask {
  const sourceName = "investorgain_subscription";
  return {
    sourceName,
    kind: "subscription",
    run: async (): Promise<SourceFetchResult> => {
      const res = await client.fetchText(INVESTORGAIN_SUBSCRIPTION_HTML_URL);
      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind: "subscription",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `Empty response (HTTP ${res.status})`
        };
      }

      const parsed = parseInvestorGainSubscriptionHtmlWithDebug(
        res.body,
        sourceName,
        nowMs,
        log
      );
      let valid = filterValidSubscriptionRecords(parsed.records).valid;
      let usedGeminiFallback = false;

      // Never call Gemini for a page with zero <table> elements
      if (valid.length === 0 && hasHtmlTable(res.body) && gemini.isEnabled()) {
        const geminiRows = await gemini.extractSubscriptionsFromHtml(
          res.body,
          sourceName,
          "MAINBOARD",
          nowMs
        );
        if (geminiRows.length > 0) {
          valid = geminiRows;
          usedGeminiFallback = true;
        }
      }

      if (valid.length === 0) {
        return {
          sourceName,
          kind: "subscription",
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Parsed 0 valid subscription rows",
          usedGeminiFallback,
          subscriptionDebug: parsed.debug
        };
      }

      return {
        sourceName,
        kind: "subscription",
        ok: true,
        httpStatus: res.status,
        ipoRecords: [],
        subscriptionRecords: valid,
        usedGeminiFallback,
        subscriptionDebug: parsed.debug
      };
    }
  };
}

/**
 * Fetches NSE category-wise bid details (`GET /api/ipo-bid-details?symbol=<SYMBOL>&series=<SERIES>`)
 * for live NSE symbols using the same warm-up, cookies, and headers as `nse_current`, with
 * Referer `<NSE_BASE_URL>/market-data/issue-information?symbol=<SYMBOL>&series=<SERIES>&type=Active`.
 *
 * - MAINBOARD: uses `series=EQ`.
 * - SME: tries `SM`, then `SME`, then `EQ` (trying any remembered working SME series first),
 *   logs HTTP status, content-type, and first 200 chars of each attempt once per run (no cookies),
 *   and remembers the series that works.
 * - Logs `nse_bid_details_parsed` per IPO on success; logs `nse_bid_details_sample` ONLY on failure.
 * - Immediately skips all remaining requests if NSE is marked blocked (403/429).
 */
export async function fetchNseBidDetailsForLiveIpos(
  client: PoliteHttpClient,
  targets: LiveNseSymbolTarget[],
  log: (line: string) => void = console.log,
  nowMs: number = Date.now(),
  initialRememberedSmeSeries?: string | null
): Promise<RawSubscriptionRecord[]> {
  if (client.isNseBlocked?.()) {
    return [];
  }

  if (initialRememberedSmeSeries !== undefined && initialRememberedSmeSeries !== null) {
    setRememberedNseSmeSeries(initialRememberedSmeSeries);
  }

  // Deduplicate targets by uppercase symbol, skipping BSE_SME-only IPOs
  const dedupedTargets = new Map<string, LiveNseSymbolTarget>();
  for (const target of targets) {
    const sym = target.symbol.trim().toUpperCase();
    if (!sym) continue;
    const prev = dedupedTargets.get(sym);
    if (!prev) {
      dedupedTargets.set(sym, {
        symbol: sym,
        companyName: target.companyName,
        boardType: target.boardType,
        smeExchange: target.smeExchange
      });
    } else {
      dedupedTargets.set(sym, {
        symbol: sym,
        companyName:
          target.companyName.length > prev.companyName.length
            ? target.companyName
            : prev.companyName,
        boardType: prev.boardType ?? target.boardType,
        smeExchange: prev.smeExchange ?? target.smeExchange
      });
    }
  }

  const results: RawSubscriptionRecord[] = [];
  let loggedSmeAttemptsThisRun = false;
  let loggedSmLayoutThisRun = false;

  for (const target of dedupedTargets.values()) {
    if (client.isNseBlocked?.()) {
      break;
    }
    if (target.boardType === "SME" && target.smeExchange === "BSE_SME") {
      continue;
    }

    const isSme = target.boardType === "SME";
    const seriesOrder: string[] = isSme
      ? rememberedNseSmeSeries
        ? [
            rememberedNseSmeSeries,
            ...NSE_SME_SERIES_FALLBACK.filter((s) => s !== rememberedNseSmeSeries)
          ]
        : [...NSE_SME_SERIES_FALLBACK]
      : ["EQ"];

    const shouldLogSmeAttempts = isSme && !loggedSmeAttemptsThisRun;
    if (shouldLogSmeAttempts) {
      loggedSmeAttemptsThisRun = true;
    }

    let succeeded = false;
    let blockedDuringTarget = false;
    let lastAttempt:
      | { series: string; httpStatus: number; contentType: string; body: string; error?: string }
      | undefined;

    for (const series of seriesOrder) {
      if (client.isNseBlocked?.()) {
        blockedDuringTarget = true;
        break;
      }

      const activeBaseUrl = client.getNseBaseUrl?.() ?? resolveNseBaseUrl();
      const url = buildNseBidDetailsUrl(target.symbol, series, activeBaseUrl);
      const referer = buildNseBidDetailsReferer(target.symbol, series, activeBaseUrl);

      let httpStatus = 0;
      let contentType = "";
      let body = "";
      let errorMsg: string | undefined;

      try {
        const res = await client.fetchNseJson(url, referer, log);
        if (res.blocked || client.isNseBlocked?.()) {
          blockedDuringTarget = true;
          break;
        }
        httpStatus = res.status;
        contentType = res.contentType;
        body = res.body;
        errorMsg = res.error;

        // Once per run, for ONE SM symbol, log the category text and srNo of every row in data[] (no values)
        if (series === "SM" && !loggedSmLayoutThisRun && res.ok) {
          const layoutRows = extractNseBidDetailsLayout(res.body);
          if (layoutRows.length > 0) {
            loggedSmLayoutThisRun = true;
            log(
              JSON.stringify({
                event: "nse_bid_details_sm_layout",
                symbol: target.symbol,
                series: "SM",
                rows: layoutRows
              })
            );
          }
        }

        const parsedPayload = res.ok
          ? parseNseBidDetailsPayload(res.body, { ...target, series }, "nse_bid_details", nowMs)
          : null;
        const validRecord = parsedPayload
          ? filterValidSubscriptionRecords([parsedPayload.record]).valid[0]
          : undefined;

        if (shouldLogSmeAttempts) {
          log(
            JSON.stringify({
              event: "nse_bid_details_sme_attempt",
              symbol: target.symbol,
              companyName: target.companyName,
              series,
              httpStatus,
              contentType,
              bodySample: body.slice(0, 200),
              parsed: Boolean(validRecord)
            })
          );
        }

        lastAttempt = { series, httpStatus, contentType, body, error: errorMsg };

        if (validRecord) {
          if (isSme) {
            setRememberedNseSmeSeries(series);
          }
          results.push(validRecord);
          succeeded = true;

          log(
            JSON.stringify({
              event: "nse_bid_details_parsed",
              symbol: target.symbol,
              series,
              totalSubX: validRecord.totalSubX ?? null,
              qibSubX: validRecord.qibSubX ?? null,
              niiSubX: validRecord.niiSubX ?? null,
              bNiiSubX: validRecord.bNiiSubX ?? null,
              sNiiSubX: validRecord.sNiiSubX ?? null,
              retailSubX: validRecord.retailSubX ?? null,
              ...(validRecord.totalBid !== undefined ? { totalBid: validRecord.totalBid } : {}),
              updatedAt: new Date(validRecord.subUpdatedAtMs).toISOString(),
              updatedAtMs: validRecord.subUpdatedAtMs
            })
          );
          break;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errorMsg = message.slice(0, 80);
        lastAttempt = { series, httpStatus: 0, contentType: "", body: "", error: errorMsg };
        if (shouldLogSmeAttempts) {
          log(
            JSON.stringify({
              event: "nse_bid_details_sme_attempt",
              symbol: target.symbol,
              companyName: target.companyName,
              series,
              httpStatus: 0,
              contentType: "",
              bodySample: "",
              parsed: false,
              error: errorMsg
            })
          );
        }
      }
    }

    if (blockedDuringTarget) {
      break;
    }

    // Log nse_bid_details_sample ONLY on failure (never cookies)
    if (!succeeded && lastAttempt) {
      log(
        JSON.stringify({
          event: "nse_bid_details_sample",
          symbol: target.symbol,
          companyName: target.companyName,
          series: lastAttempt.series,
          httpStatus: lastAttempt.httpStatus,
          contentType: lastAttempt.contentType,
          bodySample: lastAttempt.body.slice(0, 200),
          ...(lastAttempt.error ? { error: lastAttempt.error.slice(0, 80) } : {})
        })
      );
    }
  }

  return results;
}

function buildNseTask(
  client: PoliteHttpClient,
  sourceName: string,
  kind: "catalog" | "subscription",
  path: string,
  nowMs: number,
  log: (line: string) => void = console.log
): SourceTask {
  return {
    sourceName,
    kind,
    run: async (): Promise<SourceFetchResult> => {
      if (client.isNseBlocked?.()) {
        const info = client.getNseBlockedInfo?.();
        return {
          sourceName,
          kind,
          ok: false,
          skippedBlocked: true,
          httpStatus: info?.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: info ? `NSE blocked (HTTP ${info.status})` : "NSE blocked"
        };
      }

      const activeBaseUrl = client.getNseBaseUrl?.() ?? resolveNseBaseUrl();
      const url = `${activeBaseUrl}${path}`;
      const res = await client.fetchNseJson(url, undefined, log);

      if (res.blocked || client.isNseBlocked?.()) {
        const status = res.status || client.getNseBlockedInfo?.()?.status;
        return {
          sourceName,
          kind,
          ok: false,
          skippedBlocked: true,
          ...(status !== undefined ? { httpStatus: status } : {}),
          ipoRecords: [],
          subscriptionRecords: [],
          error: status ? `NSE blocked (HTTP ${status})` : "NSE blocked"
        };
      }

      log(
        JSON.stringify({
          event: "nse_fetch",
          source: sourceName,
          httpStatus: res.status,
          ok: res.ok
        })
      );

      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind,
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `HTTP ${res.status} / empty`
        };
      }

      if (kind === "subscription") {
        const rawSub = parseNseSubscriptionJson(res.body, sourceName, nowMs);
        const validSub = filterValidSubscriptionRecords(rawSub).valid;
        if (validSub.length === 0) {
          return {
            sourceName,
            kind,
            ok: false,
            httpStatus: res.status,
            ipoRecords: [],
            subscriptionRecords: [],
            error: "Empty NSE subscription payload"
          };
        }
        return {
          sourceName,
          kind,
          ok: true,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: validSub
        };
      }

      const rawIpo = parseNseIpoJson(res.body, sourceName, nowMs);
      const validIpo = filterValidIpoRecords(rawIpo, nowMs).valid;
      const rawSub = parseNseSubscriptionJson(res.body, sourceName, nowMs);
      const validSub = filterValidSubscriptionRecords(rawSub).valid;

      if (validIpo.length === 0) {
        return {
          sourceName,
          kind,
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Empty NSE IPO payload"
        };
      }

      return {
        sourceName,
        kind,
        ok: true,
        httpStatus: res.status,
        ipoRecords: validIpo,
        subscriptionRecords: validSub
      };
    }
  };
}

/**
 * Politely fetches per-IPO InvestorGain subscription detail pages (`/subscription/<slug>/<id>/`)
 * to backfill Day 1 / Day 2 / Day 3 subscription rows for active or recently-closed IPOs.
 * Strictly ignores any `/gmp/` paths and never fails the run on individual fetch/parse errors.
 */
export async function fetchInvestorGainDailySubscriptionsForIpos(
  client: PoliteHttpClient,
  targets: InvestorGainDailyTarget[],
  log: (line: string) => void = console.log,
  nowMs: number = Date.now(),
  maxTargets: number = MAX_DAILY_SUB_BACKFILL_PER_RUN
): Promise<RawSubscriptionRecord[]> {
  const uniqueByPath = new Map<string, InvestorGainDailyTarget>();
  for (const target of targets) {
    const safePath = extractInvestorGainSubscriptionPathFromHref(target.subscriptionPagePath);
    if (!safePath) continue;
    if (!uniqueByPath.has(safePath)) {
      uniqueByPath.set(safePath, {
        ...target,
        subscriptionPagePath: safePath
      });
    }
    if (uniqueByPath.size >= maxTargets) break;
  }

  const deduped = Array.from(uniqueByPath.values());
  if (deduped.length === 0) return [];

  const records: RawSubscriptionRecord[] = [];
  let parsedCount = 0;
  let failedCount = 0;

  for (const target of deduped) {
    const url = `${INVESTORGAIN_BASE_URL}${target.subscriptionPagePath}`;
    try {
      const res = await client.fetchText(url, {
        timeoutMs: 12_000,
        maxRetries: 1,
        headers: {
          Referer: INVESTORGAIN_SUBSCRIPTION_HTML_URL
        }
      });
      if (!res.ok || !res.body) {
        failedCount += 1;
        continue;
      }

      const dailyEntries = parseInvestorGainDetailDailySubscriptionHtml(res.body, nowMs);
      if (dailyEntries.length === 0) {
        continue;
      }

      parsedCount += 1;
      records.push({
        companyName: target.companyName,
        boardType: target.boardType,
        ...(target.smeExchange ? { smeExchange: target.smeExchange } : {}),
        source: "investorgain_daily",
        ...(target.investorgainId ? { investorgainId: target.investorgainId } : {}),
        subscriptionPagePath: target.subscriptionPagePath,
        subUpdatedAtMs: nowMs,
        dailySubscriptions: dailyEntries
      });
    } catch {
      failedCount += 1;
    }
  }

  log(
    JSON.stringify({
      event: "investorgain_daily_backfill",
      attempted: deduped.length,
      parsed: parsedCount,
      failed: failedCount
    })
  );

  return records;
}

export async function fetchAllEnabledSources(
  client: PoliteHttpClient,
  gemini: GeminiFallbackExtractor,
  phases: SyncPhases,
  nowMs: number = Date.now(),
  log: (line: string) => void = console.log,
  liveNseSymbols: LiveNseSymbolTarget[] = [],
  rememberedSmeSeries?: string | null,
  dailySubTargets: InvestorGainDailyTarget[] = []
): Promise<SourceFetchResult[]> {
  const tasks: SourceTask[] = [];

  if (phases.runCatalog) {
    // Always-failing sources are disabled and listed once under DISABLED_SOURCES.
    tasks.push(
      // InvestorGain page 331 read strictly for dates, lot, price, issue size, and official listing price (GMP column ignored)
      buildInvestorGainCatalogHtmlTask(client, gemini, nowMs, log),
      // IPOWatch upcoming (Table 0 Mainboard + Table 1 SME)
      buildIpoWatchUpcomingTask(client, gemini, nowMs),
      // IPOWatch listed IPOs (Table 1 only: Company, List Date, Issue Price, List Price; no GMP)
      buildIpoWatchListedTask(client, nowMs),
      // NSE current (after warmup with Referer .../all-upcoming-issues-ipo)
      buildNseTask(client, "nse_current", "catalog", NSE_CURRENT_PATH, nowMs, log)
    );
  }

  if (phases.runSubscription) {
    // Primary: InvestorGain live subscription HTML table (report 333).
    // Secondary: NSE current issue subscription.
    tasks.push(
      buildInvestorGainSubscriptionHtmlTask(client, gemini, nowMs, log),
      buildNseTask(client, "nse_subscription", "subscription", NSE_CURRENT_PATH, nowMs, log)
    );
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.run()));
  const results: SourceFetchResult[] = settled.map((result, idx) => {
    const task = tasks[idx];
    if (result.status === "fulfilled") {
      return result.value;
    }
    const errMsg =
      result.reason instanceof Error ? result.reason.message : String(result.reason);
    return {
      sourceName: task.sourceName,
      kind: task.kind,
      ok: false,
      ipoRecords: [],
      subscriptionRecords: [],
      error: errMsg
    };
  });

  // Fetch NSE bid details for live NSE symbols (EQ for Mainboard; SM -> SME -> EQ for SME)
  // Skipped completely if NSE was marked blocked (403/429) earlier in this run.
  if (phases.runSubscription && !client.isNseBlocked?.()) {
    const bidTargets: LiveNseSymbolTarget[] = [...liveNseSymbols];
    for (const r of results) {
      if (!r.ok) continue;
      if (r.sourceName === "nse_current") {
        for (const ipo of r.ipoRecords) {
          if (!ipo.nseSymbol) continue;
          const status = computeIpoStatus(
            {
              openDate: ipo.openDate ?? "",
              closeDate: ipo.closeDate ?? "",
              listingDate: ipo.listingDate ?? ""
            },
            nowMs,
            ipo.statusHint
          );
          if (status === "LIVE") {
            bidTargets.push({
              symbol: ipo.nseSymbol,
              companyName: ipo.companyName,
              boardType: ipo.boardType,
              smeExchange: ipo.smeExchange
            });
          }
        }
      }
      if (r.sourceName === "nse_subscription") {
        for (const sub of r.subscriptionRecords) {
          if (sub.nseSymbol) {
            bidTargets.push({
              symbol: sub.nseSymbol,
              companyName: sub.companyName,
              boardType: sub.boardType,
              smeExchange: sub.smeExchange
            });
          }
        }
      }
    }

    if (bidTargets.length > 0 && !client.isNseBlocked?.()) {
      const bidDetailRecords = await fetchNseBidDetailsForLiveIpos(
        client,
        bidTargets,
        log,
        nowMs,
        rememberedSmeSeries
      );
      if (bidDetailRecords.length > 0) {
        results.push({
          sourceName: "nse_bid_details",
          kind: "subscription",
          ok: true,
          httpStatus: 200,
          ipoRecords: [],
          subscriptionRecords: bidDetailRecords
        });
      }
    }
  }

  // Backfill Day-Wise Subscription rows from InvestorGain per-IPO subscription detail pages
  // for active / recently-closed IPOs missing prior day history (capped politely per run).
  if (phases.runSubscription) {
    const combinedDailyTargets: InvestorGainDailyTarget[] = [...dailySubTargets];
    for (const r of results) {
      if (!r.ok || r.sourceName !== "investorgain_subscription") continue;
      for (const sub of r.subscriptionRecords) {
        if (!sub.subscriptionPagePath) continue;
        combinedDailyTargets.push({
          companyName: sub.companyName,
          boardType: sub.boardType,
          ...(sub.smeExchange ? { smeExchange: sub.smeExchange } : {}),
          ...(sub.investorgainId ? { investorgainId: sub.investorgainId } : {}),
          subscriptionPagePath: sub.subscriptionPagePath
        });
      }
    }

    if (combinedDailyTargets.length > 0) {
      const dailyRecords = await fetchInvestorGainDailySubscriptionsForIpos(
        client,
        combinedDailyTargets,
        log,
        nowMs
      );
      if (dailyRecords.length > 0) {
        results.push({
          sourceName: "investorgain_daily",
          kind: "subscription",
          ok: true,
          httpStatus: 200,
          ipoRecords: [],
          subscriptionRecords: dailyRecords
        });
      }
    }
  }

  return results;
}
