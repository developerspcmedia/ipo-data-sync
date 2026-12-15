import { computeIpoStatus, isIpoListed } from "./dates.js";
import { GeminiFallbackExtractor } from "./geminiFallback.js";
import {
  DEFAULT_NSE_BASE_URL,
  PoliteHttpClient,
  resolveNseBaseUrl
} from "./http.js";
import {
  computeDetailFetchNeeds,
  isItemEffectivelyListed,
  sanitizeSourceName
} from "./merge.js";
import { areSameCompany } from "./normalize.js";
import {
  extractInvestorGainSubscriptionPathFromHref,
  hasHtmlTable,
  parseInvestorGainCatalogHtml,
  parseInvestorGainDetailPageHtml,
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
  IpoBundleItem,
  LiveNseSymbolTarget,
  RawIpoRecord,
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
    if (
      target.needDaily === false &&
      target.needEmp === false &&
      target.needAnchor === false
    ) {
      continue;
    }
    const existingTarget = uniqueByPath.get(safePath);
    if (!existingTarget) {
      if (uniqueByPath.size >= maxTargets) continue;
      uniqueByPath.set(safePath, {
        ...target,
        subscriptionPagePath: safePath
      });
    } else {
      uniqueByPath.set(safePath, {
        ...existingTarget,
        needDaily: existingTarget.needDaily !== false || target.needDaily !== false,
        needEmp: existingTarget.needEmp !== false || target.needEmp !== false,
        needAnchor: existingTarget.needAnchor !== false || target.needAnchor !== false
      });
    }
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

      const detail = parseInvestorGainDetailPageHtml(res.body, nowMs);
      const wantDaily = target.needDaily !== false;
      const wantEmp = target.needEmp !== false;
      const wantAnchor = target.needAnchor !== false;

      const hasDaily = wantDaily && detail.dailySubscriptions.length > 0;
      const hasEmp = wantEmp && detail.empFound;
      const empNotFound = wantEmp && !detail.empFound;
      const hasAnchorRows = wantAnchor && detail.anchorInvestors.length > 0;

      if (!hasDaily && !hasEmp && !wantAnchor && !empNotFound) {
        continue;
      }

      if (hasDaily || hasEmp || hasAnchorRows) {
        parsedCount += 1;
      }

      records.push({
        companyName: target.companyName,
        boardType: target.boardType,
        ...(target.smeExchange ? { smeExchange: target.smeExchange } : {}),
        source: "investorgain_daily",
        ...(target.investorgainId ? { investorgainId: target.investorgainId } : {}),
        subscriptionPagePath: target.subscriptionPagePath,
        subUpdatedAtMs: nowMs,
        ...(hasDaily ? { dailySubscriptions: detail.dailySubscriptions } : {}),
        ...(hasEmp
          ? {
              empSubX: detail.empSubX,
              empShares: detail.empShares,
              empLots: detail.empLots,
              empPctOfTotal: detail.empPctOfTotal
            }
          : {}),
        ...(empNotFound ? { empNotFound: true } : {}),
        ...(wantAnchor ? { anchorInvestors: detail.anchorInvestors } : {})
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
  dailySubTargets: InvestorGainDailyTarget[] = [],
  existingItems: readonly IpoBundleItem[] = []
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

  // Backfill Day-Wise Subscription, EMP row, and Anchor Investor rows from InvestorGain per-IPO
  // subscription detail pages for active / recently-closed non-listed IPOs (skipping listed and already-fetched items).
  if (phases.runSubscription || dailySubTargets.length > 0) {
    const incomingIpoRecords: RawIpoRecord[] = [];
    for (const r of results) {
      if (!r.ok) continue;
      incomingIpoRecords.push(...r.ipoRecords);
    }

    const inspectTarget = (candidate: {
      companyName: string;
      boardType: InvestorGainDailyTarget["boardType"];
      investorgainId?: string;
    }): { listed: boolean; existing?: IpoBundleItem; matchedIpos: RawIpoRecord[] } => {
      const candidateIgId = candidate.investorgainId?.trim();
      const existing =
        (candidateIgId
          ? existingItems.find((e) => e.investorgainId?.trim() === candidateIgId)
          : undefined) ??
        existingItems.find((e) => areSameCompany(e, candidate));

      if (existing && isItemEffectivelyListed(existing, nowMs)) {
        return { listed: true, existing, matchedIpos: [] };
      }

      const matchedIpos = incomingIpoRecords.filter((rec) => {
        if (candidateIgId && rec.investorgainId?.trim() === candidateIgId) return true;
        return areSameCompany(
          {
            companyName: rec.companyName,
            boardType: rec.boardType
          },
          candidate
        );
      });

      const incomingListed = matchedIpos.some((rec) => {
        if (sanitizeSourceName(rec.source) === "ipowatch_listed") return true;
        if (rec.statusHint === "LISTED") return true;
        return isIpoListed(
          {
            closeDate: rec.closeDate ?? existing?.closeDate ?? "",
            listingDate: rec.listingDate ?? existing?.listingDate ?? ""
          },
          nowMs
        );
      });

      return {
        listed: incomingListed,
        existing,
        matchedIpos
      };
    };

    const targetsByPath = new Map<string, InvestorGainDailyTarget>();
    for (const target of dailySubTargets) {
      const safePath = extractInvestorGainSubscriptionPathFromHref(target.subscriptionPagePath);
      if (!safePath) continue;
      const check = inspectTarget(target);
      if (check.listed) continue;
      if (
        target.needDaily === false &&
        target.needEmp === false &&
        target.needAnchor === false
      ) {
        continue;
      }
      if (!targetsByPath.has(safePath)) {
        targetsByPath.set(safePath, {
          ...target,
          subscriptionPagePath: safePath
        });
      }
    }

    if (phases.runSubscription) {
      for (const r of results) {
        if (r.sourceName !== "investorgain_subscription" || (!r.ok && !r.subscriptionDebug)) {
          continue;
        }
        for (const sub of r.subscriptionRecords) {
          const safePath = extractInvestorGainSubscriptionPathFromHref(sub.subscriptionPagePath);
          if (!safePath) continue;
          const check = inspectTarget(sub);
          if (check.listed) continue;

          if (check.existing) {
            const needs = computeDetailFetchNeeds(
              check.existing,
              nowMs,
              phases.runSubscription
            );
            if (!needs.needDaily && !needs.needEmp && !needs.needAnchor) {
              continue;
            }
            const prev = targetsByPath.get(safePath);
            targetsByPath.set(safePath, {
              companyName: prev?.companyName ?? sub.companyName,
              boardType: prev?.boardType ?? sub.boardType,
              ...(sub.smeExchange ? { smeExchange: sub.smeExchange } : {}),
              ...(sub.investorgainId ? { investorgainId: sub.investorgainId } : {}),
              subscriptionPagePath: safePath,
              needDaily: Boolean(prev?.needDaily) || needs.needDaily,
              needEmp: Boolean(prev?.needEmp) || needs.needEmp,
              needAnchor: Boolean(prev?.needAnchor) || needs.needAnchor
            });
          } else {
            const matchedIpo = check.matchedIpos[0];
            const inferredStatus = matchedIpo
              ? computeIpoStatus(
                  {
                    openDate: matchedIpo.openDate ?? "",
                    closeDate: matchedIpo.closeDate ?? "",
                    listingDate: matchedIpo.listingDate ?? ""
                  },
                  nowMs,
                  matchedIpo.statusHint
                )
              : undefined;
            const needDaily =
              phases.runSubscription &&
              inferredStatus !== "UPCOMING" &&
              inferredStatus !== "PRE_APPLY";
            const prev = targetsByPath.get(safePath);
            targetsByPath.set(safePath, {
              companyName: prev?.companyName ?? sub.companyName,
              boardType: prev?.boardType ?? sub.boardType,
              ...(sub.smeExchange ? { smeExchange: sub.smeExchange } : {}),
              ...(sub.investorgainId ? { investorgainId: sub.investorgainId } : {}),
              subscriptionPagePath: safePath,
              needDaily: Boolean(prev?.needDaily) || needDaily,
              needEmp: true,
              needAnchor: true
            });
          }
        }

        // Also inspect report 333 debug rows so UPCOMING / pre-open IPOs whose subscription cells
        // are "-" still get their detail page fetched for anchor investors and EMP.
        for (const row of r.subscriptionDebug?.rows ?? []) {
          const safePath = extractInvestorGainSubscriptionPathFromHref(row.subscriptionPagePath);
          if (!safePath || targetsByPath.has(safePath)) continue;
          const check = inspectTarget(row);
          if (check.listed) continue;

          if (check.existing) {
            const needs = computeDetailFetchNeeds(
              check.existing,
              nowMs,
              phases.runSubscription
            );
            if (!needs.needDaily && !needs.needEmp && !needs.needAnchor) {
              continue;
            }
            targetsByPath.set(safePath, {
              companyName: row.companyName,
              boardType: row.boardType,
              ...(check.existing.smeExchange ? { smeExchange: check.existing.smeExchange } : {}),
              ...(row.investorgainId ? { investorgainId: row.investorgainId } : {}),
              subscriptionPagePath: safePath,
              needDaily: needs.needDaily,
              needEmp: needs.needEmp,
              needAnchor: needs.needAnchor
            });
          } else {
            const matchedIpo = check.matchedIpos[0];
            const inferredStatus = matchedIpo
              ? computeIpoStatus(
                  {
                    openDate: matchedIpo.openDate ?? "",
                    closeDate: matchedIpo.closeDate ?? "",
                    listingDate: matchedIpo.listingDate ?? ""
                  },
                  nowMs,
                  matchedIpo.statusHint
                )
              : undefined;
            const needDaily =
              phases.runSubscription &&
              inferredStatus !== "UPCOMING" &&
              inferredStatus !== "PRE_APPLY";
            targetsByPath.set(safePath, {
              companyName: row.companyName,
              boardType: row.boardType,
              ...(matchedIpo?.smeExchange ? { smeExchange: matchedIpo.smeExchange } : {}),
              ...(row.investorgainId ? { investorgainId: row.investorgainId } : {}),
              subscriptionPagePath: safePath,
              needDaily,
              needEmp: true,
              needAnchor: true
            });
          }
        }
      }
    }

    const combinedDailyTargets = Array.from(targetsByPath.values());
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
