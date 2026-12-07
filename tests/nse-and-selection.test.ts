import { afterEach, describe, expect, it, vi } from "vitest";
import { DAY_MS, formatIstDate, istDateToUtcMs } from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import { GeminiFallbackExtractor } from "../src/geminiFallback.js";
import { DEFAULT_NSE_BASE_URL, PoliteHttpClient, resolveNseBaseUrl } from "../src/http.js";
import {
  DEFAULT_MAX_IPOS_ACTIVE,
  DEFAULT_MAX_IPOS_LISTED,
  mergeIpoCatalogWithStats,
  parseMaxIposActive,
  parseMaxIposListed,
  selectRelevantIpos
} from "../src/merge.js";
import { fetchAllEnabledSources } from "../src/sources.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord
} from "../src/types.js";

function makeResponse(
  status: number,
  body: string,
  headersObj: Record<string, string | string[]> = {}
): Response {
  const headers = new Headers();
  const setCookies: string[] = [];
  for (const [k, v] of Object.entries(headersObj)) {
    if (k.toLowerCase() === "set-cookie") {
      if (Array.isArray(v)) {
        for (const c of v) {
          headers.append("set-cookie", c);
          setCookies.push(c);
        }
      } else {
        headers.append("set-cookie", v);
        setCookies.push(v);
      }
    } else if (Array.isArray(v)) {
      headers.set(k, v.join(", "));
    } else {
      headers.set(k, v);
    }
  }
  const res = new Response(body, { status, headers });
  if (setCookies.length > 0 && typeof res.headers.getSetCookie !== "function") {
    (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie = () => setCookies;
  }
  return res;
}

class InMemorySyncStore implements SyncStore {
  bundle: Omit<IpoLiveBundleDoc, "updatedAt"> | null = null;
  meta: Omit<IpoLiveMetaDoc, "updatedAt"> | null = null;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    if (!this.bundle) return null;
    return { ...this.bundle, updatedAt: new Date() };
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    if (!this.meta) return null;
    return { ...this.meta, updatedAt: new Date() };
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
    this.bundle = doc;
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.meta = doc;
  }
}

function makeItem(overrides: Partial<IpoBundleItem> & { id: string; companyName: string }): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "01 Dec 2026",
    closeDate: "03 Dec 2026",
    allotmentDate: "04 Dec 2026",
    listingDate: "07 Dec 2026",
    priceLow: 100,
    priceHigh: 110,
    lotSize: 100,
    issueSizeCr: 500,
    qibSubX: null,
    bNiiSubX: null,
    sNiiSubX: null,
    niiSubX: null,
    retailSubX: null,
    employeeSubX: null,
    totalSubX: null,
    subUpdatedAtMs: null,
    registrarName: "Link Intime",
    registrarUrl: "",
    sources: ["investorgain_catalog"],
    ...overrides
  };
}

const origNseBase = process.env.NSE_BASE_URL;
const origMaxActive = process.env.MAX_IPOS_ACTIVE;
const origMaxListed = process.env.MAX_IPOS_LISTED;
const origMaxIpos = process.env.MAX_IPOS;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (origNseBase === undefined) delete process.env.NSE_BASE_URL;
  else process.env.NSE_BASE_URL = origNseBase;
  if (origMaxActive === undefined) delete process.env.MAX_IPOS_ACTIVE;
  else process.env.MAX_IPOS_ACTIVE = origMaxActive;
  if (origMaxListed === undefined) delete process.env.MAX_IPOS_LISTED;
  else process.env.MAX_IPOS_LISTED = origMaxListed;
  if (origMaxIpos === undefined) delete process.env.MAX_IPOS;
  else process.env.MAX_IPOS = origMaxIpos;
});

describe("NSE host configuration, per-host cookie jar, cross-host redirect & block guard", () => {
  it("defaults NSE_BASE_URL to https://www.nseindia.in and supports env override", () => {
    delete process.env.NSE_BASE_URL;
    expect(DEFAULT_NSE_BASE_URL).toBe("https://www.nseindia.in");
    expect(resolveNseBaseUrl()).toBe("https://www.nseindia.in");
    expect(resolveNseBaseUrl("https://www.nseindia.com/some/path/")).toBe("https://www.nseindia.com");
    expect(resolveNseBaseUrl("not-a-url")).toBe("https://www.nseindia.in");
  });

  it("switches host on a .com -> .in redirect, logs nse_host_redirect, repeats warm-up once with a fresh cookie jar (never sending .com cookies to .in)", async () => {
    const logs: string[] = [];
    const seenRequests: Array<{ url: string; cookie: string | null; referer: string | null; redirect?: string }> = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        cookie: headers.get("cookie"),
        referer: headers.get("referer"),
        redirect: init?.redirect
      });

      // Step 1: Warm-up on .com sets a .com cookie and returns 301 to .in
      if (url === "https://www.nseindia.com/") {
        return makeResponse(301, "", {
          location: "https://www.nseindia.in/",
          "set-cookie": "com_session=SECRET_COM_COOKIE; Path=/; HttpOnly"
        });
      }

      // Step 2: Fresh warm-up on .in
      if (url === "https://www.nseindia.in/") {
        return makeResponse(200, "<html>in home</html>", {
          "set-cookie": "in_nsit=FRESH_IN_1; Path=/"
        });
      }
      if (url === "https://www.nseindia.in/market-data/all-upcoming-issues-ipo") {
        return makeResponse(200, "<html>in ipo page</html>", {
          "set-cookie": "in_bm=FRESH_IN_2; Path=/"
        });
      }

      // Step 3: API call on .in
      if (url === "https://www.nseindia.in/api/ipo-current-issue") {
        return makeResponse(200, JSON.stringify([{ symbol: "TESTIPO" }]), {
          "content-type": "application/json"
        });
      }

      return makeResponse(404, "not found");
    });

    vi.stubGlobal("fetch", mockFetch);

    const client = new PoliteHttpClient({
      minHostDelayMs: 0,
      nseBaseUrl: "https://www.nseindia.com",
      log: (line) => logs.push(line)
    });

    const res = await client.fetchNseJson("https://www.nseindia.com/api/ipo-current-issue");
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(client.getNseBaseUrl()).toBe("https://www.nseindia.in");

    // Must use manual redirect handling on every NSE call
    expect(seenRequests.every((r) => r.redirect === "manual")).toBe(true);

    // Exact request sequence: .com/ (301) -> .in/ -> .in/market-data/... -> .in/api/ipo-current-issue
    expect(seenRequests.map((r) => r.url)).toEqual([
      "https://www.nseindia.com/",
      "https://www.nseindia.in/",
      "https://www.nseindia.in/market-data/all-upcoming-issues-ipo",
      "https://www.nseindia.in/api/ipo-current-issue"
    ]);

    // CRITICAL: .com cookies MUST NEVER be sent to .in
    for (const req of seenRequests.filter((r) => r.url.startsWith("https://www.nseindia.in"))) {
      expect(req.cookie ?? "").not.toContain("com_session");
      expect(req.cookie ?? "").not.toContain("SECRET_COM_COOKIE");
    }

    // First .in warm-up request starts with a completely empty cookie jar
    expect(seenRequests[1].cookie).toBeNull();
    // Second .in warm-up sends ONLY the first .in cookie
    expect(seenRequests[2].cookie).toBe("in_nsit=FRESH_IN_1");
    // API call sends ONLY .in cookies and .in Referer
    expect(seenRequests[3].cookie).toBe("in_nsit=FRESH_IN_1; in_bm=FRESH_IN_2");
    expect(seenRequests[3].referer).toBe("https://www.nseindia.in/market-data/all-upcoming-issues-ipo");

    // Separate jars preserved per host
    expect(client.getCookieHeaderForHost("www.nseindia.com")).toBe("com_session=SECRET_COM_COOKIE");
    expect(client.getCookieHeaderForHost("www.nseindia.in")).toBe("in_nsit=FRESH_IN_1; in_bm=FRESH_IN_2");

    // Logged nse_host_redirect with from & to (and zero cookies in logs)
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs).toContainEqual({
      event: "nse_host_redirect",
      from: "https://www.nseindia.com",
      to: "https://www.nseindia.in"
    });
    expect(logs.join("\n")).not.toContain("SECRET_COM_COOKIE");
    expect(logs.join("\n")).not.toContain("FRESH_IN_1");
  });

  it("handles a 302 cross-host redirect on an API call (.com -> .in), re-warms on .in with fresh jar, and keeps .in for subsequent calls", async () => {
    const logs: string[] = [];
    const seenRequests: Array<{ url: string; cookie: string | null; referer: string | null }> = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        cookie: headers.get("cookie"),
        referer: headers.get("referer")
      });

      if (url === "https://www.nseindia.com/") {
        return makeResponse(200, "<html>com home</html>", {
          "set-cookie": "com_only=OLD_COM_TOKEN; Path=/"
        });
      }
      if (url === "https://www.nseindia.com/market-data/all-upcoming-issues-ipo") {
        return makeResponse(200, "<html>com ipo</html>");
      }
      if (url === "https://www.nseindia.com/api/ipo-current-issue") {
        return makeResponse(302, "", {
          location: "https://www.nseindia.in/api/ipo-current-issue"
        });
      }
      if (url === "https://www.nseindia.in/") {
        return makeResponse(200, "<html>in home</html>", {
          "set-cookie": "in_tok=NEW_IN_TOKEN; Path=/"
        });
      }
      if (url === "https://www.nseindia.in/market-data/all-upcoming-issues-ipo") {
        return makeResponse(200, "<html>in ipo</html>");
      }
      if (url === "https://www.nseindia.in/api/ipo-current-issue") {
        return makeResponse(200, JSON.stringify([{ symbol: "OK" }]), {
          "content-type": "application/json"
        });
      }
      if (url === "https://www.nseindia.in/api/ipo-bid-details?symbol=OK&series=EQ") {
        return makeResponse(200, JSON.stringify({ data: [] }), {
          "content-type": "application/json"
        });
      }
      return makeResponse(404, "not found");
    });

    vi.stubGlobal("fetch", mockFetch);

    const client = new PoliteHttpClient({
      minHostDelayMs: 0,
      nseBaseUrl: "https://www.nseindia.com",
      log: (line) => logs.push(line)
    });

    const res1 = await client.fetchNseJson("https://www.nseindia.com/api/ipo-current-issue");
    expect(res1.ok).toBe(true);
    expect(client.getNseBaseUrl()).toBe("https://www.nseindia.in");

    // Subsequent call uses .in directly without touching .com or warming up again
    const res2 = await client.fetchNseJson(
      "https://www.nseindia.in/api/ipo-bid-details?symbol=OK&series=EQ",
      "https://www.nseindia.in/market-data/issue-information?symbol=OK&series=EQ&type=Active"
    );
    expect(res2.ok).toBe(true);

    // Zero .com cookies sent to any .in request
    for (const req of seenRequests.filter((r) => r.url.startsWith("https://www.nseindia.in"))) {
      expect(req.cookie ?? "").not.toContain("OLD_COM_TOKEN");
    }

    const redirectEvents = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.event === "nse_host_redirect");
    expect(redirectEvents).toEqual([
      {
        event: "nse_host_redirect",
        from: "https://www.nseindia.com",
        to: "https://www.nseindia.in"
      }
    ]);
  });

  it("emits ONE nse_blocked event on warm-up 403, makes NO further NSE calls across nse_current/nse_subscription/nse_bid_details, and continues with InvestorGain & IPOWatch without failing the run", async () => {
    const logs: string[] = [];
    const calledUrls: string[] = [];

    const igCatalogHtml = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><a href="/gmp/alpha-tech-ipo/1901/" title="Alpha Tech">Alpha Tech</a><span class="badge">IPO</span></td>
            <td data-label="Price">100 - 110</td>
            <td data-label="IPO Size">500 Cr</td>
            <td data-label="Lot">100</td>
            <td data-label="Open">03-Dec-2026</td>
            <td data-label="Close">05-Dec-2026</td>
            <td data-label="BoA Dt">08-Dec-2026</td>
            <td data-label="Listing">10-Dec-2026</td>
          </tr>
        </tbody>
      </table>
    `;

    const igSubHtml = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><a href="/subscription/alpha-tech-ipo/1901/" title="Alpha Tech">Alpha Tech</a><span class="badge">IPO</span></td>
            <td data-label="Total">2.50<br><small>04th Dec 11:30</small></td>
            <td data-label="QIB">1.20</td>
            <td data-label="SHNI">3.10</td>
            <td data-label="BHNI">2.80</td>
            <td data-label="NII">2.90</td>
            <td data-label="RII">3.40</td>
            <td data-label="IPO Size">500 Cr</td>
            <td data-label="IPO Price">110</td>
            <td data-label="Closing Date">05-Dec-2026</td>
          </tr>
        </tbody>
      </table>
    `;

    const ipoWatchHtml = `
      <table>
        <thead><tr><th>IPO</th><th>Date</th><th>Type</th><th>Price</th></tr></thead>
        <tbody>
          <tr><td>Alpha Tech</td><td>3 Dec - 5 Dec 2026</td><td>Mainboard</td><td>100 - 110</td></tr>
        </tbody>
      </table>
    `;

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      calledUrls.push(url);

      if (url.includes("nseindia.in") || url.includes("nseindia.com")) {
        return makeResponse(403, "<html>Access Denied - www.nseindia.in</html>", {
          "content-type": "text/html"
        });
      }
      if (url.includes("investorgain.com/report/live-ipo-gmp/331/")) {
        return makeResponse(200, igCatalogHtml, { "content-type": "text/html" });
      }
      if (url.includes("investorgain.com/report/ipo-subscription-live/333/")) {
        return makeResponse(200, igSubHtml, { "content-type": "text/html" });
      }
      if (url.includes("ipowatch.in/upcoming-ipo-list/")) {
        return makeResponse(200, ipoWatchHtml, { "content-type": "text/html" });
      }
      if (url.includes("ipowatch.in/ipo-grey-market-premium-latest-ipo-gmp/")) {
        return makeResponse(
          200,
          `
            <table><thead><tr><th>IPO</th><th>GMP</th></tr></thead><tbody><tr><td>Ignored</td><td>10</td></tr></tbody></table>
            <table>
              <thead><tr><th>Company</th><th>List Date</th><th>Issue Price</th><th>List Price</th></tr></thead>
              <tbody><tr><td>Foodlink F&amp;B Holdings</td><td>03 Dec 2026</td><td>₹191</td><td>₹192</td></tr></tbody>
            </table>
          `,
          { "content-type": "text/html" }
        );
      }
      return makeResponse(404, "not found");
    });

    vi.stubGlobal("fetch", mockFetch);

    const nowMs = istDateToUtcMs(2026, 12, 4)! + 12 * 60 * 60 * 1000; // 04 Dec 2026 12:00 IST (Friday)
    const client = new PoliteHttpClient({
      minHostDelayMs: 0,
      nseBaseUrl: "https://www.nseindia.in",
      log: (line) => logs.push(line)
    });
    const gemini = new GeminiFallbackExtractor({ apiKey: "" });
    const store = new InMemorySyncStore();

    const summary = await runSyncPipeline({
      store,
      runMode: "all",
      isManualDispatch: true,
      nowMs,
      log: (line) => logs.push(line),
      fetchSources: (phases, context) =>
        fetchAllEnabledSources(
          client,
          gemini,
          phases,
          nowMs,
          (line) => logs.push(line),
          [
            ...(context?.liveNseSymbols ?? []),
            { symbol: "ALPHATECH", companyName: "Alpha Tech", boardType: "MAINBOARD" }
          ],
          context?.rememberedSmeSeries ?? null
        )
    });

    // ONLY ONE NSE HTTP call (the first warm-up GET https://www.nseindia.in/) — ZERO further NSE calls!
    const nseCalls = calledUrls.filter((u) => u.includes("nseindia."));
    expect(nseCalls).toEqual(["https://www.nseindia.in/"]);
    expect(client.isNseBlocked()).toBe(true);

    // Exactly ONE nse_blocked event emitted
    const blockedEvents = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.event === "nse_blocked");
    expect(blockedEvents).toEqual([
      {
        event: "nse_blocked",
        host: "www.nseindia.in",
        status: 403
      }
    ]);

    // InvestorGain and IPOWatch continued normally and the run succeeded!
    expect(summary.allSourcesFailed).toBe(false);
    expect(summary.wroteBundle).toBe(true);
    expect(summary.sourcesOk).toEqual([
      "investorgain_catalog",
      "investorgain_subscription",
      "ipowatch_listed",
      "ipowatch_upcoming"
    ]);
    expect(summary.sourcesFailed).toEqual([]);
    expect(summary.sourceErrors.nse_current).toBe("blocked (HTTP 403)");
    expect(summary.sourceErrors.nse_subscription).toBe("blocked (HTTP 403)");
    const alpha = store.bundle?.ipos.find((i) => i.companyName === "Alpha Tech");
    expect(alpha).toBeDefined();
    expect(alpha?.totalSubX).toBe(2.5);
  });

  it("emits ONE nse_blocked event on HTTP 429 on first API call and skips subsequent NSE requests", async () => {
    const logs: string[] = [];
    const calledUrls: string[] = [];

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      calledUrls.push(url);
      if (url === "https://www.nseindia.in/" || url === "https://www.nseindia.in/market-data/all-upcoming-issues-ipo") {
        return makeResponse(200, "<html>ok</html>", { "set-cookie": "nsit=ok; Path=/" });
      }
      if (url === "https://www.nseindia.in/api/ipo-current-issue") {
        return makeResponse(429, "Too Many Requests");
      }
      return makeResponse(200, "{}");
    });

    vi.stubGlobal("fetch", mockFetch);

    const client = new PoliteHttpClient({
      minHostDelayMs: 0,
      nseBaseUrl: "https://www.nseindia.in",
      log: (line) => logs.push(line)
    });

    const [r1, r2] = await Promise.all([
      client.fetchNseJson("https://www.nseindia.in/api/ipo-current-issue"),
      client.fetchNseJson("https://www.nseindia.in/api/ipo-bid-details?symbol=TEST&series=EQ")
    ]);

    expect(r1.ok).toBe(false);
    expect(r1.blocked).toBe(true);
    expect(r1.status).toBe(429);
    expect(r2.ok).toBe(false);
    expect(r2.blocked).toBe(true);

    // Bid details endpoint was NEVER called!
    expect(calledUrls).toEqual([
      "https://www.nseindia.in/",
      "https://www.nseindia.in/market-data/all-upcoming-issues-ipo",
      "https://www.nseindia.in/api/ipo-current-issue"
    ]);

    const blockedEvents = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.event === "nse_blocked");
    expect(blockedEvents).toEqual([
      {
        event: "nse_blocked",
        host: "www.nseindia.in",
        status: 429
      }
    ]);
  });
});

describe("Two-group selection caps (MAX_IPOS_ACTIVE & MAX_IPOS_LISTED) and listingPrice 3-day refresh", () => {
  const DEC_04_2026_NOON_IST = istDateToUtcMs(2026, 12, 4)! + 12 * 60 * 60 * 1000;

  it("keeps Foodlink (listed 03 Dec) on 04 Dec even when 20 active IPOs exist", () => {
    const activeIpos: IpoBundleItem[] = Array.from({ length: 20 }, (_, idx) =>
      makeItem({
        id: `active-${idx + 1}-mainboard`,
        companyName: `Active Corp ${idx + 1} Limited`,
        normalizedKey: `active corp ${idx + 1}`,
        status: idx < 10 ? "LIVE" : "UPCOMING",
        openDate: idx < 10 ? "02 Dec 2026" : "08 Dec 2026",
        closeDate: idx < 10 ? "05 Dec 2026" : "10 Dec 2026",
        allotmentDate: idx < 10 ? "08 Dec 2026" : "11 Dec 2026",
        listingDate: idx < 10 ? "10 Dec 2026" : "15 Dec 2026"
      })
    );

    const foodlink = makeItem({
      id: "foodlink-fb-holdings-mainboard",
      companyName: "Foodlink F&B Holdings",
      normalizedKey: "foodlink fb holdings",
      status: "CLOSED",
      openDate: "26 Nov 2026",
      closeDate: "28 Nov 2026",
      allotmentDate: "01 Dec 2026",
      listingDate: "03 Dec 2026",
      priceLow: 120,
      priceHigh: 128,
      listingPrice: 142
    });

    const { ipos, stats } = selectRelevantIpos([...activeIpos, foodlink], DEC_04_2026_NOON_IST);

    expect(ipos).toHaveLength(21);
    expect(ipos.some((i) => i.id === "foodlink-fb-holdings-mainboard")).toBe(true);
    expect(stats.maxIposActive).toBe(DEFAULT_MAX_IPOS_ACTIVE);
    expect(stats.maxIposListed).toBe(DEFAULT_MAX_IPOS_LISTED);
    expect(stats.activeCount).toBe(20);
    expect(stats.listedCount).toBe(1);
    expect(stats.droppedByReason.overCap).toBe(0);
    expect(stats.droppedByReason.overActiveCap).toBe(0);
    expect(stats.droppedByReason.overListedCap).toBe(0);
  });

  it("drops a listing older than 14 days under droppedByReason.tooOld and caps recently listed at MAX_IPOS_LISTED (most recent first)", () => {
    // 10 recently listed within 14 days (days -1 .. -10) + 1 listing older than 14 days (-15d)
    const listedItems: IpoBundleItem[] = Array.from({ length: 10 }, (_, idx) => {
      const daysAgo = idx + 1; // 1..10 days ago
      const listMs = DEC_04_2026_NOON_IST - daysAgo * DAY_MS;
      return makeItem({
        id: `listed-${daysAgo}d-mainboard`,
        companyName: `Listed ${daysAgo}d Ago Ltd`,
        normalizedKey: `listed ${daysAgo}d ago`,
        status: "CLOSED",
        openDate: formatIstDate(listMs - 6 * DAY_MS),
        closeDate: formatIstDate(listMs - 4 * DAY_MS),
        allotmentDate: formatIstDate(listMs - 2 * DAY_MS),
        listingDate: formatIstDate(listMs)
      });
    });

    const olderThan14DaysMs = DEC_04_2026_NOON_IST - 15 * DAY_MS; // 19 Nov 2026 (15 days ago)
    const oldListing = makeItem({
      id: "old-listed-15d-mainboard",
      companyName: "Old Listed 15d Corp",
      normalizedKey: "old listed 15d",
      status: "CLOSED",
      openDate: formatIstDate(olderThan14DaysMs - 6 * DAY_MS),
      closeDate: formatIstDate(olderThan14DaysMs - 4 * DAY_MS),
      allotmentDate: formatIstDate(olderThan14DaysMs - 2 * DAY_MS),
      listingDate: formatIstDate(olderThan14DaysMs)
    });

    const { ipos, stats } = selectRelevantIpos(
      [...listedItems, oldListing],
      DEC_04_2026_NOON_IST
    );

    expect(ipos).toHaveLength(8);
    expect(ipos.map((i) => i.id)).toEqual([
      "listed-1d-mainboard",
      "listed-2d-mainboard",
      "listed-3d-mainboard",
      "listed-4d-mainboard",
      "listed-5d-mainboard",
      "listed-6d-mainboard",
      "listed-7d-mainboard",
      "listed-8d-mainboard"
    ]);
    expect(ipos.some((i) => i.id === "old-listed-15d-mainboard")).toBe(false);
    expect(stats.activeCount).toBe(0);
    expect(stats.listedCount).toBe(8);
    expect(stats.listedBeforeCap).toBe(10);
    expect(stats.droppedByReason.tooOld).toBe(1);
    expect(stats.droppedByReason.overListedCap).toBe(2);
    expect(stats.droppedByReason.overActiveCap).toBe(0);
    expect(stats.droppedByReason.overCap).toBe(2);
  });

  it("supports overriding both MAX_IPOS_ACTIVE and MAX_IPOS_LISTED via env variables", () => {
    process.env.MAX_IPOS_ACTIVE = "3";
    process.env.MAX_IPOS_LISTED = "2";
    expect(parseMaxIposActive()).toBe(3);
    expect(parseMaxIposListed()).toBe(2);

    const active = Array.from({ length: 5 }, (_, idx) =>
      makeItem({
        id: `act-${idx}-mainboard`,
        companyName: `Active ${idx} Corp`,
        normalizedKey: `active ${idx}`,
        openDate: "03 Dec 2026",
        closeDate: formatIstDate(DEC_04_2026_NOON_IST + (idx + 1) * DAY_MS),
        listingDate: formatIstDate(DEC_04_2026_NOON_IST + (idx + 5) * DAY_MS)
      })
    );
    const listed = Array.from({ length: 4 }, (_, idx) => {
      const listMs = DEC_04_2026_NOON_IST - (idx + 1) * DAY_MS;
      return makeItem({
        id: `lst-${idx}-mainboard`,
        companyName: `Listed ${idx} Corp`,
        normalizedKey: `listed ${idx}`,
        status: "CLOSED",
        openDate: formatIstDate(listMs - 6 * DAY_MS),
        closeDate: formatIstDate(listMs - 4 * DAY_MS),
        listingDate: formatIstDate(listMs)
      });
    });

    const { ipos, stats } = selectRelevantIpos([...active, ...listed], DEC_04_2026_NOON_IST);
    expect(ipos).toHaveLength(5);
    expect(stats.maxIposActive).toBe(3);
    expect(stats.maxIposListed).toBe(2);
    expect(stats.activeCount).toBe(3);
    expect(stats.listedCount).toBe(2);
    expect(stats.droppedByReason.overActiveCap).toBe(2);
    expect(stats.droppedByReason.overListedCap).toBe(2);
    expect(stats.droppedByReason.overCap).toBe(4);
  });

  it("keeps refreshing listingPrice (decoded L@price from InvestorGain) during the first 3 days after listing and preserves it after day 3", () => {
    // Day 0 (03 Dec): listed with initial listingPrice 140
    const existingFoodlink = makeItem({
      id: "foodlink-fb-holdings-mainboard",
      companyName: "Foodlink F&B Holdings",
      normalizedKey: "foodlink fb holdings",
      status: "CLOSED",
      openDate: "26 Nov 2026",
      closeDate: "28 Nov 2026",
      allotmentDate: "01 Dec 2026",
      listingDate: "03 Dec 2026",
      priceLow: 120,
      priceHigh: 128,
      listingPrice: 140,
      lastSeenAtMs: DEC_04_2026_NOON_IST - 2 * 60 * 60 * 1000
    });

    // Day 1 (04 Dec — within 3-day window): InvestorGain reports updated L@145.5 -> MUST refresh
    const day1Record: RawIpoRecord = {
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      source: "investorgain_catalog",
      openDate: "26 Nov 2026",
      closeDate: "28 Nov 2026",
      allotmentDate: "01 Dec 2026",
      listingDate: "03 Dec 2026",
      priceLow: 120,
      priceHigh: 128,
      listingPrice: 145.5,
      lotSize: 100,
      issueSizeCr: 500
    };

    const day1Result = mergeIpoCatalogWithStats(
      [existingFoodlink],
      [day1Record],
      [],
      DEC_04_2026_NOON_IST
    );
    expect(day1Result.ipos).toHaveLength(1);
    expect(day1Result.ipos[0].listingPrice).toBe(145.5);

    // Day 5 (08 Dec — beyond 3-day window): already captured listingPrice 145.5 is preserved
    const dec08Ms = istDateToUtcMs(2026, 12, 8)! + 12 * 60 * 60 * 1000;
    const storedAfterDay3: IpoBundleItem = {
      ...day1Result.ipos[0],
      lastSeenAtMs: dec08Ms - 2 * 60 * 60 * 1000
    };
    const day5Result = mergeIpoCatalogWithStats(
      [storedAfterDay3],
      [{ ...day1Record, listingPrice: 199 }],
      [],
      dec08Ms
    );
    expect(day5Result.ipos).toHaveLength(1);
    expect(day5Result.ipos[0].listingPrice).toBe(145.5);
  });
});
