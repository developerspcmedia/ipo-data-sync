import { computeIpoStatus } from "./dates.js";
import { GeminiFallbackExtractor } from "./geminiFallback.js";
import { PoliteHttpClient } from "./http.js";
import {
  hasHtmlTable,
  parseInvestorGainCatalogHtml,
  parseInvestorGainSubscriptionHtmlWithDebug,
  parseIpoWatchUpcomingHtml
} from "./parsers/htmlTables.js";
import {
  parseNseBidDetailsJson,
  parseNseIpoJson,
  parseNseSubscriptionJson
} from "./parsers/nse.js";
import type { LiveNseSymbolTarget, RawSubscriptionRecord, SourceFetchResult } from "./types.js";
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
export const INVESTORGAIN_CATALOG_HTML_URL =
  "https://www.investorgain.com/report/live-ipo-gmp/331/";
export const INVESTORGAIN_SUBSCRIPTION_HTML_URL =
  "https://www.investorgain.com/report/ipo-subscription-live/333/";
export const NSE_CURRENT_URL = "https://www.nseindia.com/api/ipo-current-issue";
export const NSE_UPCOMING_URL = "https://www.nseindia.com/api/ipo-upcoming";
export const NSE_BID_DETAILS_URL_PREFIX =
  "https://www.nseindia.com/api/ipo-bid-details?symbol=";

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
      const res = await client.fetchText(IPOWATCH_UPCOMING_URL);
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
 * Probes NSE's category-wise bid details endpoint for ONE live symbol across three query variants:
 *   - `?symbol=S&series=EQ`
 *   - `?symbol=S&series=SME`
 *   - `?symbol=S&series=EQ&type=Active`
 * Logs HTTP status, content-type, top-level keys, and first 300 characters of each response
 * (never logs cookies). If any variant returns JSON with category rows (QIB, NII, Retail, Total),
 * returns the parsed secondary subscription record; otherwise returns [] (remains disabled).
 */
export async function probeNseBidDetailsForLiveIpos(
  client: PoliteHttpClient,
  targets: LiveNseSymbolTarget[],
  log: (line: string) => void = console.log,
  nowMs: number = Date.now()
): Promise<RawSubscriptionRecord[]> {
  let firstTarget: LiveNseSymbolTarget | undefined;
  for (const target of targets) {
    const sym = target.symbol.trim().toUpperCase();
    if (!sym) continue;
    firstTarget = {
      symbol: sym,
      companyName: target.companyName,
      boardType: target.boardType
    };
    break;
  }

  if (!firstTarget) return [];

  const encodedSym = encodeURIComponent(firstTarget.symbol);
  const variants = [
    {
      variant: "series=EQ",
      url: `${NSE_BID_DETAILS_URL_PREFIX}${encodedSym}&series=EQ`
    },
    {
      variant: "series=SME",
      url: `${NSE_BID_DETAILS_URL_PREFIX}${encodedSym}&series=SME`
    },
    {
      variant: "series=EQ&type=Active",
      url: `${NSE_BID_DETAILS_URL_PREFIX}${encodedSym}&series=EQ&type=Active`
    }
  ];

  let parsedSubscription: RawSubscriptionRecord | null = null;

  for (const v of variants) {
    try {
      const res = await client.fetchNseJson(v.url);
      let topLevelKeys: string[] = [];
      if (res.body.trim()) {
        try {
          const parsed: unknown = JSON.parse(res.body);
          if (Array.isArray(parsed)) {
            topLevelKeys = ["[array]"];
          } else if (parsed && typeof parsed === "object") {
            topLevelKeys = Object.keys(parsed as Record<string, unknown>);
          }
        } catch {
          topLevelKeys = [];
        }
      }

      const candidateRecord =
        res.ok && /json/i.test(res.contentType || "application/json")
          ? parseNseBidDetailsJson(res.body, firstTarget, "nse_bid_details", nowMs)
          : res.ok
            ? parseNseBidDetailsJson(res.body, firstTarget, "nse_bid_details", nowMs)
            : null;

      if (candidateRecord && !parsedSubscription) {
        const valid = filterValidSubscriptionRecords([candidateRecord]).valid;
        if (valid.length > 0) {
          parsedSubscription = valid[0];
        }
      }

      log(
        JSON.stringify({
          event: "nse_bid_details_probe",
          symbol: firstTarget.symbol,
          companyName: firstTarget.companyName,
          variant: v.variant,
          httpStatus: res.status,
          contentType: res.contentType,
          topLevelKeys,
          bodySample: res.body.slice(0, 300),
          parsedCategories: Boolean(candidateRecord)
        })
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(
        JSON.stringify({
          event: "nse_bid_details_probe",
          symbol: firstTarget.symbol,
          companyName: firstTarget.companyName,
          variant: v.variant,
          httpStatus: 0,
          contentType: "",
          topLevelKeys: [],
          bodySample: "",
          parsedCategories: false,
          error: message.slice(0, 80)
        })
      );
    }
  }

  return parsedSubscription ? [parsedSubscription] : [];
}

function buildNseTask(
  client: PoliteHttpClient,
  sourceName: string,
  kind: "catalog" | "subscription",
  url: string,
  nowMs: number,
  log: (line: string) => void = console.log
): SourceTask {
  return {
    sourceName,
    kind,
    run: async (): Promise<SourceFetchResult> => {
      const res = await client.fetchNseJson(url);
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

export async function fetchAllEnabledSources(
  client: PoliteHttpClient,
  gemini: GeminiFallbackExtractor,
  phases: SyncPhases,
  nowMs: number = Date.now(),
  log: (line: string) => void = console.log,
  liveNseSymbols: LiveNseSymbolTarget[] = []
): Promise<SourceFetchResult[]> {
  const tasks: SourceTask[] = [];

  if (phases.runCatalog) {
    // Always-failing sources are disabled and listed once under DISABLED_SOURCES.
    // IPOWatch GMP source is removed completely.
    tasks.push(
      // InvestorGain page 331 read strictly for dates, lot, price, issue size, and official listing price (GMP column ignored)
      buildInvestorGainCatalogHtmlTask(client, gemini, nowMs, log),
      // IPOWatch upcoming (Table 0 Mainboard + Table 1 SME)
      buildIpoWatchUpcomingTask(client, gemini, nowMs),
      // NSE current (after warmup with Referer .../all-upcoming-issues-ipo)
      buildNseTask(client, "nse_current", "catalog", NSE_CURRENT_URL, nowMs, log)
    );
  }

  if (phases.runSubscription) {
    // Primary: InvestorGain live subscription HTML table (report 333).
    // Secondary: NSE current issue subscription.
    tasks.push(
      buildInvestorGainSubscriptionHtmlTask(client, gemini, nowMs, log),
      buildNseTask(client, "nse_subscription", "subscription", NSE_CURRENT_URL, nowMs, log)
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

  // Probe NSE bid details across 3 query variants for ONE live symbol.
  // If any variant returns JSON with category rows, include as secondary subscription source.
  if (phases.runSubscription) {
    const probeTargets: LiveNseSymbolTarget[] = [...liveNseSymbols];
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
            probeTargets.push({
              symbol: ipo.nseSymbol,
              companyName: ipo.companyName,
              boardType: ipo.boardType
            });
          }
        }
      }
      if (r.sourceName === "nse_subscription") {
        for (const sub of r.subscriptionRecords) {
          if (sub.nseSymbol) {
            probeTargets.push({
              symbol: sub.nseSymbol,
              companyName: sub.companyName,
              boardType: sub.boardType
            });
          }
        }
      }
    }

    if (probeTargets.length > 0) {
      const probeRecords = await probeNseBidDetailsForLiveIpos(client, probeTargets, log, nowMs);
      if (probeRecords.length > 0) {
        results.push({
          sourceName: "nse_bid_details",
          kind: "subscription",
          ok: true,
          httpStatus: 200,
          ipoRecords: [],
          subscriptionRecords: probeRecords
        });
      }
    }
  }

  return results;
}
