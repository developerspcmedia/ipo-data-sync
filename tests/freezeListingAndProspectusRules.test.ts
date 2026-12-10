import { describe, expect, it } from "vitest";
import { getSubscriptionRefreshPhase } from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  evaluateSubscriptionFreeze,
  isClosedSubscriptionFrozen,
  mergeIpoCatalogWithStats,
  patchCatalogWithIncrementalUpdates
} from "../src/merge.js";
import {
  enrichBundleWithProspectusSummaries,
  isEligibleForProspectusSummary,
  type PdfPageChunk
} from "../src/prospectusSummary.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord
} from "../src/types.js";

const IST_OFFSET_MS = 330 * 60 * 1000;

function istDateTimeUtcMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0
): number {
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - IST_OFFSET_MS;
}

class InMemorySyncStore implements SyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle ? structuredClone(this.bundle) : null;
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta ? structuredClone(this.meta) : null;
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
    this.bundle = { ...structuredClone(doc), updatedAt: "SERVER_TS" };
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.meta = {
      ...(this.meta ?? {}),
      ...structuredClone(doc),
      updatedAt: "SERVER_TS"
    } as IpoLiveMetaDoc;
  }
}

function parseJsonLogs(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // ignore non-JSON log lines
    }
  }
  return out;
}

function makeItem(overrides: Partial<IpoBundleItem> = {}): IpoBundleItem {
  return {
    id: "cloud-interiors-sme",
    companyName: "Cloud Interiors Limited",
    normalizedKey: "cloud interiors",
    boardType: "SME",
    smeExchange: "NSE_SME",
    status: "CLOSED",
    openDate: "05 Dec 2026",
    closeDate: "09 Dec 2026",
    allotmentDate: "10 Dec 2026",
    listingDate: "12 Dec 2026",
    priceLow: 64,
    priceHigh: 66,
    lastRealPriceLow: 64,
    lastRealPriceHigh: 66,
    lotSize: 2000,
    issueSizeCr: 28.5,
    registrarName: "Bigshare Services",
    registrarUrl: "https://ipo.bigshareonline.com/IPO_Status.html",
    qibSubX: 1.5,
    bNiiSubX: 2.1,
    sNiiSubX: 1.9,
    niiSubX: 2.0,
    retailSubX: 3.2,
    employeeSubX: null,
    totalSubX: 2.4,
    subUpdatedAtMs: istDateTimeUtcMs(2026, 12, 9, 13, 20),
    subTotalSource: "investorgain_subscription",
    subscriptionSource: "investorgain",
    subscriptionScope: "COMPLETE",
    sources: ["investorgain_catalog", "investorgain_subscription"],
    lastSeenAtMs: istDateTimeUtcMs(2026, 12, 10, 9, 0),
    ...overrides
  };
}

describe("1. Freeze timing (closeDate < today IST AND subUpdatedAtMs >= 17:30 IST closeDate or next day)", () => {
  it("an item closed on 09 Dec with a 13:20 snapshot is not frozen on 10 Dec and logs subscriptionFreezeDeferred", async () => {
    const dec10Morning = istDateTimeUtcMs(2026, 12, 10, 10, 0);
    const dec09_1320 = istDateTimeUtcMs(2026, 12, 9, 13, 20);

    const cloudInteriors = makeItem({
      id: "cloud-interiors-sme",
      companyName: "Cloud Interiors Limited",
      closeDate: "09 Dec 2026",
      subUpdatedAtMs: dec09_1320,
      subFrozen: true // Even if prematurely set from a previous run, must unfreeze!
    });

    const decision = evaluateSubscriptionFreeze(cloudInteriors, dec10Morning);
    expect(decision.canFreeze).toBe(false);
    expect(decision.reason).toBe("snapshot_before_1730_ist_close_date");
    expect(isClosedSubscriptionFrozen(cloudInteriors, dec10Morning)).toBe(false);
    expect(getSubscriptionRefreshPhase(cloudInteriors, dec10Morning)).toBe("post_close_next_morning");

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "BEFORE",
      lastSuccessAt: new Date(dec09_1320).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [cloudInteriors]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: dec10Morning,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: []
        }
      ]
    });

    const saved = store.bundle!.ipos.find((i) => i.id === "cloud-interiors-sme")!;
    expect(saved.subFrozen).toBeUndefined();
    expect(isClosedSubscriptionFrozen(saved, dec10Morning)).toBe(false);

    const parsedLogs = parseJsonLogs(logs);
    const frozenLog = parsedLogs.find((e) => e.event === "subscriptionFrozen");
    expect(frozenLog).toEqual({ event: "subscriptionFrozen", count: 0, ids: [] });

    const deferredLog = parsedLogs.find(
      (e) => e.event === "subscriptionFreezeDeferred" && e.id === "cloud-interiors-sme"
    );
    expect(deferredLog).toEqual({
      event: "subscriptionFreezeDeferred",
      id: "cloud-interiors-sme",
      reason: "snapshot_before_1730_ist_close_date"
    });
  });

  it("an item closed on 09 Dec with a snapshot on or after 17:30 IST is frozen on 10 Dec", async () => {
    const dec10Morning = istDateTimeUtcMs(2026, 12, 10, 10, 0);
    const dec09_1730 = istDateTimeUtcMs(2026, 12, 9, 17, 30);

    const gujaratVictory = makeItem({
      id: "gujarat-victory-forgings-sme",
      companyName: "Gujarat Victory Forgings Limited",
      normalizedKey: "gujarat victory forgings",
      closeDate: "09 Dec 2026",
      subUpdatedAtMs: dec09_1730,
      subFrozen: undefined
    });

    expect(evaluateSubscriptionFreeze(gujaratVictory, dec10Morning)).toEqual({ canFreeze: true });
    expect(isClosedSubscriptionFrozen(gujaratVictory, dec10Morning)).toBe(true);

    const patched = patchCatalogWithIncrementalUpdates(
      [gujaratVictory],
      [],
      dec10Morning,
      20,
      true
    );
    expect(patched.ipos[0].subFrozen).toBe(true);
    expect(patched.subscriptionFreezeDeferred).toHaveLength(0);

    // Also verify end-to-end logging in runSyncPipeline
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "BEFORE",
      lastSuccessAt: new Date(dec09_1730).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [gujaratVictory]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: dec10Morning,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: []
        }
      ]
    });

    const parsedLogs = parseJsonLogs(logs);
    const frozenLog = parsedLogs.find((e) => e.event === "subscriptionFrozen");
    expect(frozenLog).toEqual({
      event: "subscriptionFrozen",
      count: 1,
      ids: ["gujarat-victory-forgings-sme"]
    });
    expect(parsedLogs.some((e) => e.event === "subscriptionFreezeDeferred")).toBe(false);
  });
});

describe("2. Listing price (no distance rejection + canonicalName & listingDate match)", () => {
  it("listingPrice 945 with priceHigh 657 is accepted and written", () => {
    const dec10Noon = istDateTimeUtcMs(2026, 12, 10, 12, 0);
    const existingEncube = makeItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals Limited",
      normalizedKey: "encube ethicals",
      boardType: "MAINBOARD",
      smeExchange: undefined,
      openDate: "03 Dec 2026",
      closeDate: "05 Dec 2026",
      allotmentDate: "08 Dec 2026",
      listingDate: "10 Dec 2026",
      priceLow: 625,
      priceHigh: 657,
      lastRealPriceLow: 625,
      lastRealPriceHigh: 657,
      lotSize: 22,
      issueSizeCr: 1120,
      listingPrice: undefined,
      sources: ["investorgain_catalog"]
    });

    const incoming: RawIpoRecord[] = [
      {
        companyName: "Encube Ethicals",
        boardType: "MAINBOARD",
        boardTypeConfidence: "weak_hint",
        source: "ipowatch_listed",
        listingDate: "10 Dec 2026",
        priceHigh: 657,
        listingPrice: 945
      }
    ];

    const res = mergeIpoCatalogWithStats([existingEncube], incoming, [], dec10Noon);
    const encube = res.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(encube).toBeDefined();
    expect(encube.priceHigh).toBe(657);
    expect(encube.listingPrice).toBe(945);
    expect(res.listingPriceNameMismatch).toHaveLength(0);
  });

  it("a listingPrice whose company name does not match is skipped and logged with listingPriceNameMismatch", async () => {
    const dec10Noon = istDateTimeUtcMs(2026, 12, 10, 12, 0);
    const existingEncube = makeItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals Limited",
      normalizedKey: "encube ethicals",
      boardType: "MAINBOARD",
      smeExchange: undefined,
      investorgainId: "9945",
      openDate: "03 Dec 2026",
      closeDate: "05 Dec 2026",
      allotmentDate: "08 Dec 2026",
      listingDate: "10 Dec 2026",
      priceLow: 625,
      priceHigh: 657,
      lastRealPriceLow: 625,
      lastRealPriceHigh: 657,
      lotSize: 22,
      issueSizeCr: 1120,
      listingPrice: undefined,
      sources: ["investorgain_catalog"]
    });

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "BEFORE",
      lastSuccessAt: new Date(dec10Noon - 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [existingEncube]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: dec10Noon,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            // Mislinked investorgainId pointing to a completely different company name with a listingPrice
            {
              companyName: "Unrelated Plastics Limited",
              boardType: "MAINBOARD",
              investorgainId: "9945",
              source: "investorgain_catalog",
              listingDate: "10 Dec 2026",
              priceHigh: 657,
              listingPrice: 410,
              lotSize: 22,
              issueSizeCr: 1120
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const encube = store.bundle!.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(encube).toBeDefined();
    expect(encube.listingPrice).toBeUndefined();

    const mismatchLog = parseJsonLogs(logs).find(
      (e) => e.event === "listingPriceNameMismatch" && e.id === "encube-ethicals-mainboard"
    );
    expect(mismatchLog).toMatchObject({
      event: "listingPriceNameMismatch",
      id: "encube-ethicals-mainboard",
      candidateCompanyName: "Unrelated Plastics Limited",
      listingPrice: 410
    });
  });
});

describe("3. Prospectus for recently listed IPOs (within 14 days IST) & unchanged stored overview", () => {
  it("a listed IPO within 14 days keeps its overview refreshed, while an unchanged document keeps the stored overview untouched", async () => {
    const dec10Noon = istDateTimeUtcMs(2026, 12, 10, 12, 0);
    const rhpUrl = "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-rhp.pdf";
    const prospectusUrl =
      "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-prospectus.pdf";

    // Listed 5 days ago (within 14 days IST), has RHP URL, no overview yet -> MUST be refreshed
    const recentlyListedMissingOverview = makeItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals Limited",
      normalizedKey: "encube ethicals",
      boardType: "MAINBOARD",
      smeExchange: undefined,
      status: "CLOSED",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      allotmentDate: "04 Dec 2026",
      listingDate: "05 Dec 2026",
      rhpUrl
    });

    // Listed 3 days ago, already has stored overview for the SAME document -> MUST NOT change or call Gemini
    const recentlyListedSameDoc = makeItem({
      id: "already-summarised-mainboard",
      companyName: "Already Summarised Limited",
      normalizedKey: "already summarised",
      boardType: "MAINBOARD",
      smeExchange: undefined,
      status: "CLOSED",
      openDate: "02 Dec 2026",
      closeDate: "04 Dec 2026",
      allotmentDate: "05 Dec 2026",
      listingDate: "07 Dec 2026",
      rhpUrl,
      businessOverview: {
        text: "Existing stored overview must remain untouched when source document is unchanged.",
        pageRef: 95,
        source: "RHP",
        documentUrl: rhpUrl
      }
    });

    // Listed 4 days ago, stored overview came from RHP, now final Prospectus URL arrived -> MUST refresh
    const recentlyListedDocChanged = makeItem({
      id: "upgraded-prospectus-mainboard",
      companyName: "Upgraded Prospectus Limited",
      normalizedKey: "upgraded prospectus",
      boardType: "MAINBOARD",
      smeExchange: undefined,
      status: "CLOSED",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      allotmentDate: "04 Dec 2026",
      listingDate: "06 Dec 2026",
      rhpUrl,
      prospectusUrl,
      businessOverview: {
        text: "Earlier RHP summary.",
        pageRef: 90,
        source: "RHP",
        documentUrl: rhpUrl
      }
    });

    // Listed 20 days ago (outside 14 days IST) -> ineligible
    const oldListed = makeItem({
      id: "old-listed-mainboard",
      companyName: "Old Listed Limited",
      normalizedKey: "old listed",
      boardType: "MAINBOARD",
      smeExchange: undefined,
      status: "CLOSED",
      openDate: "12 Nov 2026",
      closeDate: "14 Nov 2026",
      allotmentDate: "17 Nov 2026",
      listingDate: "20 Nov 2026",
      rhpUrl
    });

    expect(isEligibleForProspectusSummary(recentlyListedMissingOverview, dec10Noon)).toBe(true);
    expect(isEligibleForProspectusSummary(oldListed, dec10Noon)).toBe(false);

    const samplePages: PdfPageChunk[] = [
      {
        pageNumber: 102,
        text: "OBJECTS OF THE ISSUE\nFunding capital expenditure for new manufacturing lines (Rs. 220 crore) and general corporate purposes."
      },
      {
        pageNumber: 135,
        text: "OUR BUSINESS\nThe company manufactures topical pharmaceutical formulations for regulated international healthcare markets."
      }
    ];

    let geminiCalls = 0;
    const result = await enrichBundleWithProspectusSummaries(
      [
        recentlyListedMissingOverview,
        recentlyListedSameDoc,
        recentlyListedDocChanged,
        oldListed
      ],
      {
        nowMs: dec10Noon,
        downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]) }),
        extractPdfPages: async () => samplePages,
        summarizeSections: async (input) => {
          geminiCalls += 1;
          return {
            businessOverview: `${input.companyName} manufactures topical pharmaceutical formulations for global healthcare partners.`,
            pageRef: 135,
            objects: [{ text: "Funding capital expenditure for new manufacturing lines", amountCr: 220 }]
          };
        },
        log: () => {}
      }
    );

    expect(geminiCalls).toBe(2);
    expect(result.summary.idsProcessed).toEqual([
      "encube-ethicals-mainboard",
      "upgraded-prospectus-mainboard"
    ]);

    const outEncube = result.items.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(outEncube.businessOverview).toMatchObject({
      source: "RHP",
      documentUrl: rhpUrl,
      pageRef: 135
    });

    const outUnchanged = result.items.find((i) => i.id === "already-summarised-mainboard")!;
    expect(outUnchanged.businessOverview).toEqual(recentlyListedSameDoc.businessOverview);

    const outUpgraded = result.items.find((i) => i.id === "upgraded-prospectus-mainboard")!;
    expect(outUpgraded.businessOverview).toMatchObject({
      source: "Prospectus",
      documentUrl: prospectusUrl,
      pageRef: 135
    });

    const outOld = result.items.find((i) => i.id === "old-listed-mainboard")!;
    expect(outOld.businessOverview).toBeUndefined();
  });
});

describe("4. Overview page sanity (pageRefOrderWarning without blocking write)", () => {
  it("an objects page number lower than the overview page number logs pageRefOrderWarning and still writes both", async () => {
    const dec10Noon = istDateTimeUtcMs(2026, 12, 10, 12, 0);
    const rhpUrl = "https://www.sebi.gov.in/filings/public-issues/dec-2026/gujarat-victory-rhp.pdf";

    const gujaratVictory = makeItem({
      id: "gujarat-victory-forgings-mainboard",
      companyName: "Gujarat Victory Forgings Limited",
      normalizedKey: "gujarat victory forgings",
      boardType: "MAINBOARD",
      smeExchange: undefined,
      openDate: "05 Dec 2026",
      closeDate: "09 Dec 2026",
      allotmentDate: "10 Dec 2026",
      listingDate: "12 Dec 2026",
      rhpUrl
    });

    const pagesWithInvertedOrder: PdfPageChunk[] = [
      {
        pageNumber: 117,
        text: "OBJECTS OF THE ISSUE\nWorking capital requirements and capital expenditure for forging press machinery of Rs. 45 crore."
      },
      {
        pageNumber: 118,
        text: "OUR BUSINESS\nGujarat Victory Forgings manufactures closed-die steel forgings and machined automotive components."
      }
    ];

    const logs: string[] = [];
    const result = await enrichBundleWithProspectusSummaries([gujaratVictory], {
      nowMs: dec10Noon,
      downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]) }),
      extractPdfPages: async () => pagesWithInvertedOrder,
      summarizeSections: async () => ({
        businessOverview:
          "Gujarat Victory Forgings manufactures closed-die steel forgings and machined automotive components.",
        pageRef: 118,
        objects: [{ text: "Working capital and forging press machinery capex", amountCr: 45 }]
      }),
      log: (line) => logs.push(line)
    });

    // Write MUST NOT be blocked
    const updated = result.items[0];
    expect(updated.businessOverview).toMatchObject({
      text: "Gujarat Victory Forgings manufactures closed-die steel forgings and machined automotive components.",
      pageRef: 118,
      source: "RHP",
      documentUrl: rhpUrl
    });
    expect(updated.objectsOfIssue).toEqual([
      {
        text: "Working capital and forging press machinery capex",
        amountCr: 45,
        pageRef: 117
      }
    ]);

    // Warning MUST be logged with id and both page numbers
    const warningLog = parseJsonLogs(logs).find(
      (e) =>
        e.event === "pageRefOrderWarning" && e.id === "gujarat-victory-forgings-mainboard"
    );
    expect(warningLog).toEqual({
      event: "pageRefOrderWarning",
      id: "gujarat-victory-forgings-mainboard",
      businessOverviewPageRef: 118,
      objectsOfIssuePageRef: 117
    });
  });
});
