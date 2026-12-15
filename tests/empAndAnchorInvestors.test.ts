import { describe, expect, it, vi } from "vitest";
import type { SyncStore } from "../src/firestore.js";
import { PoliteHttpClient } from "../src/http.js";
import { GeminiFallbackExtractor } from "../src/geminiFallback.js";
import { computeIposHash, isListedLiteItemShape } from "../src/merge.js";
import {
  MAX_ANCHOR_INVESTORS,
  parseInvestorGainDetailAnchorInvestorsHtml,
  parseInvestorGainDetailEmpHtml,
  parseInvestorGainDetailPageHtml
} from "../src/parsers/htmlTables.js";
import { fetchAllEnabledSources } from "../src/sources.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  AnchorInvestorEntry,
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord,
  RawSubscriptionRecord
} from "../src/types.js";

// Weekday Mon 14 Dec 2026 12:00 IST (06:30 UTC) — inside 10:00..18:00 IST subscription window
const DEC_14_2026_NOON_IST = Date.UTC(2026, 11, 14, 6, 30, 0);

function makeItem(
  overrides: Partial<IpoBundleItem> & { id: string; companyName: string }
): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "14 Dec 2026",
    closeDate: "16 Dec 2026",
    allotmentDate: "17 Dec 2026",
    listingDate: "21 Dec 2026",
    priceLow: 100,
    priceHigh: 110,
    lastRealPriceLow: 100,
    lastRealPriceHigh: 110,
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
    registrarName: "KFin Technologies Ltd",
    registrarUrl: "https://ipostatus.kfintech.com/",
    sources: ["investorgain_catalog"],
    lastSeenAtMs: DEC_14_2026_NOON_IST - 3_600_000,
    ...overrides
  };
}

function createMemoryStore(initialBundle: IpoLiveBundleDoc | null): SyncStore & {
  savedBundle: IpoLiveBundleDoc | null;
  savedMeta: IpoLiveMetaDoc | null;
} {
  const store = {
    savedBundle: initialBundle,
    savedMeta: null as IpoLiveMetaDoc | null,
    async readBundle() {
      return store.savedBundle;
    },
    async readMeta() {
      return store.savedMeta;
    },
    async readOverrides() {
      return [];
    },
    async writeBundle(bundle: Omit<IpoLiveBundleDoc, "updatedAt">) {
      store.savedBundle = { ...bundle, updatedAt: new Date(DEC_14_2026_NOON_IST) };
    },
    async writeMeta(meta: Omit<IpoLiveMetaDoc, "updatedAt">) {
      store.savedMeta = { ...meta, updatedAt: new Date(DEC_14_2026_NOON_IST) };
    }
  };
  return store;
}

function parseJsonLogs(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // ignore non-JSON log lines
    }
  }
  return out;
}

const SAMPLE_DETAIL_WITH_EMP_AND_ANCHORS = `
  <html>
    <body>
      <h2>Live Subscription Status</h2>
      <table>
        <thead>
          <tr>
            <th>Investor Category</th>
            <th>Subscription (times)</th>
            <th>Shares Offered</th>
            <th>Shares Bid For</th>
            <th>Lots</th>
            <th>% of Total</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>QIB (Ex Anchor)</td>
            <td>12.40x</td>
            <td>10,00,000</td>
            <td>1,24,00,000</td>
            <td>12,400</td>
            <td>45.2%</td>
          </tr>
          <tr>
            <td>NII (HNI)</td>
            <td>8.10x</td>
            <td>7,50,000</td>
            <td>60,75,000</td>
            <td>6,075</td>
            <td>22.1%</td>
          </tr>
          <tr>
            <td>Retail</td>
            <td>5.05x</td>
            <td>17,50,000</td>
            <td>88,37,500</td>
            <td>8,837</td>
            <td>28.5%</td>
          </tr>
          <tr>
            <td>EMP</td>
            <td>6.19x</td>
            <td>1,00,000</td>
            <td>6,19,000</td>
            <td>6,190</td>
            <td>4.20%</td>
          </tr>
          <tr>
            <td>Total</td>
            <td>9.50x</td>
            <td>36,00,000</td>
            <td>2,79,31,500</td>
            <td>33,502</td>
            <td>100%</td>
          </tr>
        </tbody>
      </table>

      <h2>Day-wise Subscription</h2>
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>QIB</th>
            <th>NII</th>
            <th>bNII</th>
            <th>sNII</th>
            <th>Retail</th>
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Day 1 (14 Dec 2026 05:00 PM)</td>
            <td>12.40x</td>
            <td>8.10x</td>
            <td>7.00x</td>
            <td>10.20x</td>
            <td>5.05x</td>
            <td>9.50x</td>
          </tr>
        </tbody>
      </table>

      <h2>Anchor Investors List</h2>
      <table>
        <thead>
          <tr>
            <th>Anchor Investor</th>
            <th>No. of Equity Shares Allotted</th>
            <th>Amount (Rs. in Cr.)</th>
            <th>% Allocated</th>
            <th>% of Issue</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>SBI Mutual Fund</td>
            <td>10,00,000</td>
            <td>₹50.25 Cr</td>
            <td>33.50%</td>
            <td>10.05%</td>
          </tr>
          <tr>
            <td>HDFC Trustee Co Ltd</td>
            <td>6,00,000</td>
            <td>30.75</td>
            <td>20.50%</td>
            <td>6.15%</td>
          </tr>
          <tr>
            <td>Total</td>
            <td>16,00,000</td>
            <td>81.00</td>
            <td>54.00%</td>
            <td>16.20%</td>
          </tr>
        </tbody>
      </table>
    </body>
  </html>
`;

const SAMPLE_DETAIL_WITHOUT_EMP_OR_ANCHORS = `
  <html>
    <body>
      <h2>Live Subscription Status</h2>
      <table>
        <thead>
          <tr>
            <th>Investor Category</th>
            <th>Subscription (times)</th>
            <th>Shares Bid For</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>QIB (Ex Anchor)</td>
            <td>2.10x</td>
            <td>21,00,000</td>
          </tr>
          <tr>
            <td>Retail</td>
            <td>1.40x</td>
            <td>24,50,000</td>
          </tr>
        </tbody>
      </table>
    </body>
  </html>
`;

const REPORT_333_LIVE_AND_LISTED_HTML = `
  <table>
    <thead>
      <tr>
        <th>Name</th>
        <th>Total</th>
        <th>QIB</th>
        <th>SHNI</th>
        <th>BHNI</th>
        <th>NII</th>
        <th>RII</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td data-label="Name">
          <a href="/subscription/alpha-active-ipo/2101/">Alpha Active Limited</a>
          <span class="badge">IPO</span>
        </td>
        <td data-label="Total">9.50x 14 Dec 2026 12:00 PM</td>
        <td data-label="QIB">12.40</td>
        <td data-label="SHNI">10.20</td>
        <td data-label="BHNI">7.00</td>
        <td data-label="NII">8.10</td>
        <td data-label="RII">5.05</td>
      </tr>
      <tr>
        <td data-label="Name">
          <a href="/subscription/zeta-listed-ipo/2102/">Zeta Listed Limited</a>
          <span class="badge">IPO</span>
        </td>
        <td data-label="Total">25.00x 10 Dec 2026 05:00 PM</td>
        <td data-label="QIB">40.00</td>
        <td data-label="SHNI">20.00</td>
        <td data-label="BHNI">18.00</td>
        <td data-label="NII">19.00</td>
        <td data-label="RII">15.00</td>
      </tr>
    </tbody>
  </table>
`;

describe("EMP subscription and Anchor Investor parsing + sync gates", () => {
  it("parses EMP row (6.19x, shares, lots, % of total) and returns all null when EMP row is missing", () => {
    const parsedEmp = parseInvestorGainDetailEmpHtml(SAMPLE_DETAIL_WITH_EMP_AND_ANCHORS);
    expect(parsedEmp).toEqual({
      empFound: true,
      empSubX: 6.19,
      empShares: 619000,
      empLots: 6190,
      empPctOfTotal: 4.2
    });

    const empEmployeesHtml = `
      <table>
        <thead>
          <tr>
            <th>Category</th>
            <th>Times</th>
            <th>Shares</th>
            <th>Lots</th>
            <th>% of Total</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td data-label="Category">Employees</td>
            <td data-label="Times">3.25</td>
            <td data-label="Shares">50,000</td>
            <td data-label="Lots">500</td>
            <td data-label="% of Total">2.5%</td>
          </tr>
        </tbody>
      </table>
    `;
    expect(parseInvestorGainDetailEmpHtml(empEmployeesHtml)).toEqual({
      empFound: true,
      empSubX: 3.25,
      empShares: 50000,
      empLots: 500,
      empPctOfTotal: 2.5
    });

    const missingEmp = parseInvestorGainDetailEmpHtml(SAMPLE_DETAIL_WITHOUT_EMP_OR_ANCHORS);
    expect(missingEmp).toEqual({
      empFound: false,
      empSubX: null,
      empShares: null,
      empLots: null,
      empPctOfTotal: null
    });
  });

  it("caps anchor investors at 60 rows and returns empty list when table is missing", () => {
    const rowsHtml = Array.from({ length: 65 }, (_, idx) => `
      <tr>
        <td>Anchor Fund ${idx + 1}</td>
        <td>10,000</td>
        <td>2.00</td>
        <td>1.50%</td>
        <td>0.45%</td>
      </tr>
    `).join("\n");
    const bigAnchorHtml = `
      <h2>Anchor Investors Allocation</h2>
      <table>
        <thead>
          <tr>
            <th>Anchor Investor Name</th>
            <th>Shares Allotted</th>
            <th>Amount (Cr)</th>
            <th>% Allocated</th>
            <th>% of Issue</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
    const parsedBig = parseInvestorGainDetailAnchorInvestorsHtml(bigAnchorHtml);
    expect(parsedBig.found).toBe(true);
    expect(parsedBig.anchorInvestors).toHaveLength(MAX_ANCHOR_INVESTORS);
    expect(parsedBig.anchorCount).toBe(MAX_ANCHOR_INVESTORS);
    expect(parsedBig.anchorTotalCr).toBe(120);

    const parsedEmpty = parseInvestorGainDetailAnchorInvestorsHtml(SAMPLE_DETAIL_WITHOUT_EMP_OR_ANCHORS);
    expect(parsedEmpty).toEqual({
      found: false,
      anchorInvestors: [],
      anchorTotalCr: 0,
      anchorCount: 0
    });
  });

  it("1) an active item with the anchor table stores all rows and total amount, and 3) EMP 6.19x stores empSubX: 6.19", async () => {
    const upcomingOrLive = makeItem({
      id: "alpha-active-mainboard",
      companyName: "Alpha Active Limited",
      status: "LIVE",
      investorgainId: "2101",
      subscriptionPagePath: "/subscription/alpha-active-ipo/2101/"
    });
    const store = createMemoryStore({
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [upcomingOrLive]
    });

    const requestedUrls: string[] = [];
    const logs: string[] = [];
    const client = new PoliteHttpClient({ minHostDelayMs: 0, log: () => {} });
    vi.spyOn(client, "fetchText").mockImplementation(async (url: string) => {
      requestedUrls.push(url);
      if (url.includes("/report/ipo-subscription-live/333/")) {
        return { ok: true, status: 200, contentType: "text/html", body: REPORT_333_LIVE_AND_LISTED_HTML, attempts: 1 };
      }
      if (url.includes("/subscription/alpha-active-ipo/2101/")) {
        return { ok: true, status: 200, contentType: "text/html", body: SAMPLE_DETAIL_WITH_EMP_AND_ANCHORS, attempts: 1 };
      }
      return { ok: false, status: 404, contentType: "text/plain", body: "", attempts: 1, error: "HTTP 404" };
    });
    const gemini = new GeminiFallbackExtractor();

    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: (phases, context) =>
        fetchAllEnabledSources(
          client,
          gemini,
          phases,
          DEC_14_2026_NOON_IST,
          (line) => logs.push(line),
          context?.liveNseSymbols ?? [],
          context?.rememberedSmeSeries ?? null,
          context?.dailySubTargets ?? [],
          context?.existingItems ?? []
        )
    });

    const saved = store.savedBundle!.ipos.find((i) => i.id === "alpha-active-mainboard")!;
    expect(saved.empSubX).toBe(6.19);
    expect(saved.empShares).toBe(619000);
    expect(saved.empLots).toBe(6190);
    expect(saved.empPctOfTotal).toBe(4.2);

    expect(saved.anchorCount).toBe(2);
    expect(saved.anchorTotalCr).toBe(81);
    expect(saved.anchorInvestors).toEqual([
      {
        name: "SBI Mutual Fund",
        sharesAllotted: 1000000,
        amountCr: 50.25,
        pctAllocated: 33.5,
        pctOfIssue: 10.05
      },
      {
        name: "HDFC Trustee Co Ltd",
        sharesAllotted: 600000,
        amountCr: 30.75,
        pctAllocated: 20.5,
        pctOfIssue: 6.15
      }
    ]);

    const events = parseJsonLogs(logs);
    expect(events.find((e) => e.event === "anchorFetched")).toEqual({
      event: "anchorFetched",
      count: 1,
      ids: ["alpha-active-mainboard"]
    });
    expect(events.find((e) => e.event === "empFetched")).toEqual({
      event: "empFetched",
      count: 1,
      ids: ["alpha-active-mainboard"]
    });
    expect(requestedUrls.some((u) => u.includes("/subscription/alpha-active-ipo/2101/"))).toBe(true);
  });

  it("2) an item with no anchor table and no EMP row stores empty anchor list and null EMP (never 0)", async () => {
    const betaUpcoming = makeItem({
      id: "beta-upcoming-mainboard",
      companyName: "Beta Upcoming Limited",
      status: "UPCOMING",
      openDate: "18 Dec 2026",
      closeDate: "21 Dec 2026",
      allotmentDate: "22 Dec 2026",
      listingDate: "24 Dec 2026",
      investorgainId: "2103",
      subscriptionPagePath: "/subscription/beta-upcoming-ipo/2103/"
    });
    const store = createMemoryStore({
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [betaUpcoming]
    });

    const client = new PoliteHttpClient({ minHostDelayMs: 0, log: () => {} });
    vi.spyOn(client, "fetchText").mockImplementation(async (url: string) => {
      if (url.includes("/subscription/beta-upcoming-ipo/2103/")) {
        return { ok: true, status: 200, contentType: "text/html", body: SAMPLE_DETAIL_WITHOUT_EMP_OR_ANCHORS, attempts: 1 };
      }
      if (url.includes("/report/live-ipo-gmp/331/")) {
        return {
          ok: true,
          status: 200,
          contentType: "text/html",
          body: `<table><thead><tr><th>Name</th><th>Price</th><th>IPO Size</th><th>Lot</th><th>Open</th><th>Close</th><th>BoA</th><th>Listing</th></tr></thead><tbody><tr><td data-label="Name"><a href="/gmp/beta-upcoming-ipo/2103/">Beta Upcoming Limited</a> <span class="badge">IPO</span></td><td data-label="Price">100 - 110</td><td data-label="IPO Size">500 Cr</td><td data-label="Lot">100</td><td data-label="Open">18 Dec 2026</td><td data-label="Close">21 Dec 2026</td><td data-label="BoA">22 Dec 2026</td><td data-label="Listing">24 Dec 2026</td></tr></tbody></table>`,
          attempts: 1
        };
      }
      return { ok: false, status: 404, contentType: "text/plain", body: "", attempts: 1, error: "HTTP 404" };
    });
    const gemini = new GeminiFallbackExtractor();

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: () => {},
      fetchSources: (phases, context) =>
        fetchAllEnabledSources(
          client,
          gemini,
          phases,
          DEC_14_2026_NOON_IST,
          () => {},
          context?.liveNseSymbols ?? [],
          context?.rememberedSmeSeries ?? null,
          context?.dailySubTargets ?? [],
          context?.existingItems ?? []
        )
    });

    const saved = store.savedBundle!.ipos.find((i) => i.id === "beta-upcoming-mainboard")!;
    expect(Array.isArray(saved.anchorInvestors)).toBe(true);
    expect(saved.anchorInvestors).toEqual([]);
    expect(saved.anchorTotalCr).toBe(0);
    expect(saved.anchorCount).toBe(0);
    expect(saved.empSubX).toBeNull();
    expect(saved.empShares).toBeNull();
    expect(saved.empLots).toBeNull();
    expect(saved.empPctOfTotal).toBeNull();
  });

  it("4) a listed item does not fetch the detail page and keeps minimal lite record", async () => {
    const listedItem = makeItem({
      id: "zeta-listed-mainboard",
      companyName: "Zeta Listed Limited",
      status: "LISTED",
      openDate: "6 Dec 2026",
      closeDate: "8 Dec 2026",
      allotmentDate: "9 Dec 2026",
      listingDate: "10 Dec 2026",
      investorgainId: "2102",
      subscriptionPagePath: "/subscription/zeta-listed-ipo/2102/",
      listingPrice: 145
    });
    const activeItem = makeItem({
      id: "alpha-active-mainboard",
      companyName: "Alpha Active Limited",
      status: "LIVE",
      investorgainId: "2101",
      subscriptionPagePath: "/subscription/alpha-active-ipo/2101/"
    });
    const store = createMemoryStore({
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [listedItem, activeItem]
    });

    const requestedUrls: string[] = [];
    const logs: string[] = [];
    const client = new PoliteHttpClient({ minHostDelayMs: 0, log: () => {} });
    vi.spyOn(client, "fetchText").mockImplementation(async (url: string) => {
      requestedUrls.push(url);
      if (url.includes("/report/ipo-subscription-live/333/")) {
        // Report 333 HTML contains BOTH Zeta Listed Limited and Alpha Active Limited
        return {
          ok: true,
          status: 200,
          contentType: "text/html",
          body: REPORT_333_LIVE_AND_LISTED_HTML,
          attempts: 1
        };
      }
      if (url.includes("/subscription/alpha-active-ipo/2101/")) {
        return { ok: true, status: 200, contentType: "text/html", body: SAMPLE_DETAIL_WITH_EMP_AND_ANCHORS, attempts: 1 };
      }
      return { ok: false, status: 404, contentType: "text/plain", body: "", attempts: 1, error: "HTTP 404" };
    });
    const gemini = new GeminiFallbackExtractor();

    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: (phases, context) =>
        fetchAllEnabledSources(
          client,
          gemini,
          phases,
          DEC_14_2026_NOON_IST,
          (line) => logs.push(line),
          context?.liveNseSymbols ?? [],
          context?.rememberedSmeSeries ?? null,
          context?.dailySubTargets ?? [],
          context?.existingItems ?? []
        )
    });

    expect(requestedUrls.some((u) => u.includes("/subscription/alpha-active-ipo/2101/"))).toBe(true);
    expect(requestedUrls.some((u) => u.includes("/subscription/zeta-listed-ipo/2102/"))).toBe(false);
    const savedListed = store.savedBundle!.ipos.find((i) => i.id === "zeta-listed-mainboard")!;
    expect(isListedLiteItemShape(savedListed)).toBe(true);
    expect(savedListed.empSubX).toBeUndefined();
    expect(savedListed.anchorInvestors).toBeUndefined();
  });

  it("5) an item with stored anchor rows (and stored EMP) does not fetch the detail page again", async () => {
    const storedAnchors: AnchorInvestorEntry[] = [
      {
        name: "SBI Mutual Fund",
        sharesAllotted: 1000000,
        amountCr: 50.25,
        pctAllocated: 33.5,
        pctOfIssue: 10.05
      }
    ];
    // Upcoming IPO with stored anchors & EMP (or CLOSED frozen IPO with stored anchors & complete daily rows)
    const closedCompleteWithAnchors = makeItem({
      id: "closed-complete-mainboard",
      companyName: "Closed Complete Limited",
      status: "CLOSED",
      openDate: "10 Dec 2026",
      closeDate: "12 Dec 2026",
      allotmentDate: "13 Dec 2026",
      listingDate: "16 Dec 2026",
      qibSubX: 12.4,
      niiSubX: 8.1,
      bNiiSubX: 7.0,
      sNiiSubX: 10.2,
      retailSubX: 5.05,
      totalSubX: 9.5,
      subUpdatedAtMs: Date.UTC(2026, 11, 13, 4, 0),
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE",
      subFrozen: true,
      subNextMorningRefreshed: true,
      empSubX: 6.19,
      empShares: 619000,
      empLots: 6190,
      empPctOfTotal: 4.2,
      anchorInvestors: storedAnchors,
      anchorTotalCr: 50.25,
      anchorCount: 1,
      dailySubscriptions: [
        { dayLabel: "Day 1", dateLabel: "10-12-26", qibX: 1, niiX: 1, bNiiX: 1, sNiiX: 1, retailX: 1, totalX: 1 },
        { dayLabel: "Day 2", dateLabel: "11-12-26", qibX: 5, niiX: 4, bNiiX: 3, sNiiX: 5, retailX: 3, totalX: 4 },
        { dayLabel: "Day 3", dateLabel: "12-12-26", qibX: 12.4, niiX: 8.1, bNiiX: 7, sNiiX: 10.2, retailX: 5.05, totalX: 9.5 }
      ],
      investorgainId: "2104",
      subscriptionPagePath: "/subscription/closed-complete-ipo/2104/"
    });
    const store = createMemoryStore({
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 600_000).toISOString(),
      sourcesOk: ["investorgain_subscription"],
      sourcesFailed: [],
      ipos: [closedCompleteWithAnchors]
    });

    const requestedUrls: string[] = [];
    const logs: string[] = [];
    const client = new PoliteHttpClient({ minHostDelayMs: 0, log: () => {} });
    vi.spyOn(client, "fetchText").mockImplementation(async (url: string) => {
      requestedUrls.push(url);
      if (url.includes("/report/ipo-subscription-live/333/")) {
        return {
          ok: true,
          status: 200,
          contentType: "text/html",
          body: `
            <table>
              <thead><tr><th>Name</th><th>Total</th><th>QIB</th><th>NII</th><th>RII</th></tr></thead>
              <tbody>
                <tr>
                  <td data-label="Name"><a href="/subscription/closed-complete-ipo/2104/">Closed Complete Limited</a> <span class="badge">IPO</span></td>
                  <td data-label="Total">9.50x 13 Dec 2026 09:30 AM</td>
                  <td data-label="QIB">12.40</td>
                  <td data-label="NII">8.10</td>
                  <td data-label="RII">5.05</td>
                </tr>
              </tbody>
            </table>
          `,
          attempts: 1
        };
      }
      if (url.includes("/subscription/closed-complete-ipo/2104/")) {
        throw new Error("Should not fetch detail page when anchor rows & EMP are already stored!");
      }
      return { ok: false, status: 404, contentType: "text/plain", body: "", attempts: 1, error: "HTTP 404" };
    });
    const gemini = new GeminiFallbackExtractor();

    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: (phases, context) =>
        fetchAllEnabledSources(
          client,
          gemini,
          phases,
          DEC_14_2026_NOON_IST,
          (line) => logs.push(line),
          context?.liveNseSymbols ?? [],
          context?.rememberedSmeSeries ?? null,
          context?.dailySubTargets ?? [],
          context?.existingItems ?? []
        )
    });

    expect(requestedUrls.some((u) => u.includes("/subscription/closed-complete-ipo/2104/"))).toBe(false);
    const saved = (store.savedBundle?.ipos ?? [closedCompleteWithAnchors]).find(
      (i) => i.id === "closed-complete-mainboard"
    )!;
    expect(saved.anchorInvestors).toEqual(storedAnchors);
    expect(saved.empSubX).toBe(6.19);
    const events = parseJsonLogs(logs);
    expect(events.find((e) => e.event === "anchorFetched")).toEqual({
      event: "anchorFetched",
      count: 0,
      ids: []
    });
    expect(events.find((e) => e.event === "empFetched")).toEqual({
      event: "empFetched",
      count: 0,
      ids: []
    });
  });

  it("keeps EMP frozen on closed frozen IPO even if detail page has EMP row, while allowing missing anchors to populate", async () => {
    const closedFrozenMissingAnchors = makeItem({
      id: "closed-frozen-mainboard",
      companyName: "Closed Frozen Limited",
      status: "CLOSED",
      openDate: "10 Dec 2026",
      closeDate: "12 Dec 2026",
      allotmentDate: "13 Dec 2026",
      listingDate: "16 Dec 2026",
      qibSubX: 12.4,
      niiSubX: 8.1,
      retailSubX: 5.05,
      totalSubX: 9.5,
      subUpdatedAtMs: Date.UTC(2026, 11, 13, 4, 0),
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE",
      subFrozen: true,
      subNextMorningRefreshed: true,
      empSubX: null,
      anchorInvestors: [],
      dailySubscriptions: [
        { dayLabel: "Day 1", dateLabel: "10-12-26", qibX: 1, niiX: 1, bNiiX: 1, sNiiX: 1, retailX: 1, totalX: 1 },
        { dayLabel: "Day 2", dateLabel: "11-12-26", qibX: 5, niiX: 4, bNiiX: 3, sNiiX: 5, retailX: 3, totalX: 4 },
        { dayLabel: "Day 3", dateLabel: "12-12-26", qibX: 12.4, niiX: 8.1, bNiiX: 7, sNiiX: 10.2, retailX: 5.05, totalX: 9.5 }
      ],
      investorgainId: "2105",
      subscriptionPagePath: "/subscription/closed-frozen-ipo/2105/"
    });
    const store = createMemoryStore({
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 600_000).toISOString(),
      sourcesOk: ["investorgain_subscription"],
      sourcesFailed: [],
      ipos: [closedFrozenMissingAnchors]
    });

    const logs: string[] = [];
    const client = new PoliteHttpClient({ minHostDelayMs: 0, log: () => {} });
    vi.spyOn(client, "fetchText").mockImplementation(async (url: string) => {
      if (url.includes("/subscription/closed-frozen-ipo/2105/")) {
        return { ok: true, status: 200, contentType: "text/html", body: SAMPLE_DETAIL_WITH_EMP_AND_ANCHORS, attempts: 1 };
      }
      return { ok: false, status: 404, contentType: "text/plain", body: "", attempts: 1, error: "HTTP 404" };
    });
    const gemini = new GeminiFallbackExtractor();

    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: (phases, context) =>
        fetchAllEnabledSources(
          client,
          gemini,
          phases,
          DEC_14_2026_NOON_IST,
          (line) => logs.push(line),
          context?.liveNseSymbols ?? [],
          context?.rememberedSmeSeries ?? null,
          context?.dailySubTargets ?? [],
          context?.existingItems ?? []
        )
    });

    const saved = store.savedBundle!.ipos.find((i) => i.id === "closed-frozen-mainboard")!;
    // EMP remains frozen null
    expect(saved.empSubX).toBeNull();
    // Anchor rows (previously empty) are populated
    expect(saved.anchorCount).toBe(2);
    expect(saved.anchorTotalCr).toBe(81);

    const events = parseJsonLogs(logs);
    expect(events.find((e) => e.event === "anchorFetched")).toEqual({
      event: "anchorFetched",
      count: 1,
      ids: ["closed-frozen-mainboard"]
    });
    expect(events.find((e) => e.event === "empFetched")).toEqual({
      event: "empFetched",
      count: 0,
      ids: []
    });
  });

  it("changes computeIposHash when EMP or Anchor Investors are added", () => {
    const base = makeItem({
      id: "hash-test-mainboard",
      companyName: "Hash Test Limited",
      empSubX: null,
      anchorInvestors: [],
      anchorTotalCr: 0,
      anchorCount: 0
    });
    const hashBefore = computeIposHash([base]);
    const hashWithEmp = computeIposHash([{ ...base, empSubX: 6.19 }]);
    const hashWithAnchors = computeIposHash([
      {
        ...base,
        anchorInvestors: [
          {
            name: "SBI Mutual Fund",
            sharesAllotted: 1000,
            amountCr: 10,
            pctAllocated: 50,
            pctOfIssue: 5
          }
        ],
        anchorTotalCr: 10,
        anchorCount: 1
      }
    ]);
    expect(hashWithEmp).not.toBe(hashBefore);
    expect(hashWithAnchors).not.toBe(hashBefore);
  });
});
