import { describe, expect, it } from "vitest";
import { DAY_MS, istDateToUtcMs } from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  LAST_SEEN_MERGE_WINDOW_MS,
  mergeIpoCatalogWithStats,
  normalizeStoredSubscriptionFields,
  patchCatalogWithIncrementalUpdates
} from "../src/merge.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord,
  RawSubscriptionRecord
} from "../src/types.js";

const DEC_05_NOON_IST = istDateToUtcMs(2026, 12, 5)! + 12 * 60 * 60 * 1000;
const DEC_03_1700_IST = istDateToUtcMs(2026, 12, 3)! + 17 * 60 * 60 * 1000;
const DEC_03_1500_IST = istDateToUtcMs(2026, 12, 3)! + 15 * 60 * 60 * 1000;
const DEC_04_0900_IST = istDateToUtcMs(2026, 12, 4)! + 9 * 60 * 60 * 1000;

class InMemorySubStore implements SyncStore {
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

function makeClosedFoodlink(overrides: Partial<IpoBundleItem> = {}): IpoBundleItem {
  return {
    id: "foodlink-f-b-holdings-mainboard",
    companyName: "Foodlink F&B Holdings (India) Limited",
    normalizedKey: "foodlink f b holdings",
    boardType: "MAINBOARD",
    status: "CLOSED",
    openDate: "01 Dec 2026",
    closeDate: "03 Dec 2026",
    allotmentDate: "04 Dec 2026",
    listingDate: "08 Dec 2026",
    priceLow: 250,
    priceHigh: 263,
    lotSize: 57,
    issueSizeCr: 360.76,
    qibSubX: 4.2,
    bNiiSubX: 3.8,
    sNiiSubX: 2.9,
    niiSubX: 3.5,
    retailSubX: 2.4,
    employeeSubX: null,
    totalSubX: 3.1,
    subUpdatedAtMs: DEC_03_1700_IST,
    subTotalSource: "investorgain_subscription",
    subscriptionSource: "investorgain",
    subscriptionScope: "COMBINED_NSE_BSE",
    registrarName: "Link Intime (MUFG)",
    registrarUrl: "https://in.mpms.mufg.com/Initial_Offer/public-issues.html",
    sources: ["investorgain_catalog", "investorgain_subscription"],
    lastSeenAtMs: DEC_05_NOON_IST - 30 * 60 * 1000,
    ...overrides
  };
}

describe("Closed IPO subscription preservation, freezing, cross-source guard & source/null coupling", () => {
  it("stored totalSubX 3.1 with incoming null, undefined, 'unknown', or dropped row stays 3.1 (even when lastSeenAtMs > 24h)", () => {
    const foodlink = makeClosedFoodlink({
      // Simulate stale lastSeenAtMs (> 24h) as well as InvestorGain dropping Foodlink from subscription table
      lastSeenAtMs: DEC_05_NOON_IST - (LAST_SEEN_MERGE_WINDOW_MS + 2 * 60 * 60 * 1000)
    });
    const airpro = makeClosedFoodlink({
      id: "airpro-technology-sme",
      companyName: "Airpro Technology Ltd",
      normalizedKey: "airpro technology",
      boardType: "SME",
      smeExchange: "NSE_SME",
      qibSubX: 1.5,
      sNiiSubX: 2.1,
      bNiiSubX: 1.9,
      niiSubX: 2.0,
      retailSubX: 1.6,
      totalSubX: 1.8,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMPLETE"
    });

    const catalogRecs: RawIpoRecord[] = [
      {
        companyName: "Foodlink F&B Holdings (India) Limited",
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        openDate: "01 Dec 2026",
        closeDate: "03 Dec 2026",
        allotmentDate: "04 Dec 2026",
        listingDate: "08 Dec 2026",
        priceLow: 250,
        priceHigh: 263,
        lotSize: 57,
        issueSizeCr: 360.76
      },
      {
        companyName: "Airpro Technology Ltd",
        boardType: "SME",
        smeExchange: "NSE_SME",
        source: "investorgain_catalog",
        openDate: "01 Dec 2026",
        closeDate: "03 Dec 2026",
        allotmentDate: "04 Dec 2026",
        listingDate: "08 Dec 2026",
        priceLow: 95,
        priceHigh: 100,
        lotSize: 1200,
        issueSizeCr: 42
      }
    ];

    // Incoming subscription row with null / undefined / "unknown" values (and Airpro dropped completely)
    const incomingWithNulls: RawSubscriptionRecord[] = [
      {
        companyName: "Foodlink F&B Holdings (India) Limited",
        boardType: "MAINBOARD",
        source: "investorgain_subscription",
        totalSubX: null as unknown as number,
        qibSubX: undefined,
        sNiiSubX: "unknown" as unknown as number,
        bNiiSubX: null as unknown as number,
        niiSubX: undefined,
        retailSubX: "unknown" as unknown as number,
        subUpdatedAtMs: DEC_04_0900_IST,
        hasExplicitTimestamp: true
      }
    ];

    const merged = mergeIpoCatalogWithStats(
      [foodlink, airpro],
      catalogRecs,
      incomingWithNulls,
      DEC_05_NOON_IST,
      20,
      true
    );

    const outFoodlink = merged.ipos.find((i) => i.id === "foodlink-f-b-holdings-mainboard")!;
    expect(outFoodlink).toBeDefined();
    expect(outFoodlink.totalSubX).toBe(3.1);
    expect(outFoodlink.qibSubX).toBe(4.2);
    expect(outFoodlink.sNiiSubX).toBe(2.9);
    expect(outFoodlink.bNiiSubX).toBe(3.8);
    expect(outFoodlink.niiSubX).toBe(3.5);
    expect(outFoodlink.retailSubX).toBe(2.4);
    expect(outFoodlink.subUpdatedAtMs).toBe(DEC_03_1700_IST);
    expect(outFoodlink.subscriptionSource).toBe("investorgain");
    expect(outFoodlink.subscriptionScope).toBe("COMBINED_NSE_BSE");

    const outAirpro = merged.ipos.find((i) => i.id === "airpro-technology-sme")!;
    expect(outAirpro).toBeDefined();
    expect(outAirpro.totalSubX).toBe(1.8);
    expect(outAirpro.subscriptionSource).toBe("investorgain");
    expect(outAirpro.subscriptionScope).toBe("COMPLETE");
  });

  it("closed IPO frozen: an older-timestamp incoming value does not replace the stored value", () => {
    const foodlink = makeClosedFoodlink({
      totalSubX: 3.1,
      qibSubX: 4.2,
      retailSubX: 2.4,
      subUpdatedAtMs: DEC_03_1700_IST
    });

    const olderIncoming: RawSubscriptionRecord[] = [
      {
        companyName: "Foodlink F&B Holdings (India) Limited",
        boardType: "MAINBOARD",
        source: "investorgain_subscription",
        totalSubX: 3.9,
        qibSubX: 5.0,
        niiSubX: 4.0,
        retailSubX: 3.0,
        subUpdatedAtMs: DEC_03_1500_IST, // strictly older than DEC_03_1700_IST
        hasExplicitTimestamp: true
      }
    ];

    const res = patchCatalogWithIncrementalUpdates([foodlink], olderIncoming, DEC_05_NOON_IST);
    expect(res.ipos[0].totalSubX).toBe(3.1);
    expect(res.ipos[0].qibSubX).toBe(4.2);
    expect(res.ipos[0].retailSubX).toBe(2.4);
    expect(res.ipos[0].subUpdatedAtMs).toBe(DEC_03_1700_IST);
    expect(res.ipos[0].subscriptionSource).toBe("investorgain");
    expect(res.ipos[0].subscriptionScope).toBe("COMBINED_NSE_BSE");
  });

  it("closed IPO frozen: a newer timestamp from the same source replaces it with non-null values (while keeping stored values for null fields), whereas a different source cannot", () => {
    const foodlink = makeClosedFoodlink({
      totalSubX: 3.1,
      qibSubX: 4.2,
      sNiiSubX: 2.9,
      bNiiSubX: 3.8,
      niiSubX: 3.5,
      retailSubX: 2.4,
      subUpdatedAtMs: DEC_03_1700_IST,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE"
    });

    // Different source (nse_bid_details) with newer timestamp must NOT replace frozen closed IPO
    const differentSourceNewer: RawSubscriptionRecord[] = [
      {
        companyName: "Foodlink F&B Holdings (India) Limited",
        boardType: "MAINBOARD",
        source: "nse_bid_details",
        isAuthoritative: true,
        totalSubX: 3.9,
        qibSubX: 5.0,
        niiSubX: 4.0,
        retailSubX: 3.0,
        subUpdatedAtMs: DEC_04_0900_IST,
        hasExplicitTimestamp: true
      }
    ];
    const diffRes = patchCatalogWithIncrementalUpdates(
      [foodlink],
      differentSourceNewer,
      DEC_05_NOON_IST
    );
    expect(diffRes.ipos[0].totalSubX).toBe(3.1);
    expect(diffRes.ipos[0].subscriptionSource).toBe("investorgain");
    expect(diffRes.ipos[0].subUpdatedAtMs).toBe(DEC_03_1700_IST);

    // Same source (investorgain_subscription) with strictly newer timestamp & non-null values replaces it
    const sameSourceNewer: RawSubscriptionRecord[] = [
      {
        companyName: "Foodlink F&B Holdings (India) Limited",
        boardType: "MAINBOARD",
        source: "investorgain_subscription",
        totalSubX: 3.4,
        qibSubX: 4.8,
        // sNiiSubX omitted (undefined) -> must preserve stored 2.9!
        bNiiSubX: 4.1,
        niiSubX: 3.7,
        retailSubX: 2.6,
        subUpdatedAtMs: DEC_04_0900_IST,
        hasExplicitTimestamp: true
      }
    ];
    const sameRes = patchCatalogWithIncrementalUpdates(
      [foodlink],
      sameSourceNewer,
      DEC_05_NOON_IST
    );
    expect(sameRes.ipos[0].totalSubX).toBe(3.4);
    expect(sameRes.ipos[0].qibSubX).toBe(4.8);
    expect(sameRes.ipos[0].sNiiSubX).toBe(2.9); // preserved!
    expect(sameRes.ipos[0].bNiiSubX).toBe(4.1);
    expect(sameRes.ipos[0].niiSubX).toBe(3.7);
    expect(sameRes.ipos[0].retailSubX).toBe(2.6);
    expect(sameRes.ipos[0].subUpdatedAtMs).toBe(DEC_04_0900_IST);
    expect(sameRes.ipos[0].subscriptionSource).toBe("investorgain");
    expect(sameRes.ipos[0].subscriptionScope).toBe("COMBINED_NSE_BSE");
  });

  it("a lower total from another source does not replace a higher stored total and logs subscriptionKeptStored, plus logs ONE subscriptionFrozen event per run", async () => {
    const liveDayMs = istDateToUtcMs(2026, 12, 2)! + 14 * 60 * 60 * 1000;
    const tStored = liveDayMs - 30 * 60 * 1000;
    const tIncoming = liveDayMs - 5 * 60 * 1000;

    // Live IPO with higher stored total (5.2x from NSE) receiving a lower total (3.1x from InvestorGain)
    const liveHigherNse: IpoBundleItem = {
      id: "shree-siddhivinayak-mainboard",
      companyName: "Shree Siddhivinayak Limited",
      normalizedKey: "shree siddhivinayak",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      allotmentDate: "04 Dec 2026",
      listingDate: "08 Dec 2026",
      priceLow: 100,
      priceHigh: 110,
      lotSize: 100,
      issueSizeCr: 120,
      qibSubX: 6.0,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: 5.0,
      retailSubX: 4.5,
      employeeSubX: null,
      totalSubX: 5.2,
      subUpdatedAtMs: tStored,
      subTotalSource: "nse_bid_details",
      subscriptionSource: "nse",
      subscriptionScope: "NSE_ONLY",
      registrarName: "KFin Technologies",
      registrarUrl: "https://ipostatus.kfintech.com/",
      sources: ["nse_current", "nse_bid_details"],
      lastSeenAtMs: tStored
    };

    // Closed IPO (closeDate 30 Nov < 02 Dec IST) -> should appear in ONE subscriptionFrozen event
    const closedFrozenItem = makeClosedFoodlink({
      id: "closed-foodlink-mainboard",
      companyName: "Foodlink F&B Holdings (India) Limited",
      openDate: "26 Nov 2026",
      closeDate: "30 Nov 2026",
      allotmentDate: "01 Dec 2026",
      listingDate: "04 Dec 2026",
      totalSubX: 3.1,
      subUpdatedAtMs: istDateToUtcMs(2026, 11, 30)! + 18 * 60 * 60 * 1000,
      lastSeenAtMs: tStored
    });

    // Never-fetched item with bogus source label alongside nulls -> source label must be stripped (Rule 4)
    const bogusNullItem: IpoBundleItem = {
      ...makeClosedFoodlink({
        id: "unfetched-null-mainboard",
        companyName: "Unfetched Null Limited",
        normalizedKey: "unfetched null",
        status: "UPCOMING",
        openDate: "05 Dec 2026",
        closeDate: "08 Dec 2026",
        allotmentDate: "09 Dec 2026",
        listingDate: "12 Dec 2026",
        qibSubX: null,
        bNiiSubX: null,
        sNiiSubX: null,
        niiSubX: null,
        retailSubX: null,
        employeeSubX: null,
        totalSubX: null,
        subUpdatedAtMs: tStored,
        subscriptionSource: "investorgain",
        subscriptionScope: "COMBINED_NSE_BSE",
        subTotalSource: "investorgain_subscription",
        lastSeenAtMs: tStored
      })
    };

    const normalizedNull = normalizeStoredSubscriptionFields(bogusNullItem);
    expect(normalizedNull.totalSubX).toBeNull();
    expect(normalizedNull.subUpdatedAtMs).toBeNull();
    expect(normalizedNull.subscriptionSource).toBeUndefined();
    expect(normalizedNull.subscriptionScope).toBeUndefined();
    expect(normalizedNull.subTotalSource).toBeUndefined();

    const store = new InMemorySubStore();
    store.bundle = {
      version: 1,
      updatedAt: "BEFORE",
      lastSuccessAt: new Date(tStored).toISOString(),
      sourcesOk: ["nse_current", "investorgain_catalog"],
      sourcesFailed: [],
      ipos: [liveHigherNse, closedFrozenItem, bogusNullItem]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: liveDayMs,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Shree Siddhivinayak Limited",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              qibSubX: 3.5,
              niiSubX: 3.0,
              retailSubX: 2.8,
              totalSubX: 3.1, // LOWER than stored 5.2 from NSE!
              subUpdatedAtMs: tIncoming,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });

    const outShree = store.bundle!.ipos.find((i) => i.id === "shree-siddhivinayak-mainboard")!;
    expect(outShree.totalSubX).toBe(5.2);
    expect(outShree.qibSubX).toBe(6.0);
    expect(outShree.subUpdatedAtMs).toBe(tStored);
    expect(outShree.subscriptionSource).toBe("nse");
    expect(outShree.subscriptionScope).toBe("NSE_ONLY");

    const parsedLogs = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((obj): obj is Record<string, unknown> => obj !== null);

    const keptStoredLogs = parsedLogs.filter((e) => e.event === "subscriptionKeptStored");
    expect(keptStoredLogs).toHaveLength(1);
    expect(keptStoredLogs[0]).toMatchObject({
      event: "subscriptionKeptStored",
      id: "shree-siddhivinayak-mainboard",
      field: "totalSubX",
      stored: 5.2,
      incoming: 3.1
    });

    // ONE subscriptionFrozen event per run with count and ids of frozen closed IPOs
    const frozenLogs = parsedLogs.filter((e) => e.event === "subscriptionFrozen");
    expect(frozenLogs).toHaveLength(1);
    expect(frozenLogs[0]).toEqual({
      event: "subscriptionFrozen",
      count: 1,
      ids: ["closed-foodlink-mainboard"]
    });
  });
});
