import { computeIpoStatus, getInvestorGainDateParams } from "./dates.js";
import { GeminiFallbackExtractor } from "./geminiFallback.js";
import { HttpResponseResult, PoliteHttpClient } from "./http.js";
import {
  hasHtmlTable,
  parseInvestorGainGmpHtml,
  parseInvestorGainSubscriptionHtml,
  parseIpoWatchGmpPageHtml,
  parseIpoWatchUpcomingHtml
} from "./parsers/htmlTables.js";
import { parseInvestorGainJson } from "./parsers/investorgain.js";
import {
  extractNseBidDetailCategories,
  parseNseIpoJson,
  parseNseSubscriptionJson
} from "./parsers/nse.js";
import type { LiveNseSymbolTarget, SourceFetchResult } from "./types.js";
import {
  filterValidIpoRecords,
  filterValidSubscriptionRecords
} from "./validation.js";

export interface SyncPhases {
  runCatalog: boolean;
  runGmp: boolean;
  runSubscription: boolean;
}

export const IPOWATCH_UPCOMING_URL = "https://ipowatch.in/upcoming-ipo-list/";
export const IPOWATCH_GMP_URL = "https://ipowatch.in/ipo-grey-market-premium-latest-ipo-gmp/";
export const INVESTORGAIN_GMP_HTML_URL = "https://www.investorgain.com/report/live-ipo-gmp/331/";
export const INVESTORGAIN_SUBSCRIPTION_HTML_URL =
  "https://www.investorgain.com/report/ipo-subscription-live/333/";
export const NSE_CURRENT_URL = "https://www.nseindia.com/api/ipo-current-issue";
export const NSE_UPCOMING_URL = "https://www.nseindia.com/api/ipo-upcoming";
export const NSE_BID_DETAILS_URL_PREFIX =
  "https://www.nseindia.com/api/ipo-bid-details?symbol=";

interface SourceTask {
  sourceName: string;
  kind: "catalog" | "gmp" | "subscription";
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

function buildIpoWatchGmpOrListedTask(
  fetchGmpPage: () => Promise<HttpResponseResult>,
  gemini: GeminiFallbackExtractor,
  mode: "gmp" | "listed",
  nowMs: number
): SourceTask {
  const sourceName = mode === "gmp" ? "ipowatch_gmp" : "ipowatch_listed";
  const kind: "catalog" | "gmp" = mode === "gmp" ? "gmp" : "catalog";

  return {
    sourceName,
    kind,
    run: async (): Promise<SourceFetchResult> => {
      const res = await fetchGmpPage();
      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind,
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `Empty response (HTTP ${res.status})`
        };
      }

      const parsed = parseIpoWatchGmpPageHtml(
        res.body,
        "ipowatch_gmp",
        "ipowatch_listed",
        nowMs
      );
      const rawRows = mode === "gmp" ? parsed.gmpRecords : parsed.recentListings;
      let validIpos = filterValidIpoRecords(rawRows, nowMs).valid;
      let usedGeminiFallback = false;

      // Only invoke Gemini fallback for the main GMP table if cheerio got 0 rows AND page has <table>
      if (
        mode === "gmp" &&
        validIpos.length === 0 &&
        hasHtmlTable(res.body) &&
        gemini.isEnabled()
      ) {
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
          kind,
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
        kind,
        ok: true,
        httpStatus: res.status,
        ipoRecords: validIpos,
        subscriptionRecords: [],
        usedGeminiFallback
      };
    }
  };
}

function buildInvestorGainGmpHtmlTask(
  fetchIgHtmlPage: () => Promise<HttpResponseResult>,
  gemini: GeminiFallbackExtractor,
  kind: "catalog" | "gmp",
  nowMs: number
): SourceTask {
  const sourceName = "investorgain_gmp_html";
  return {
    sourceName,
    kind,
    run: async (): Promise<SourceFetchResult> => {
      const res = await fetchIgHtmlPage();
      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind,
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `Empty response (HTTP ${res.status})`
        };
      }

      const parsed = parseInvestorGainGmpHtml(res.body, sourceName, nowMs);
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
          kind,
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
        kind,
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

      const raw = parseInvestorGainSubscriptionHtml(res.body, sourceName, nowMs, log);
      let valid = filterValidSubscriptionRecords(raw).valid;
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
          usedGeminiFallback
        };
      }

      return {
        sourceName,
        kind: "subscription",
        ok: true,
        httpStatus: res.status,
        ipoRecords: [],
        subscriptionRecords: valid,
        usedGeminiFallback
      };
    }
  };
}

function buildInvestorGainJsonTask(
  client: PoliteHttpClient,
  sourceName: string,
  kind: "catalog" | "gmp",
  url: string,
  nowMs: number
): SourceTask {
  return {
    sourceName,
    kind,
    run: async (): Promise<SourceFetchResult> => {
      const res = await client.fetchText(url, {
        headers: {
          Accept: "application/json,text/plain,*/*",
          Referer: "https://www.investorgain.com/"
        }
      });
      if (!res.ok || !res.body.trim()) {
        return {
          sourceName,
          kind,
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: res.error ?? `Empty response (HTTP ${res.status})`
        };
      }

      const raw = parseInvestorGainJson(res.body, sourceName, nowMs);
      const valid = filterValidIpoRecords(raw, nowMs).valid;
      if (valid.length === 0) {
        return {
          sourceName,
          kind,
          ok: false,
          httpStatus: res.status,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Parsed 0 valid rows from InvestorGain JSON"
        };
      }

      return {
        sourceName,
        kind,
        ok: true,
        httpStatus: res.status,
        ipoRecords: valid,
        subscriptionRecords: []
      };
    }
  };
}

/**
 * Diagnostic probe for NSE's category-wise bid details endpoint:
 *   GET https://www.nseindia.com/api/ipo-bid-details?symbol=<SYMBOL>
 * Uses the exact same NSE warm-up and headers as `nse_current` and logs HTTP status + category names.
 */
export async function probeNseBidDetailsForLiveIpos(
  client: PoliteHttpClient,
  targets: LiveNseSymbolTarget[],
  log: (line: string) => void = console.log
): Promise<void> {
  const uniqueBySymbol = new Map<string, LiveNseSymbolTarget>();
  for (const target of targets) {
    const sym = target.symbol.trim().toUpperCase();
    if (!sym || uniqueBySymbol.has(sym)) continue;
    uniqueBySymbol.set(sym, { symbol: sym, companyName: target.companyName });
  }

  for (const target of uniqueBySymbol.values()) {
    const url = `${NSE_BID_DETAILS_URL_PREFIX}${encodeURIComponent(target.symbol)}`;
    try {
      const res = await client.fetchNseJson(url);
      const categories = res.ok ? extractNseBidDetailCategories(res.body) : [];
      log(
        JSON.stringify({
          event: "nse_bid_details_probe",
          symbol: target.symbol,
          companyName: target.companyName,
          httpStatus: res.status,
          ok: res.ok,
          categories
        })
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(
        JSON.stringify({
          event: "nse_bid_details_probe",
          symbol: target.symbol,
          companyName: target.companyName,
          httpStatus: 0,
          ok: false,
          categories: [],
          error: message.slice(0, 80)
        })
      );
    }
  }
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
  const ig = getInvestorGainDateParams(nowMs);
  const ts = Math.floor(nowMs / 1000);
  const tasks: SourceTask[] = [];

  // Deduplicate single HTTP fetch when a page serves both catalog and GMP phases in one run
  let ipoWatchGmpPagePromise: Promise<HttpResponseResult> | null = null;
  const fetchIpoWatchGmpPage = (): Promise<HttpResponseResult> => {
    if (!ipoWatchGmpPagePromise) {
      ipoWatchGmpPagePromise = client.fetchText(IPOWATCH_GMP_URL);
    }
    return ipoWatchGmpPagePromise;
  };

  let igGmpHtmlPagePromise: Promise<HttpResponseResult> | null = null;
  const fetchIgGmpHtmlPage = (): Promise<HttpResponseResult> => {
    if (!igGmpHtmlPagePromise) {
      igGmpHtmlPagePromise = client.fetchText(INVESTORGAIN_GMP_HTML_URL);
    }
    return igGmpHtmlPagePromise;
  };

  if (phases.runCatalog) {
    // Note: Chittorgarh catalog pages (chittorgarh_list, chittorgarh_upcoming,
    // chittorgarh_listed_mainboard, chittorgarh_listed_sme) are disabled because they
    // render via Next.js with zero static <table> elements.
    tasks.push(
      // C) InvestorGain GMP HTML table used as a CATALOG source too (has open, close, BoA Dt, listing)
      buildInvestorGainGmpHtmlTask(fetchIgGmpHtmlPage, gemini, "catalog", nowMs),
      // InvestorGain listed & previous month JSON archive
      buildInvestorGainJsonTask(
        client,
        "investorgain_listed",
        "catalog",
        `https://webnodejs.investorgain.com/cloud/report/data-read/377/1/${ig.mm}/${ig.yyyy}/${ig.fy}/0/all?search=&v=1&_ts=${ts}`,
        nowMs
      ),
      buildInvestorGainJsonTask(
        client,
        "investorgain_prev_month",
        "catalog",
        `https://webnodejs.investorgain.com/cloud/report/data-read/331/1/${ig.prevMm}/${ig.prevYyyy}/${ig.prevFy}/0/all?search=&v=1&_ts=${ts}`,
        nowMs
      ),
      // A) IPOWatch upcoming (Table 0 Mainboard + Table 1 SME)
      buildIpoWatchUpcomingTask(client, gemini, nowMs),
      // B) IPOWatch recent listings (Table 1 of GMP page, last 14 days — replaces old ipo-performance-tracker)
      buildIpoWatchGmpOrListedTask(fetchIpoWatchGmpPage, gemini, "listed", nowMs),
      // E) NSE current & upcoming (after existing warmup with Referer .../all-upcoming-issues-ipo)
      buildNseTask(client, "nse_current", "catalog", NSE_CURRENT_URL, nowMs, log),
      buildNseTask(client, "nse_upcoming", "catalog", NSE_UPCOMING_URL, nowMs, log)
    );
  }

  if (phases.runGmp) {
    tasks.push(
      buildInvestorGainJsonTask(
        client,
        "investorgain_gmp",
        "gmp",
        `https://webnodejs.investorgain.com/cloud/report/data-read/331/1/${ig.mm}/${ig.yyyy}/${ig.fy}/0/all?search=&v=1&_ts=${ts}`,
        nowMs
      ),
      // B) IPOWatch GMP (Table 0 of GMP page)
      buildIpoWatchGmpOrListedTask(fetchIpoWatchGmpPage, gemini, "gmp", nowMs)
    );

    // Avoid duplicating investorgain_gmp_html when it already ran in the catalog phase above
    if (!phases.runCatalog) {
      tasks.push(
        buildInvestorGainGmpHtmlTask(fetchIgGmpHtmlPage, gemini, "gmp", nowMs)
      );
    }
  }

  if (phases.runSubscription) {
    // Primary: InvestorGain live subscription HTML table (report 333).
    // Secondary: NSE current issue subscription.
    // Note: ipowatch_subscription is removed because its page has zero tables.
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

  // Diagnostic probe: for each LIVE IPO with an NSE symbol, try GET /api/ipo-bid-details?symbol=<SYMBOL>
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
            probeTargets.push({ symbol: ipo.nseSymbol, companyName: ipo.companyName });
          }
        }
      }
      if (r.sourceName === "nse_subscription") {
        for (const sub of r.subscriptionRecords) {
          if (sub.nseSymbol) {
            probeTargets.push({ symbol: sub.nseSymbol, companyName: sub.companyName });
          }
        }
      }
    }

    if (probeTargets.length > 0) {
      await probeNseBidDetailsForLiveIpos(client, probeTargets, log);
    }
  }

  return results;
}
