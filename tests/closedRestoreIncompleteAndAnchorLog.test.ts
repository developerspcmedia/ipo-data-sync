import { describe, expect, it } from "vitest";
import type { SyncStore } from "../src/firestore.js";
import { istDateToUtcMs } from "../src/dates.js";
import { mergeIpoCatalogWithStats } from "../src/merge.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import { validateRawIpoRecord } from "../src/validation.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  IpoOverrideRecord,
  RawIpoRecord
} from "../src/types.js";

const NOW_MS = istDateToUtcMs(2026, 12, 16)! + 12 * 3600 * 1000;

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
    this.meta = {
      ...(this.meta ?? {}),
      ...structuredClone(doc),
      updatedAt: "SERVER_TS"
    } as IpoLiveMetaDoc;
  }
}

function makeBundleItem(overrides: Partial<IpoBundleItem>): IpoBundleItem {
  return {
    id: "sample-ipo-mainboard",
    companyName: "Sample IPO Limited",
    normalizedKey: "sample",
    boardType: "MAINBOARD",
    status: "CLOSED",
    openDate: "10 Dec 2026",
    closeDate: "14 Dec 2026",
    allotmentDate: "15 Dec 2026",
    listingDate: "18 Dec 2026",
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
    registrarName: "",
    registrarUrl: "",
    sources: ["investorgain_catalog"],
    ...overrides
  };
}

function parseJsonLogs(lines: string[]): Array<Record<string, unknown>> {
  return lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((obj): obj is Record<string, unknown> => obj !== null);
}

describe("Closed price band restoration, incomplete item retention, and anchorFetched logging", () => {
  it("restores stored real price bands on CLOSED items at 127-127 and logs bandRestoredFromHistory, while admin overrides always win", async () => {
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(NOW_MS - 3600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        // 1. Refreshed from source at 127-127 (Atomberg real example: 120-127)
        makeBundleItem({
          id: "atomberg-technologies-mainboard",
          companyName: "Atomberg Technologies Limited",
          normalizedKey: "atomberg technologies",
          status: "CLOSED",
          priceLow: 127,
          priceHigh: 127,
          lastRealPriceLow: 120,
          lastRealPriceHigh: 127,
          lotSize: 118,
          issueSizeCr: 950
        }),
        // 2. Carried over from previous bundle (missing in current fetch) with 178-178 and stored 169-178
        makeBundleItem({
          id: "govindah-industries-mainboard",
          companyName: "Govindah Industries Limited",
          normalizedKey: "govindah industries",
          status: "CLOSED",
          priceLow: 178,
          priceHigh: 178,
          lastRealPriceLow: 169,
          lastRealPriceHigh: 178,
          lotSize: 84,
          issueSizeCr: 420
        }),
        // 3. Carried over CLOSED item with admin override (OYO 12-13 stored, but admin sets 14-15 -> override wins)
        makeBundleItem({
          id: "oyo-rooms-mainboard",
          companyName: "OYO Rooms Limited",
          normalizedKey: "oyo rooms",
          status: "CLOSED",
          priceLow: 13,
          priceHigh: 13,
          lastRealPriceLow: 12,
          lastRealPriceHigh: 13,
          lotSize: 1000,
          issueSizeCr: 1200
        }),
        // 4. Refreshed CLOSED item with single price 100-100 and stored 95-100 (Paptech real example)
        makeBundleItem({
          id: "paptech-india-sme",
          companyName: "Paptech India Limited",
          normalizedKey: "paptech india",
          boardType: "SME",
          status: "CLOSED",
          priceLow: 100,
          priceHigh: 100,
          lastRealPriceLow: 95,
          lastRealPriceHigh: 100,
          lotSize: 1200,
          issueSizeCr: 45
        })
      ]
    };
    store.overrides = [
      {
        id: "oyo-rooms-mainboard",
        targetIpoId: "oyo-rooms-mainboard",
        published: true,
        priceLow: 14,
        priceHigh: 15
      }
    ];

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Atomberg Technologies Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "10 Dec 2026",
              closeDate: "14 Dec 2026",
              allotmentDate: "15 Dec 2026",
              listingDate: "18 Dec 2026",
              priceLow: 127,
              priceHigh: 127,
              lotSize: 118,
              issueSizeCr: 950
            },
            {
              companyName: "Paptech India Limited",
              boardType: "SME",
              source: "investorgain_catalog",
              openDate: "10 Dec 2026",
              closeDate: "14 Dec 2026",
              allotmentDate: "15 Dec 2026",
              listingDate: "18 Dec 2026",
              priceLow: 100,
              priceHigh: 100,
              lotSize: 1200,
              issueSizeCr: 45
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const ipos = store.bundle?.ipos ?? [];

    const atomberg = ipos.find((i) => i.id === "atomberg-technologies-mainboard")!;
    expect(atomberg.status).toBe("CLOSED");
    expect(atomberg.priceLow).toBe(120);
    expect(atomberg.priceHigh).toBe(127);

    const govindah = ipos.find((i) => i.id === "govindah-industries-mainboard")!;
    expect(govindah.status).toBe("CLOSED");
    expect(govindah.priceLow).toBe(169);
    expect(govindah.priceHigh).toBe(178);

    const paptech = ipos.find((i) => i.id === "paptech-india-sme")!;
    expect(paptech.status).toBe("CLOSED");
    expect(paptech.priceLow).toBe(95);
    expect(paptech.priceHigh).toBe(100);

    // Admin override wins over stored history
    const oyo = ipos.find((i) => i.id === "oyo-rooms-mainboard")!;
    expect(oyo.priceLow).toBe(14);
    expect(oyo.priceHigh).toBe(15);

    const restoredLogs = parseJsonLogs(logs).filter(
      (e) => e.event === "bandRestoredFromHistory"
    );
    const restoredIds = restoredLogs.map((e) => e.id);
    expect(restoredIds).toContain("atomberg-technologies-mainboard");
    expect(restoredIds).toContain("govindah-industries-mainboard");
    expect(restoredIds).toContain("paptech-india-sme");
  });

  it("keeps CLOSED and LIVE items with lotSize 0, missing issueSizeCr, and missing priceBand when name and at least one valid date exist, and logs incompleteItemKept", async () => {
    const rawInputs: RawIpoRecord[] = [
      {
        // CLOSED with closeDate, lot 0, issueSizeCr 0, priceLow/High 0
        companyName: "Zero Lot Closed Limited",
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        openDate: "10 Dec 2026",
        closeDate: "14 Dec 2026",
        allotmentDate: "15 Dec 2026",
        listingDate: "18 Dec 2026",
        priceLow: 0,
        priceHigh: 0,
        lotSize: 0,
        issueSizeCr: 0
      },
      {
        // LIVE with only openDate & closeDate, missing lot/issue/band
        companyName: "Zero Lot Live Limited",
        boardType: "MAINBOARD",
        source: "ipowatch_upcoming",
        openDate: "15 Dec 2026",
        closeDate: "17 Dec 2026",
        priceLow: 0,
        priceHigh: 0,
        lotSize: 0,
        issueSizeCr: 0
      },
      {
        // CLOSED inferred via allotmentDate (missing closeDate) and lotSize 0
        companyName: "Allotment Only Closed Limited",
        boardType: "SME",
        source: "ipowatch_upcoming",
        allotmentDate: "15 Dec 2026",
        listingDate: "18 Dec 2026",
        priceLow: 0,
        priceHigh: 0,
        lotSize: 0,
        issueSizeCr: 0
      }
    ];

    for (const raw of rawInputs) {
      expect(validateRawIpoRecord(raw, NOW_MS).valid).toBe(true);
    }

    const store = new InMemorySyncStore();
    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: rawInputs,
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const ipos = store.bundle?.ipos ?? [];
    expect(ipos.map((i) => i.companyName)).toEqual(
      expect.arrayContaining([
        "Zero Lot Closed Limited",
        "Zero Lot Live Limited",
        "Allotment Only Closed Limited"
      ])
    );

    const incompleteLogs = parseJsonLogs(logs).filter((e) => e.event === "incompleteItemKept");
    expect(incompleteLogs).toHaveLength(3);
    for (const item of ipos) {
      expect(incompleteLogs.some((e) => e.id === item.id)).toBe(true);
    }
  });

  it("counts and logs anchorFetched accurately for all active items whose anchorInvestors list was written in this run", async () => {
    const store = new InMemorySyncStore();
    const existingCarlsberg = makeBundleItem({
      id: "carlsberg-india-mainboard",
      companyName: "Carlsberg India Limited",
      normalizedKey: "carlsberg india",
      status: "LIVE",
      openDate: "15 Dec 2026",
      closeDate: "17 Dec 2026",
      listingDate: "22 Dec 2026",
      anchorInvestors: []
    });
    const existingAlreadyHasAnchors = makeBundleItem({
      id: "already-has-anchors-mainboard",
      companyName: "Already Has Anchors Limited",
      normalizedKey: "already has anchors",
      status: "CLOSED",
      openDate: "10 Dec 2026",
      closeDate: "14 Dec 2026",
      listingDate: "18 Dec 2026",
      anchorInvestors: [
        {
          name: "Existing Mutual Fund",
          sharesAllotted: 500000,
          amountCr: 15,
          pctAllocated: 25,
          pctOfIssue: 5
        }
      ]
    });

    const carlsbergAnchor = {
      name: "HDFC Mutual Fund",
      sharesAllotted: 1000000,
      amountCr: 50,
      pctAllocated: 30,
      pctOfIssue: 10
    };
    const svatantraAnchor = {
      name: "SBI Mutual Fund",
      sharesAllotted: 800000,
      amountCr: 40,
      pctAllocated: 25,
      pctOfIssue: 8
    };
    const sillvertonAnchor = {
      name: "ICICI Prudential MF",
      sharesAllotted: 600000,
      amountCr: 30,
      pctAllocated: 20,
      pctOfIssue: 6
    };

    // Sanity check mergeIpoCatalogWithStats populates anchorFetchedIds on merge too
    const directMerge = mergeIpoCatalogWithStats(
      [existingCarlsberg, existingAlreadyHasAnchors],
      [
        {
          companyName: "Carlsberg India Limited",
          boardType: "MAINBOARD",
          source: "investorgain_catalog",
          openDate: "15 Dec 2026",
          closeDate: "17 Dec 2026",
          listingDate: "22 Dec 2026",
          priceLow: 100,
          priceHigh: 110,
          lotSize: 100
        }
      ],
      [
        {
          companyName: "Carlsberg India Limited",
          boardType: "MAINBOARD",
          source: "investorgain_subscription",
          subUpdatedAtMs: NOW_MS,
          anchorInvestors: [carlsbergAnchor]
        }
      ],
      NOW_MS
    );
    expect(directMerge.anchorFetchedIds).toContain("carlsberg-india-mainboard");

    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(NOW_MS - 3600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [existingCarlsberg, existingAlreadyHasAnchors]
    };

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Carlsberg India Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "15 Dec 2026",
              closeDate: "17 Dec 2026",
              listingDate: "22 Dec 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
            },
            {
              companyName: "Svatantra Microfin Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "15 Dec 2026",
              closeDate: "17 Dec 2026",
              listingDate: "22 Dec 2026",
              priceLow: 200,
              priceHigh: 210,
              lotSize: 70
            },
            {
              companyName: "Sillverton Industries Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "12 Dec 2026",
              closeDate: "15 Dec 2026",
              allotmentDate: "16 Dec 2026",
              listingDate: "19 Dec 2026",
              priceLow: 150,
              priceHigh: 160,
              lotSize: 90
            },
            {
              companyName: "Already Has Anchors Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "10 Dec 2026",
              closeDate: "14 Dec 2026",
              listingDate: "18 Dec 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
            }
          ],
          subscriptionRecords: [
            {
              companyName: "Carlsberg India Limited",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              subUpdatedAtMs: NOW_MS,
              anchorInvestors: [carlsbergAnchor]
            },
            {
              companyName: "Svatantra Microfin Limited",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              subUpdatedAtMs: NOW_MS,
              anchorInvestors: [svatantraAnchor]
            },
            {
              companyName: "Sillverton Industries Limited",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              subUpdatedAtMs: NOW_MS,
              anchorInvestors: [sillvertonAnchor]
            }
          ]
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const anchorEvents = parseJsonLogs(logs).filter((e) => e.event === "anchorFetched");
    expect(anchorEvents).toHaveLength(1);
    expect(anchorEvents[0].count).toBe(3);
    expect(anchorEvents[0].ids).toEqual([
      "carlsberg-india-mainboard",
      "svatantra-microfin-mainboard",
      "sillverton-industries-mainboard"
    ]);
  });
});
