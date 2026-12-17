import { describe, expect, it } from "vitest";
import {
  computeIpoStatus,
  getDaysSinceListingIst,
  isIpoListed,
  isListed
} from "../src/dates.js";
import { isListedLiteItemShape, mergeIpoCatalogWithStats } from "../src/merge.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import { IpoBundleItem, IpoLiveBundleDoc, IpoLiveMetaDoc } from "../src/types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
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

function makeExistingItem(overrides: Partial<IpoBundleItem> = {}): IpoBundleItem {
  return {
    id: "atomberg-technologies-mainboard",
    companyName: "Atomberg Technologies Limited",
    normalizedKey: "atomberg technologies",
    boardType: "MAINBOARD",
    status: "CLOSED",
    openDate: "01 Dec 2026",
    closeDate: "03 Dec 2026",
    allotmentDate: "04 Dec 2026",
    listingDate: "08 Dec 2026",
    priceLow: 250,
    priceHigh: 265,
    lastRealPriceLow: 250,
    lastRealPriceHigh: 265,
    lotSize: 56,
    issueSizeCr: 1200,
    registrarName: "KFin Technologies",
    registrarUrl: "https://ipostatus.kfintech.com/",
    qibSubX: 12.5,
    bNiiSubX: 9.2,
    sNiiSubX: 6.4,
    niiSubX: 8.1,
    retailSubX: 4.75,
    employeeSubX: null,
    totalSubX: 8.4,
    subUpdatedAtMs: istDateTimeUtcMs(2026, 12, 3, 18, 0),
    subscriptionSource: "investorgain",
    subscriptionScope: "COMBINED_NSE_BSE",
    subPostCloseEveningRefreshed: true,
    subNextMorningRefreshed: true,
    subFrozen: true,
    drhpUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/atomberg-drhp.pdf",
    rhpUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/atomberg-rhp.pdf",
    documentsSource: "sebi_edp",
    documentsUpdatedAtMs: istDateTimeUtcMs(2026, 12, 1, 10, 0),
    businessOverview: {
      text: "Atomberg manufactures energy-efficient BLDC ceiling fans and smart home appliances across India.",
      pageRef: 12,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/atomberg-rhp.pdf",
      summarizedAtMs: istDateTimeUtcMs(2026, 12, 1, 10, 0)
    },
    objectsOfIssue: [
      { text: "Funding working capital requirements", amountCr: 250, pageRef: 34 },
      { text: "Capital expenditure for new facility", amountCr: 400, pageRef: 35 }
    ],
    sources: ["investorgain_catalog", "nse_current"],
    lastSeenAtMs: istDateTimeUtcMs(2026, 12, 3, 18, 0),
    ...overrides
  };
}

class InMemorySyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle;
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta;
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
    this.bundle = { ...doc, updatedAt: "SERVER_TIMESTAMP" };
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.meta = { ...doc, updatedAt: "SERVER_TIMESTAMP" };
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

describe("Allotment-phase carryover and listingDate missing/TBA fallback rules", () => {
  it("a CLOSED item missing from the current fetch is still in the bundle with all its fields, logs allotmentCarriedOver, and moves to lite LISTED once listingDate arrives", async () => {
    const dec5Noon = istDateTimeUtcMs(2026, 12, 5, 12, 0);
    const closedItem = makeExistingItem({
      id: "atomberg-technologies-mainboard",
      companyName: "Atomberg Technologies Limited",
      normalizedKey: "atomberg technologies",
      status: "CLOSED",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      allotmentDate: "04 Dec 2026",
      listingDate: "08 Dec 2026",
      lastSeenAtMs: dec5Noon - 2 * DAY_MS // older than 24h TTL
    });

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(dec5Noon - DAY_MS).toISOString(),
      lastSuccessAt: new Date(dec5Noon - DAY_MS).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [closedItem]
    };

    const logsRun1: string[] = [];
    // Run 1 (05 Dec 2026, before 08 Dec listingDate): NO source returns Atomberg
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: dec5Noon,
      log: (line) => logsRun1.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Fresh Live Venture Limited",
              boardType: "MAINBOARD",
              openDate: "04 Dec 2026",
              closeDate: "06 Dec 2026",
              allotmentDate: "09 Dec 2026",
              listingDate: "11 Dec 2026",
              priceLow: 100,
              priceHigh: 108,
              lotSize: 120,
              issueSizeCr: 450,
              source: "investorgain_catalog"
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const savedAfterRun1 = store.bundle!.ipos.find(
      (i) => i.id === "atomberg-technologies-mainboard"
    );
    expect(savedAfterRun1).toBeDefined();
    expect(savedAfterRun1!.status).toBe("CLOSED");
    expect(isListedLiteItemShape(savedAfterRun1!)).toBe(false);
    // All stored fields carried over intact
    expect(savedAfterRun1).toMatchObject({
      id: "atomberg-technologies-mainboard",
      companyName: "Atomberg Technologies Limited",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      allotmentDate: "04 Dec 2026",
      listingDate: "08 Dec 2026",
      priceLow: 250,
      priceHigh: 265,
      lotSize: 56,
      issueSizeCr: 1200,
      registrarName: "KFin Technologies",
      registrarUrl: "https://ipostatus.kfintech.com/",
      qibSubX: 12.5,
      totalSubX: 8.4,
      drhpUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/atomberg-drhp.pdf",
      rhpUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/atomberg-rhp.pdf",
      objectsOfIssue: [
        { text: "Funding working capital requirements", amountCr: 250, pageRef: 34 },
        { text: "Capital expenditure for new facility", amountCr: 400, pageRef: 35 }
      ]
    });
    expect(savedAfterRun1!.businessOverview?.text).toContain("BLDC ceiling fans");

    const allotmentLog = parseJsonLogs(logsRun1).find(
      (e) => e.event === "allotmentCarriedOver"
    );
    expect(allotmentLog).toBeDefined();
    expect(allotmentLog!.count).toBe(1);
    expect(allotmentLog!.ids).toEqual(["atomberg-technologies-mainboard"]);

    // Run 2 (08 Dec 2026 10:30 IST, listingDate has now arrived, still missing from sources):
    // moves to lite LISTED record
    const dec8ListingArrived = istDateTimeUtcMs(2026, 12, 8, 10, 30);
    const logsRun2: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: dec8ListingArrived,
      log: (line) => logsRun2.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Fresh Live Venture Limited",
              boardType: "MAINBOARD",
              openDate: "07 Dec 2026",
              closeDate: "09 Dec 2026",
              allotmentDate: "10 Dec 2026",
              listingDate: "14 Dec 2026",
              priceLow: 100,
              priceHigh: 108,
              lotSize: 120,
              issueSizeCr: 450,
              source: "investorgain_catalog"
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const savedAfterRun2 = store.bundle!.ipos.find(
      (i) => i.id === "atomberg-technologies-mainboard"
    );
    expect(savedAfterRun2).toBeDefined();
    expect(savedAfterRun2!.status).toBe("LISTED");
    expect(savedAfterRun2!.listingDate).toBe("08 Dec 2026");
    expect(isListedLiteItemShape(savedAfterRun2!)).toBe(true);
    expect(savedAfterRun2!.priceHigh).toBe(265);
    expect(savedAfterRun2!.priceLow).toBeUndefined();
    expect(savedAfterRun2!.openDate).toBeUndefined();
    expect(savedAfterRun2!.closeDate).toBeUndefined();
    expect(savedAfterRun2!.totalSubX).toBeUndefined();
    expect(savedAfterRun2!.registrarName).toBeUndefined();
  });

  it("a CLOSED item with listingDate 'TBA' (or missing) stays CLOSED after 3+ working days and logs listingDateMissingKept", async () => {
    // Tue 01 Dec 2026 closeDate -> +3 working days = Fri 04 Dec 2026.
    // On Wed 09 Dec 2026 (6 working days after close), without a real listingDate it must still stay CLOSED.
    const dec9Noon = istDateTimeUtcMs(2026, 12, 9, 12, 0);

    const tbaItem = makeExistingItem({
      id: "tba-listing-motors-mainboard",
      companyName: "TBA Listing Motors Limited",
      normalizedKey: "tba listing motors",
      status: "CLOSED",
      openDate: "27 Nov 2026",
      closeDate: "01 Dec 2026",
      allotmentDate: "03 Dec 2026",
      listingDate: "TBA",
      lastSeenAtMs: dec9Noon - 60_000
    });
    const missingListingItem = makeExistingItem({
      id: "missing-listing-power-mainboard",
      companyName: "Missing Listing Power Limited",
      normalizedKey: "missing listing power",
      status: "CLOSED",
      openDate: "27 Nov 2026",
      closeDate: "01 Dec 2026",
      allotmentDate: "03 Dec 2026",
      listingDate: ""
    });

    expect(isIpoListed(tbaItem, dec9Noon)).toBe(false);
    expect(isListed(tbaItem, dec9Noon)).toBe(false);
    expect(getDaysSinceListingIst(tbaItem, dec9Noon)).toBeNull();
    expect(computeIpoStatus(tbaItem, dec9Noon, "CLOSED")).toBe("CLOSED");

    expect(isIpoListed(missingListingItem, dec9Noon)).toBe(false);
    expect(computeIpoStatus(missingListingItem, dec9Noon, "CLOSED")).toBe("CLOSED");

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(dec9Noon - DAY_MS).toISOString(),
      lastSuccessAt: new Date(dec9Noon - DAY_MS).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [tbaItem, missingListingItem]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: dec9Noon,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "TBA Listing Motors Limited",
              boardType: "MAINBOARD",
              openDate: "27 Nov 2026",
              closeDate: "01 Dec 2026",
              allotmentDate: "03 Dec 2026",
              listingDate: "TBA",
              priceLow: 250,
              priceHigh: 265,
              lotSize: 56,
              issueSizeCr: 1200,
              source: "investorgain_catalog"
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const savedTba = store.bundle!.ipos.find((i) => i.id === "tba-listing-motors-mainboard");
    const savedMissing = store.bundle!.ipos.find(
      (i) => i.id === "missing-listing-power-mainboard"
    );

    expect(savedTba).toBeDefined();
    expect(savedTba!.status).toBe("CLOSED");
    expect(savedTba!.listingDate).toBe("TBA");
    expect(isListedLiteItemShape(savedTba!)).toBe(false);

    expect(savedMissing).toBeDefined();
    expect(savedMissing!.status).toBe("CLOSED");
    expect(isListedLiteItemShape(savedMissing!)).toBe(false);

    const parsed = parseJsonLogs(logs);
    const missingKeptIds = parsed
      .filter((e) => e.event === "listingDateMissingKept")
      .map((e) => e.id);
    expect(missingKeptIds).toEqual(
      expect.arrayContaining(["tba-listing-motors-mainboard", "missing-listing-power-mainboard"])
    );
  });

  it("a listed item still follows the existing 14-day lite rule", () => {
    const listedDate = "01 Dec 2026";
    const listedItem = makeExistingItem({
      id: "alpha-listed-mainboard",
      companyName: "Alpha Listed Limited",
      normalizedKey: "alpha listed",
      status: "CLOSED",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      allotmentDate: "28 Nov 2026",
      listingDate: listedDate
    });

    // Day 14 after listingDate (15 Dec 2026 noon IST): kept as lite LISTED record
    const day14Noon = istDateTimeUtcMs(2026, 12, 15, 12, 0);
    const resDay14 = mergeIpoCatalogWithStats([listedItem], [], [], day14Noon);
    expect(resDay14.ipos).toHaveLength(1);
    expect(resDay14.ipos[0].id).toBe("alpha-listed-mainboard");
    expect(resDay14.ipos[0].status).toBe("LISTED");
    expect(isListedLiteItemShape(resDay14.ipos[0])).toBe(true);
    expect(resDay14.carriedByListingWindow).toEqual(["alpha-listed-mainboard"]);
    expect(resDay14.allotmentCarriedOver).toEqual([]);

    // Day 15 after listingDate (16 Dec 2026 noon IST): expired past 14-day window -> dropped
    const day15Noon = istDateTimeUtcMs(2026, 12, 16, 12, 0);
    const resDay15Carried = mergeIpoCatalogWithStats([resDay14.ipos[0]], [], [], day15Noon);
    expect(resDay15Carried.ipos).toHaveLength(0);
    expect(resDay15Carried.carriedByListingWindow).toEqual([]);

    const resDay15Incoming = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Alpha Listed Limited",
          boardType: "MAINBOARD",
          source: "ipowatch_listed",
          listingDate: listedDate,
          priceHigh: 265,
          listingPrice: 280
        }
      ],
      [],
      day15Noon
    );
    expect(resDay15Incoming.ipos).toHaveLength(0);
    expect(resDay15Incoming.stats.droppedByReason.tooOld).toBe(1);
  });
});
