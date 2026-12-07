import { describe, expect, it } from "vitest";
import type { SyncStore } from "../src/firestore.js";
import {
  cleanAndDedupeBaseList,
  isJunkStoredItem,
  isListedOnlySource,
  LAST_SEEN_MERGE_WINDOW_MS,
  mergeIpoCatalogWithStats,
  reconcileIssueSizeChanges
} from "../src/merge.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  IpoOverrideRecord,
  RawIpoRecord,
  SourceFetchResult
} from "../src/types.js";

function istDateTimeUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): number {
  return Date.UTC(year, month - 1, day, hour, minute, 0) - 330 * 60_000;
}

const DEC_06_2026_NOON_IST = istDateTimeUtcMs(2026, 12, 6, 12, 0);

function makeStoredItem(overrides: Partial<IpoBundleItem> = {}): IpoBundleItem {
  return {
    id: "acme-tech-mainboard",
    companyName: "Acme Tech Limited",
    normalizedKey: "acme tech",
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "04 Dec 2026",
    closeDate: "08 Dec 2026",
    allotmentDate: "09 Dec 2026",
    listingDate: "11 Dec 2026",
    priceLow: 163,
    priceHigh: 172,
    lastRealPriceLow: 163,
    lastRealPriceHigh: 172,
    lotSize: 78,
    issueSizeCr: 540.5,
    qibSubX: null,
    bNiiSubX: null,
    sNiiSubX: null,
    niiSubX: null,
    retailSubX: null,
    employeeSubX: null,
    totalSubX: null,
    subUpdatedAtMs: null,
    registrarName: "KFin Technologies",
    registrarUrl: "https://ipostatus.kfintech.com/",
    sources: ["investorgain_catalog", "ipowatch_upcoming"],
    lastSeenAtMs: DEC_06_2026_NOON_IST - 60 * 60_000,
    ...overrides
  };
}

class InMemorySyncStore implements SyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;
  overrides: IpoOverrideRecord[] = [];
  bundleWrites = 0;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle ? structuredClone(this.bundle) : null;
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta ? structuredClone(this.meta) : null;
  }

  async readOverrides(): Promise<IpoOverrideRecord[]> {
    return structuredClone(this.overrides);
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
    this.bundleWrites += 1;
    this.bundle = { ...structuredClone(doc), updatedAt: "SERVER_TS" };
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.meta = { ...structuredClone(doc), updatedAt: "SERVER_TS" };
  }
}

describe("Stored good value protection against zero and blank overwrites", () => {
  it("keeps stored lotSize 78 when incoming lotSize is 0 and logs keptStoredValue", () => {
    const existing = makeStoredItem({
      id: "matangi-rubber-mainboard",
      companyName: "Matangi Rubber Limited",
      normalizedKey: "matangi rubber",
      lotSize: 78
    });

    const incoming: RawIpoRecord[] = [
      {
        companyName: "Matangi Rubber Limited",
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        openDate: "04 Dec 2026",
        closeDate: "08 Dec 2026",
        lotSize: 0
      }
    ];

    const res = mergeIpoCatalogWithStats([existing], incoming, [], DEC_06_2026_NOON_IST);
    expect(res.ipos).toHaveLength(1);
    expect(res.ipos[0].lotSize).toBe(78);
    expect(res.keptStoredValue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "matangi-rubber-mainboard",
          field: "lotSize",
          stored: 78,
          incoming: 0
        })
      ])
    );
  });

  it("keeps stored lotSize 78 when incoming lotSize is 0 even if lastSeenAtMs is older than 24 hours", () => {
    const staleExisting = makeStoredItem({
      id: "matangi-rubber-mainboard",
      companyName: "Matangi Rubber Limited",
      normalizedKey: "matangi rubber",
      lotSize: 78,
      lastSeenAtMs: DEC_06_2026_NOON_IST - (LAST_SEEN_MERGE_WINDOW_MS + 3 * 60 * 60_000)
    });

    const incoming: RawIpoRecord[] = [
      {
        companyName: "Matangi Rubber Limited",
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        openDate: "04 Dec 2026",
        closeDate: "08 Dec 2026",
        lotSize: 0
      }
    ];

    const res = mergeIpoCatalogWithStats([staleExisting], incoming, [], DEC_06_2026_NOON_IST);
    expect(res.ipos).toHaveLength(1);
    expect(res.ipos[0].lotSize).toBe(78);
    expect(res.keptStoredValue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "matangi-rubber-mainboard",
          field: "lotSize",
          stored: 78,
          incoming: 0
        })
      ])
    );
  });

  it("keeps stored openDate when incoming openDate is blank and logs keptStoredValue", () => {
    const existing = makeStoredItem({
      id: "swara-fibrotech-mainboard",
      companyName: "Swara Fibrotech Limited",
      normalizedKey: "swara fibrotech",
      openDate: "04 Dec 2026",
      closeDate: "08 Dec 2026"
    });

    const incoming: RawIpoRecord[] = [
      {
        companyName: "Swara Fibrotech Limited",
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        openDate: "",
        closeDate: "08 Dec 2026"
      }
    ];

    const res = mergeIpoCatalogWithStats([existing], incoming, [], DEC_06_2026_NOON_IST);
    expect(res.ipos).toHaveLength(1);
    expect(res.ipos[0].openDate).toBe("04 Dec 2026");
    expect(res.keptStoredValue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "swara-fibrotech-mainboard",
          field: "openDate",
          stored: "04 Dec 2026",
          incoming: ""
        })
      ])
    );
  });

  it("protects all 9 fields (lotSize, issueSizeCr, dates, priceLow, priceHigh, listingPrice) from 0 or blank", () => {
    const existing = makeStoredItem({
      id: "foodlink-fb-mainboard",
      companyName: "Foodlink F&B Holdings",
      normalizedKey: "foodlink f b holdings",
      status: "CLOSED",
      openDate: "27 Nov 2026",
      closeDate: "01 Dec 2026",
      allotmentDate: "02 Dec 2026",
      listingDate: "03 Dec 2026",
      priceLow: 181,
      priceHigh: 191,
      lastRealPriceLow: 181,
      lastRealPriceHigh: 191,
      listingPrice: 192,
      lotSize: 78,
      issueSizeCr: 360.76
    });

    const incoming: RawIpoRecord[] = [
      {
        companyName: "Foodlink F&B Holdings",
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        openDate: "",
        closeDate: "",
        allotmentDate: "",
        listingDate: "",
        priceLow: 0,
        priceHigh: 0,
        listingPrice: 0,
        lotSize: 0,
        issueSizeCr: 0
      }
    ];

    const res = mergeIpoCatalogWithStats([existing], incoming, [], DEC_06_2026_NOON_IST);
    expect(res.ipos).toHaveLength(1);
    const out = res.ipos[0];
    expect(out.openDate).toBe("27 Nov 2026");
    expect(out.closeDate).toBe("01 Dec 2026");
    expect(out.allotmentDate).toBe("02 Dec 2026");
    expect(out.listingDate).toBe("03 Dec 2026");
    expect(out.priceLow).toBe(181);
    expect(out.priceHigh).toBe(191);
    expect(out.listingPrice).toBe(192);
    expect(out.lotSize).toBe(78);
    expect(out.issueSizeCr).toBe(360.76);

    const loggedFields = res.keptStoredValue.map((n) => n.field).sort();
    expect(loggedFields).toEqual([
      "allotmentDate",
      "closeDate",
      "issueSizeCr",
      "listingDate",
      "listingPrice",
      "lotSize",
      "openDate",
      "priceHigh",
      "priceLow"
    ]);
  });
});

describe("Listed-only source (ipowatch_listed) isolation", () => {
  it("recognizes ipowatch_listed as a listed-only source", () => {
    expect(isListedOnlySource("ipowatch_listed")).toBe(true);
    expect(isListedOnlySource("ipowatch_upcoming")).toBe(false);
    expect(isListedOnlySource("investorgain_catalog")).toBe(false);
  });

  it("fills only listingDate, listingPrice, and issue price while leaving issueSizeCr, lotSize, and open/close/allotment dates unchanged", () => {
    const existing = makeStoredItem({
      id: "foodlink-f-b-holdings-mainboard",
      companyName: "Foodlink F&B Holdings",
      normalizedKey: "foodlink f b holdings",
      status: "CLOSED",
      openDate: "27 Nov 2026",
      closeDate: "01 Dec 2026",
      allotmentDate: "02 Dec 2026",
      listingDate: "", // not yet populated before listing
      priceLow: 181,
      priceHigh: 191,
      lastRealPriceLow: 181,
      lastRealPriceHigh: 191,
      lotSize: 78,
      issueSizeCr: 360.76,
      // Even when >24h old and previously undated for listing, ipowatch_listed must NOT clear stored fields
      lastSeenAtMs: DEC_06_2026_NOON_IST - (LAST_SEEN_MERGE_WINDOW_MS + 6 * 60 * 60_000)
    });

    const incoming: RawIpoRecord[] = [
      {
        companyName: "Foodlink F&B Holdings",
        boardType: "MAINBOARD",
        boardTypeConfidence: "weak_hint",
        source: "ipowatch_listed",
        listingDate: "03 Dec 2026",
        priceHigh: 191,
        listingPrice: 192,
        // Even if noisy/zero/blank values were attached on ipowatch_listed, they must be ignored
        lotSize: 0,
        issueSizeCr: 0,
        openDate: "",
        closeDate: "",
        allotmentDate: ""
      }
    ];

    const res = mergeIpoCatalogWithStats([existing], incoming, [], DEC_06_2026_NOON_IST);
    expect(res.ipos).toHaveLength(1);
    const out = res.ipos[0];
    expect(out.listingDate).toBe("03 Dec 2026");
    expect(out.listingPrice).toBe(192);
    expect(out.priceLow).toBe(181);
    expect(out.priceHigh).toBe(191);
    expect(out.lotSize).toBe(78);
    expect(out.issueSizeCr).toBe(360.76);
    expect(out.openDate).toBe("27 Nov 2026");
    expect(out.closeDate).toBe("01 Dec 2026");
    expect(out.allotmentDate).toBe("02 Dec 2026");
    expect(res.keptStoredValue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "foodlink-f-b-holdings-mainboard",
          field: "lotSize",
          stored: 78,
          incoming: 0,
          source: "ipowatch_listed"
        }),
        expect.objectContaining({
          id: "foodlink-f-b-holdings-mainboard",
          field: "issueSizeCr",
          stored: 360.76,
          incoming: 0,
          source: "ipowatch_listed"
        }),
        expect.objectContaining({
          id: "foodlink-f-b-holdings-mainboard",
          field: "openDate",
          stored: "27 Nov 2026",
          incoming: "",
          source: "ipowatch_listed"
        }),
        expect.objectContaining({
          id: "foodlink-f-b-holdings-mainboard",
          field: "closeDate",
          stored: "01 Dec 2026",
          incoming: "",
          source: "ipowatch_listed"
        }),
        expect.objectContaining({
          id: "foodlink-f-b-holdings-mainboard",
          field: "allotmentDate",
          stored: "02 Dec 2026",
          incoming: "",
          source: "ipowatch_listed"
        })
      ])
    );
  });
});

describe("Junk-only purge rule and listed IPO protection", () => {
  it("does not purge a listed IPO (listingDate 03 Dec, no open or close date)", () => {
    const listedWithoutOpenClose = makeStoredItem({
      id: "foodlink-f-b-holdings-mainboard",
      companyName: "Foodlink F&B Holdings",
      normalizedKey: "foodlink f b holdings",
      status: "CLOSED",
      openDate: "",
      closeDate: "",
      allotmentDate: "",
      listingDate: "03 Dec 2026",
      listingPrice: 192
    });

    expect(isJunkStoredItem(listedWithoutOpenClose, DEC_06_2026_NOON_IST)).toBe(false);
    const cleaned = cleanAndDedupeBaseList([listedWithoutOpenClose], DEC_06_2026_NOON_IST);
    expect(cleaned.junkPurged).toBe(0);
    expect(cleaned.purgedIds).toEqual([]);
    expect(cleaned.cleaned.map((i) => i.id)).toEqual(["foodlink-f-b-holdings-mainboard"]);
  });

  it("purges a junk name containing '[email' and logs purgedJunkRecords with its id", async () => {
    const junkItem = makeStoredItem({
      id: "crystal-crop-junk-mainboard",
      companyName: "Crystal Crop Protection IPO[email protected] (2.21%)",
      normalizedKey: "crystal crop protection",
      listingDate: "12 Dec 2026"
    });
    const listedItem = makeStoredItem({
      id: "foodlink-f-b-holdings-mainboard",
      companyName: "Foodlink F&B Holdings",
      normalizedKey: "foodlink f b holdings",
      status: "CLOSED",
      openDate: "",
      closeDate: "",
      allotmentDate: "",
      listingDate: "03 Dec 2026",
      listingPrice: 192
    });

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(DEC_06_2026_NOON_IST - 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [junkItem, listedItem]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_06_2026_NOON_IST,
      log: (line) => logs.push(line),
      publicDataPath: null,
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "ipowatch_listed",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Foodlink F&B Holdings",
              boardType: "MAINBOARD",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_listed",
              listingDate: "03 Dec 2026",
              priceHigh: 191,
              listingPrice: 192
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "purgedJunkRecords",
          count: 1,
          ids: ["crystal-crop-junk-mainboard"]
        })
      ])
    );
    expect(store.bundle?.ipos.map((i) => i.id)).toEqual(["foodlink-f-b-holdings-mainboard"]);
  });

  it("keeps stored issueSizeCr if no source in the run produced the changed value", () => {
    const prev = makeStoredItem({
      id: "swara-fibrotech-mainboard",
      companyName: "Swara Fibrotech Limited",
      normalizedKey: "swara fibrotech",
      issueSizeCr: 799.88
    });
    const unexplainedNext = {
      ...prev,
      issueSizeCr: 631.69
    };

    const reconciled = reconcileIssueSizeChanges({
      previousItems: [prev],
      nextItems: [unexplainedNext],
      recordedChanges: [],
      ipoRecords: [],
      subRecords: [],
      nowMs: DEC_06_2026_NOON_IST
    });

    expect(reconciled.items[0].issueSizeCr).toBe(799.88);
    expect(reconciled.issueSizeChanged).toHaveLength(0);
    expect(reconciled.keptStoredValue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "swara-fibrotech-mainboard",
          field: "issueSizeCr",
          stored: 799.88,
          incoming: 631.69
        })
      ])
    );
  });
});

describe("issueSizeCr change logging and source disagreement conflicts", () => {
  it("logs issueSizeChanged with id, old value, new value, and winning source when Swara changes from 799.88 to 631.69", async () => {
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(DEC_06_2026_NOON_IST - 2 * 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeStoredItem({
          id: "swara-fibrotech-mainboard",
          companyName: "Swara Fibrotech Limited",
          normalizedKey: "swara fibrotech",
          priceLow: 105,
          priceHigh: 111,
          lastRealPriceLow: 105,
          lastRealPriceHigh: 111,
          issueSizeCr: 799.88
        })
      ]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_06_2026_NOON_IST,
      log: (line) => logs.push(line),
      publicDataPath: null,
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Swara Fibrotech Limited",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "04 Dec 2026",
              closeDate: "08 Dec 2026",
              priceLow: 105,
              priceHigh: 111,
              lotSize: 78,
              issueSizeCr: 631.69
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "issueSizeChanged",
          id: "swara-fibrotech-mainboard",
          oldValue: 799.88,
          newValue: 631.69,
          source: "nse_current"
        })
      ])
    );
    expect(store.bundle?.ipos[0].issueSizeCr).toBe(631.69);
  });

  it("keeps the higher issueSizeCr and logs merge_conflict when sources disagree", async () => {
    const store = new InMemorySyncStore();
    const logs: string[] = [];

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_06_2026_NOON_IST,
      log: (line) => logs.push(line),
      publicDataPath: null,
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Swara Fibrotech Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "04 Dec 2026",
              closeDate: "08 Dec 2026",
              priceLow: 105,
              priceHigh: 111,
              lotSize: 78,
              issueSizeCr: 799.88
            }
          ],
          subscriptionRecords: []
        },
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Swara Fibrotech Limited",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "04 Dec 2026",
              closeDate: "08 Dec 2026",
              priceLow: 105,
              priceHigh: 111,
              lotSize: 78,
              issueSizeCr: 631.69
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(store.bundle?.ipos[0].issueSizeCr).toBe(799.88);
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "merge_conflict",
          id: "swara-fibrotech-mainboard",
          field: "issueSizeCr",
          chosen: "799.88",
          chosenSource: "investorgain_catalog"
        })
      ])
    );
  });
});

describe("Clearing priceBandIncomplete on admin override and restored real band", () => {
  it("clears priceBandIncomplete for Cloud Interiors with admin override 64-66 and omits it from priceBandIncomplete logs", async () => {
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(DEC_06_2026_NOON_IST - 2 * 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeStoredItem({
          id: "cloud-interiors-sme",
          companyName: "Cloud Interiors",
          normalizedKey: "cloud interiors",
          boardType: "SME",
          openDate: "04 Dec 2026",
          closeDate: "08 Dec 2026",
          priceLow: 66,
          priceHigh: 66,
          lastRealPriceLow: 0,
          lastRealPriceHigh: 0,
          priceBandIncomplete: true,
          lotSize: 2000,
          issueSizeCr: 45.2
        })
      ]
    };
    store.overrides = [
      {
        id: "cloud-interiors",
        companyName: "Cloud Interiors",
        published: true,
        pricing: { priceLow: 64, priceHigh: 66 }
      }
    ];

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_06_2026_NOON_IST,
      log: (line) => logs.push(line),
      publicDataPath: null,
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Cloud Interiors",
              boardType: "SME",
              source: "investorgain_catalog",
              openDate: "04 Dec 2026",
              closeDate: "08 Dec 2026",
              priceHigh: 66,
              lotSize: 2000,
              issueSizeCr: 45.2
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const saved = store.bundle?.ipos.find((i) => i.id === "cloud-interiors-sme");
    expect(saved).toBeDefined();
    expect(saved?.priceLow).toBe(64);
    expect(saved?.priceHigh).toBe(66);
    expect(saved?.lastRealPriceLow).toBe(64);
    expect(saved?.lastRealPriceHigh).toBe(66);
    expect(saved?.priceBandIncomplete).toBeUndefined();

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const incompleteEvents = parsedLogs.filter((e) => e.event === "priceBandIncomplete");
    expect(incompleteEvents).toHaveLength(0);
    expect(parsedLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "overridePriceApplied",
          id: "cloud-interiors-sme",
          priceLow: 64,
          priceHigh: 66
        })
      ])
    );
  });

  it("clears stale priceBandIncomplete on Cloud Interiors during idle cleanup when band 64-66 is already present", async () => {
    const store = new InMemorySyncStore();
    const lateNightIst = istDateTimeUtcMs(2026, 12, 6, 23, 0);
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(lateNightIst - 30 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeStoredItem({
          id: "cloud-interiors-sme",
          companyName: "Cloud Interiors",
          normalizedKey: "cloud interiors",
          boardType: "SME",
          openDate: "04 Dec 2026",
          closeDate: "08 Dec 2026",
          priceLow: 64,
          priceHigh: 66,
          lastRealPriceLow: 64,
          lastRealPriceHigh: 66,
          priceBandIncomplete: true,
          lotSize: 2000,
          issueSizeCr: 45.2,
          lastSeenAtMs: lateNightIst - 30 * 60_000
        }),
        ...Array.from({ length: 7 }, (_, idx) =>
          makeStoredItem({
            id: `filler-ipo-${idx + 1}-mainboard`,
            companyName: `Filler Corp ${idx + 1} Limited`,
            normalizedKey: `filler corp ${idx + 1}`,
            lastSeenAtMs: lateNightIst - 30 * 60_000
          })
        )
      ]
    };
    store.meta = {
      updatedAt: "OLD",
      lastRunMode: "all",
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      lastCatalogSyncAtMs: lateNightIst - 30 * 60_000
    };

    const res = await runSyncPipeline({
      store,
      runMode: "all",
      nowMs: lateNightIst,
      log: () => {},
      publicDataPath: null,
      fetchSources: async () => []
    });

    expect(res.wroteBundle).toBe(true);
    const saved = store.bundle?.ipos.find((i) => i.id === "cloud-interiors-sme");
    expect(saved?.priceLow).toBe(64);
    expect(saved?.priceHigh).toBe(66);
    expect(saved?.priceBandIncomplete).toBeUndefined();
  });

  it("emits keptStoredValue logs in runSyncPipeline when incoming catalog sends 0/blank", async () => {
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(DEC_06_2026_NOON_IST - 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeStoredItem({
          id: "acme-tech-mainboard",
          lotSize: 78,
          openDate: "04 Dec 2026",
          closeDate: "08 Dec 2026"
        })
      ]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_06_2026_NOON_IST,
      log: (line) => logs.push(line),
      publicDataPath: null,
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Acme Tech Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "",
              closeDate: "08 Dec 2026",
              lotSize: 0
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "keptStoredValue",
          id: "acme-tech-mainboard",
          field: "lotSize",
          stored: 78,
          incoming: 0
        }),
        expect.objectContaining({
          event: "keptStoredValue",
          id: "acme-tech-mainboard",
          field: "openDate",
          stored: "04 Dec 2026",
          incoming: ""
        })
      ])
    );
  });
});
