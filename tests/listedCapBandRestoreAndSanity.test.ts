import { describe, expect, it } from "vitest";
import { DAY_MS, formatIstDate, isIpoListed, istDateToUtcMs } from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  DEFAULT_MAX_IPOS_ACTIVE,
  DEFAULT_MAX_IPOS_LISTED,
  mergeIpoCatalogWithStats,
  selectRelevantIpos
} from "../src/merge.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord
} from "../src/types.js";

const DEC_14_2026_NOON_IST = istDateToUtcMs(2026, 12, 14)! + 12 * 60 * 60 * 1000;

class InMemoryStore implements SyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle ? structuredClone(this.bundle) : null;
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
    this.bundle = { ...structuredClone(doc), updatedAt: "SERVER_TS" };
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta ? structuredClone(this.meta) : null;
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.meta = { ...structuredClone(doc), updatedAt: "SERVER_TS" };
  }
}

function makeItem(overrides: Partial<IpoBundleItem>): IpoBundleItem {
  return {
    id: "sample-ipo-mainboard",
    companyName: "Sample IPO Ltd",
    normalizedKey: "sample ipo",
    boardType: "MAINBOARD",
    status: "CLOSED",
    openDate: "01 Dec 2026",
    closeDate: "03 Dec 2026",
    allotmentDate: "04 Dec 2026",
    listingDate: "08 Dec 2026",
    priceLow: 95,
    priceHigh: 100,
    lastRealPriceLow: 95,
    lastRealPriceHigh: 100,
    lotSize: 150,
    issueSizeCr: 200,
    qibSubX: null,
    bNiiSubX: null,
    sNiiSubX: null,
    niiSubX: null,
    retailSubX: null,
    employeeSubX: null,
    totalSubX: null,
    subUpdatedAtMs: null,
    registrarName: "",
    registrarUrl: "",
    sources: ["investorgain_catalog"],
    lastSeenAtMs: DEC_14_2026_NOON_IST - 60 * 60 * 1000,
    ...overrides
  };
}

function parseJsonLogs(logs: string[]): Array<Record<string, unknown>> {
  return logs
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((obj): obj is Record<string, unknown> => obj !== null);
}

describe("1. Raised listed cap (MAX_IPOS_LISTED=16, MAX_IPOS_ACTIVE=30) and listedCapApplied", () => {
  it("14 listed IPOs within 14 days produce 14 listed items (and keeps MAX_IPOS_ACTIVE=30)", async () => {
    expect(DEFAULT_MAX_IPOS_LISTED).toBe(16);
    expect(DEFAULT_MAX_IPOS_ACTIVE).toBe(30);

    const names = [
      "Encube Ethicals",
      "Vishwas Agri Seeds",
      "Monomark Engineering",
      "Swara Fibrotech",
      "Matangi Rubber",
      "A J Packaging",
      "Airpro Technology",
      "Foodlink F&B Holdings",
      "Mahanadi Coalfields",
      "Crystal Crop Protection",
      "Gujarat Victory Forgings",
      "Shree Balajee",
      "Yogiraj Industries",
      "Mother Agri Food"
    ];

    const fourteenListed: IpoBundleItem[] = names.map((name, idx) => {
      const daysAgo = idx + 1; // 1..14 days ago (all within 14 days IST)
      const listMs = DEC_14_2026_NOON_IST - daysAgo * DAY_MS;
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      return makeItem({
        id: `${slug}-mainboard`,
        companyName: name,
        normalizedKey: name.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim(),
        openDate: formatIstDate(listMs - 6 * DAY_MS),
        closeDate: formatIstDate(listMs - 4 * DAY_MS),
        allotmentDate: formatIstDate(listMs - 2 * DAY_MS),
        listingDate: formatIstDate(listMs)
      });
    });

    const selection = selectRelevantIpos(fourteenListed, DEC_14_2026_NOON_IST);
    expect(selection.stats.maxIposListed).toBe(16);
    expect(selection.stats.maxIposActive).toBe(30);
    expect(selection.stats.listedCount).toBe(14);
    expect(selection.ipos).toHaveLength(14);
    expect(selection.listedCapDroppedIds).toEqual([]);
    expect(selection.stats.droppedByReason.overListedCap).toBe(0);

    // Also verify end-to-end in runSyncPipeline
    const store = new InMemoryStore();
    const logs: string[] = [];
    const incoming: RawIpoRecord[] = names.map((name, idx) => {
      const daysAgo = idx + 1;
      const listMs = DEC_14_2026_NOON_IST - daysAgo * DAY_MS;
      return {
        companyName: name,
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        statusHint: "CLOSED",
        openDate: formatIstDate(listMs - 6 * DAY_MS),
        closeDate: formatIstDate(listMs - 4 * DAY_MS),
        allotmentDate: formatIstDate(listMs - 2 * DAY_MS),
        listingDate: formatIstDate(listMs),
        priceLow: 90,
        priceHigh: 100,
        lotSize: 100
      };
    });

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: incoming,
          subscriptionRecords: []
        }
      ]
    });

    const listedItems = (store.bundle?.ipos ?? []).filter((item) =>
      isIpoListed(item, DEC_14_2026_NOON_IST)
    );
    expect(listedItems).toHaveLength(14);
    for (const expectedName of [
      "Encube Ethicals",
      "Vishwas Agri Seeds",
      "Monomark Engineering",
      "Swara Fibrotech",
      "Matangi Rubber",
      "A J Packaging",
      "Airpro Technology",
      "Foodlink F&B Holdings",
      "Mahanadi Coalfields",
      "Crystal Crop Protection"
    ]) {
      expect(listedItems.some((item) => item.companyName === expectedName)).toBe(true);
    }

    const capLog = parseJsonLogs(logs).find((e) => e.event === "listedCapApplied");
    expect(capLog).toEqual({
      event: "listedCapApplied",
      count: 0,
      ids: []
    });
  });

  it("logs listedCapApplied with count and dropped ids when more than 16 listed IPOs exist within 14 days", async () => {
    const store = new InMemoryStore();
    const logs: string[] = [];

    const incoming: RawIpoRecord[] = Array.from({ length: 18 }, (_, idx) => {
      const daysAgo = Math.min(14, Math.floor((idx * 13) / 17) + 1);
      const listMs = DEC_14_2026_NOON_IST - daysAgo * DAY_MS;
      const num = String(idx + 1).padStart(2, "0");
      return {
        companyName: `Listed Cap Corp ${num}`,
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        statusHint: "CLOSED",
        openDate: formatIstDate(listMs - 6 * DAY_MS),
        closeDate: formatIstDate(listMs - 4 * DAY_MS),
        allotmentDate: formatIstDate(listMs - 2 * DAY_MS),
        listingDate: formatIstDate(listMs),
        priceLow: 90,
        priceHigh: 100,
        lotSize: 100
      };
    });

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: incoming,
          subscriptionRecords: []
        }
      ]
    });

    expect(store.bundle?.ipos).toHaveLength(16);
    const capLog = parseJsonLogs(logs).find((e) => e.event === "listedCapApplied");
    expect(capLog).toEqual({
      event: "listedCapApplied",
      count: 2,
      ids: ["listed-cap-17-mainboard", "listed-cap-18-mainboard"]
    });
  });
});

describe("2. Band restore for Mother Agri Food (42-42 with stored 40-42 real band)", () => {
  it("restores a stored 42-42 band to 40-42 using lastRealPriceLow/High and logs bandRestoredFromHistory", async () => {
    const motherAgriStored = makeItem({
      id: "mother-agri-food-sme",
      companyName: "Mother Agri Food",
      normalizedKey: "mother agri food",
      boardType: "SME",
      status: "CLOSED",
      openDate: "09 Dec 2026",
      closeDate: "11 Dec 2026",
      allotmentDate: "12 Dec 2026",
      listingDate: "16 Dec 2026",
      priceLow: 42,
      priceHigh: 42,
      lastRealPriceLow: 40,
      lastRealPriceHigh: 42,
      lotSize: 3000,
      issueSizeCr: 25.2
    });

    // 1. Catalog merge when incoming record gives single price 42-42 (awaiting listing, non-listed)
    const carriedMerge = mergeIpoCatalogWithStats(
      [motherAgriStored],
      [
        {
          companyName: "Mother Agri Food",
          boardType: "SME",
          source: "investorgain_catalog",
          openDate: "09 Dec 2026",
          closeDate: "11 Dec 2026",
          allotmentDate: "12 Dec 2026",
          listingDate: "16 Dec 2026",
          priceLow: 42,
          priceHigh: 42,
          lotSize: 3000
        }
      ],
      [],
      DEC_14_2026_NOON_IST
    );
    expect(carriedMerge.ipos).toHaveLength(1);
    expect(carriedMerge.ipos[0].priceLow).toBe(40);
    expect(carriedMerge.ipos[0].priceHigh).toBe(42);
    expect(carriedMerge.ipos[0].lastRealPriceLow).toBe(40);
    expect(carriedMerge.ipos[0].lastRealPriceHigh).toBe(42);
    expect(carriedMerge.ipos[0].priceBandIncomplete).toBeUndefined();
    expect(carriedMerge.bandRestoredFromHistory).toEqual([
      {
        id: "mother-agri-food-sme",
        companyName: "Mother Agri Food",
        wrongBand: "42-42",
        restoredBand: "40-42"
      }
    ]);

    // 2. End-to-end runSyncPipeline with incoming single-price 42-42 from catalog source
    const store = new InMemoryStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 60 * 60 * 1000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [motherAgriStored]
    };

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Mother Agri Food",
              boardType: "SME",
              source: "investorgain_catalog",
              openDate: "09 Dec 2026",
              closeDate: "11 Dec 2026",
              allotmentDate: "12 Dec 2026",
              listingDate: "16 Dec 2026",
              priceLow: 42,
              priceHigh: 42,
              lotSize: 3000
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const saved = store.bundle!.ipos.find((i) => i.id === "mother-agri-food-sme")!;
    expect(saved.priceLow).toBe(40);
    expect(saved.priceHigh).toBe(42);
    expect(saved.lastRealPriceLow).toBe(40);
    expect(saved.lastRealPriceHigh).toBe(42);
    expect(saved.priceBandIncomplete).toBeUndefined();

    const restoredLogs = parseJsonLogs(logs).filter(
      (e) => e.event === "bandRestoredFromHistory"
    );
    expect(restoredLogs).toHaveLength(1);
    expect(restoredLogs[0]).toMatchObject({
      event: "bandRestoredFromHistory",
      id: "mother-agri-food-sme",
      wrongBand: "42-42",
      restoredBand: "40-42"
    });
  });
});

describe("3. Listing price sanity for ipowatch_listed", () => {
  it("logs listingPriceSuspect with ids and does not write listingPrice when 3+ listed IPOs get listingPrice === priceHigh from ipowatch_listed", async () => {
    const gujaratStored = makeItem({
      id: "gujarat-victory-forgings-sme",
      companyName: "Gujarat Victory Forgings",
      normalizedKey: "gujarat victory forgings",
      boardType: "SME",
      listingDate: "12 Dec 2026",
      priceLow: 145,
      priceHigh: 152,
      lastRealPriceLow: 145,
      lastRealPriceHigh: 152,
      listingPrice: undefined
    });
    const shreeBalajeeStored = makeItem({
      id: "shree-balajee-sme",
      companyName: "Shree Balajee",
      normalizedKey: "shree balajee",
      boardType: "SME",
      listingDate: "12 Dec 2026",
      priceLow: 108,
      priceHigh: 114,
      lastRealPriceLow: 108,
      lastRealPriceHigh: 114,
      listingPrice: undefined
    });
    const yogirajStored = makeItem({
      id: "yogiraj-industries-sme",
      companyName: "Yogiraj Industries",
      normalizedKey: "yogiraj industries",
      boardType: "SME",
      listingDate: "12 Dec 2026",
      priceLow: 76,
      priceHigh: 81,
      lastRealPriceLow: 76,
      lastRealPriceHigh: 81,
      listingPrice: undefined
    });
    // Control IPO whose ipowatch_listed listingPrice is genuinely different from priceHigh
    const encubeStored = makeItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals",
      normalizedKey: "encube ethicals",
      boardType: "MAINBOARD",
      listingDate: "12 Dec 2026",
      priceLow: 625,
      priceHigh: 657,
      lastRealPriceLow: 625,
      lastRealPriceHigh: 657,
      listingPrice: undefined
    });

    const store = new InMemoryStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 60 * 60 * 1000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [gujaratStored, shreeBalajeeStored, yogirajStored, encubeStored]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "ipowatch_listed",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Gujarat Victory Forgings",
              boardType: "SME",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_listed",
              listingDate: "12 Dec 2026",
              priceHigh: 152,
              listingPrice: 152
            },
            {
              companyName: "Shree Balajee",
              boardType: "SME",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_listed",
              listingDate: "12 Dec 2026",
              priceHigh: 114,
              listingPrice: 114
            },
            {
              companyName: "Yogiraj Industries",
              boardType: "SME",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_listed",
              listingDate: "12 Dec 2026",
              priceHigh: 81,
              listingPrice: 81
            },
            {
              companyName: "Encube Ethicals",
              boardType: "MAINBOARD",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_listed",
              listingDate: "12 Dec 2026",
              priceHigh: 657,
              listingPrice: 945
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const savedGujarat = store.bundle!.ipos.find((i) => i.id === "gujarat-victory-forgings-sme")!;
    const savedBalajee = store.bundle!.ipos.find((i) => i.id === "shree-balajee-sme")!;
    const savedYogiraj = store.bundle!.ipos.find((i) => i.id === "yogiraj-industries-sme")!;
    const savedEncube = store.bundle!.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;

    expect(savedGujarat.listingPrice).toBeUndefined();
    expect(savedBalajee.listingPrice).toBeUndefined();
    expect(savedYogiraj.listingPrice).toBeUndefined();
    expect(savedEncube.listingPrice).toBe(945);

    const suspectLogs = parseJsonLogs(logs).filter(
      (e) => e.event === "listingPriceSuspect"
    );
    expect(suspectLogs).toHaveLength(1);
    expect(suspectLogs[0]).toEqual({
      event: "listingPriceSuspect",
      count: 3,
      ids: [
        "gujarat-victory-forgings-sme",
        "shree-balajee-sme",
        "yogiraj-industries-sme"
      ]
    });
  });

  it("allows up to 2 listed IPOs with listingPrice === priceHigh from ipowatch_listed without flagging", () => {
    const gujaratStored = makeItem({
      id: "gujarat-victory-forgings-sme",
      companyName: "Gujarat Victory Forgings",
      normalizedKey: "gujarat victory forgings",
      boardType: "SME",
      listingDate: "12 Dec 2026",
      priceLow: 145,
      priceHigh: 152,
      lastRealPriceLow: 145,
      lastRealPriceHigh: 152,
      listingPrice: undefined
    });
    const shreeBalajeeStored = makeItem({
      id: "shree-balajee-sme",
      companyName: "Shree Balajee",
      normalizedKey: "shree balajee",
      boardType: "SME",
      listingDate: "12 Dec 2026",
      priceLow: 108,
      priceHigh: 114,
      lastRealPriceLow: 108,
      lastRealPriceHigh: 114,
      listingPrice: undefined
    });

    const res = mergeIpoCatalogWithStats(
      [gujaratStored, shreeBalajeeStored],
      [
        {
          companyName: "Gujarat Victory Forgings",
          boardType: "SME",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_listed",
          listingDate: "12 Dec 2026",
          priceHigh: 152,
          listingPrice: 152
        },
        {
          companyName: "Shree Balajee",
          boardType: "SME",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_listed",
          listingDate: "12 Dec 2026",
          priceHigh: 114,
          listingPrice: 114
        }
      ],
      [],
      DEC_14_2026_NOON_IST
    );

    expect(res.listingPriceSuspectIds).toEqual([]);
    expect(res.ipos.find((i) => i.id === "gujarat-victory-forgings-sme")?.listingPrice).toBe(152);
    expect(res.ipos.find((i) => i.id === "shree-balajee-sme")?.listingPrice).toBe(114);
  });
});
