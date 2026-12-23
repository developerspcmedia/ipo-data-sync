import { describe, expect, it } from "vitest";
import { DAY_MS, formatIstDate, isIpoListed, istDateToUtcMs } from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  DEFAULT_MAX_IPOS_ACTIVE,
  DEFAULT_MAX_IPOS_LISTED,
  finalizePriceBandItemForWrite,
  finalizePriceBandsForWrite,
  LAST_SEEN_MERGE_WINDOW_MS,
  mergeIpoCatalogWithStats,
  selectRelevantIpos
} from "../src/merge.js";
import { parsePriceBand } from "../src/parsers/helpers.js";
import { parseInvestorGainCatalogHtml } from "../src/parsers/htmlTables.js";
import { parseInvestorGainJson } from "../src/parsers/investorgain.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  BandRestoredNotice,
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord
} from "../src/types.js";

const DEC_03_2026_0900_IST = istDateToUtcMs(2026, 12, 3)! + 9 * 60 * 60 * 1000;
const DEC_02_2026_0930_IST = istDateToUtcMs(2026, 12, 2)! + (9 * 60 + 30) * 60 * 1000;
const DEC_02_2026_1005_IST = istDateToUtcMs(2026, 12, 2)! + (10 * 60 + 5) * 60 * 1000;

class InMemoryStore implements SyncStore {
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

function makeStoredItem(overrides: Partial<IpoBundleItem> & { id: string; companyName: string }): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "01 Dec 2026",
    closeDate: "03 Dec 2026",
    allotmentDate: "04 Dec 2026",
    listingDate: "08 Dec 2026",
    priceLow: 163,
    priceHigh: 172,
    lotSize: 87,
    issueSizeCr: 360,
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
    sources: ["ipowatch_upcoming"],
    lastSeenAtMs: DEC_03_2026_0900_IST - 60 * 60 * 1000,
    ...overrides
  };
}

describe("Price band regression protection", () => {
  it("single-price sources fill priceHigh only and never set priceLow", () => {
    expect(parsePriceBand("172")).toEqual({ priceHigh: 172 });
    expect(parsePriceBand("₹180")).toEqual({ priceHigh: 180 });
    expect(parsePriceBand(180)).toEqual({ priceHigh: 180 });
    expect(parsePriceBand("₹180 - ₹180")).toEqual({ priceHigh: 180 });
    expect(parsePriceBand("₹163.00 − ₹172.00")).toEqual({ priceLow: 163, priceHigh: 172 });

    const igHtml = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><a href="/gmp/matangi-ipo/901/">Matangi Rubber</a></td>
            <td data-label="Price">₹172</td>
            <td data-label="IPO Size">360 Cr</td>
            <td data-label="Lot">87</td>
            <td data-label="Open">1-Dec</td>
            <td data-label="Close">3-Dec</td>
            <td data-label="BoA Dt">4-Dec</td>
            <td data-label="Listing">8-Dec</td>
          </tr>
        </tbody>
      </table>
    `;
    const htmlParsed = parseInvestorGainCatalogHtml(igHtml, "investorgain_catalog", DEC_03_2026_0900_IST);
    expect(htmlParsed.ipoRecords).toHaveLength(1);
    expect(htmlParsed.ipoRecords[0].priceLow).toBeUndefined();
    expect(htmlParsed.ipoRecords[0].priceHigh).toBe(172);

    const jsonParsed = parseInvestorGainJson(
      JSON.stringify([
        {
          Name: "Matangi Rubber",
          Price: "172",
          Lot: "87",
          Open: "01 Dec 2026",
          Close: "03 Dec 2026"
        }
      ]),
      "investorgain_catalog",
      DEC_03_2026_0900_IST
    );
    expect(jsonParsed).toHaveLength(1);
    expect(jsonParsed[0].priceLow).toBeUndefined();
    expect(jsonParsed[0].priceHigh).toBe(172);
  });

  it("stored 163-172 + incoming single 172 stays 163-172 (even when stale > 24h after removal from IPOWatch)", () => {
    const storedMatangi = makeStoredItem({
      id: "matangi-rubber-mainboard",
      companyName: "Matangi Rubber",
      normalizedKey: "matangi rubber",
      priceLow: 163,
      priceHigh: 172,
      // Simulate > 24h old lastSeenAtMs after IPO is dropped from ipowatch_upcoming
      lastSeenAtMs: DEC_03_2026_0900_IST - (LAST_SEEN_MERGE_WINDOW_MS + 3 * 60 * 60 * 1000)
    });

    const incomingSingle: RawIpoRecord = {
      companyName: "Matangi Rubber",
      boardType: "MAINBOARD",
      boardTypeConfidence: "badge",
      source: "investorgain_catalog",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      listingDate: "08 Dec 2026",
      priceHigh: 172,
      lotSize: 87
    };

    const merged = mergeIpoCatalogWithStats(
      [storedMatangi],
      [incomingSingle],
      [],
      DEC_03_2026_0900_IST
    );
    const finalized = finalizePriceBandsForWrite(merged.ipos);

    expect(finalized).toHaveLength(1);
    expect(finalized[0].priceLow).toBe(163);
    expect(finalized[0].priceHigh).toBe(172);
    expect(finalized[0].priceBandIncomplete).toBeUndefined();
    expect(merged.priceBandIncomplete).toHaveLength(0);
  });

  it("stored 175-180 is not replaced by 180-180 (equal-value band)", () => {
    const storedAj = makeStoredItem({
      id: "a-j-packaging-sme",
      companyName: "A J Packaging",
      normalizedKey: "a j packaging",
      boardType: "SME",
      priceLow: 175,
      priceHigh: 180,
      lotSize: 800
    });

    const incomingEqualBand: RawIpoRecord = {
      companyName: "A J Packaging",
      boardType: "SME",
      boardTypeConfidence: "badge",
      source: "investorgain_catalog",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      listingDate: "08 Dec 2026",
      priceLow: 180,
      priceHigh: 180,
      lotSize: 800
    };

    const merged = mergeIpoCatalogWithStats(
      [storedAj],
      [incomingEqualBand],
      [],
      DEC_03_2026_0900_IST
    );
    const finalized = finalizePriceBandsForWrite(merged.ipos);

    expect(finalized).toHaveLength(1);
    expect(finalized[0].priceLow).toBe(175);
    expect(finalized[0].priceHigh).toBe(180);
    expect(finalized[0].priceBandIncomplete).toBeUndefined();
  });

  it("a new real band replaces a stored single price, and only single-price-ever IPOs get priceLow = priceHigh with priceBandIncomplete: true", () => {
    // 1. First run with single price only -> priceLow = priceHigh and priceBandIncomplete: true on final write
    const firstRun = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Monomark Engineering",
          boardType: "MAINBOARD",
          source: "investorgain_catalog",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          listingDate: "08 Dec 2026",
          priceHigh: 65,
          lotSize: 225
        }
      ],
      [],
      DEC_03_2026_0900_IST
    );
    const writtenFirst = finalizePriceBandsForWrite(firstRun.ipos);
    expect(writtenFirst[0].priceLow).toBe(65);
    expect(writtenFirst[0].priceHigh).toBe(65);
    expect(writtenFirst[0].priceBandIncomplete).toBe(true);

    // 2. Next run receives a real band (60-65) alongside InvestorGain single 65 -> replaces 65-65
    const secondRun = mergeIpoCatalogWithStats(
      writtenFirst,
      [
        {
          companyName: "Monomark Engineering",
          boardType: "MAINBOARD",
          source: "investorgain_catalog",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          listingDate: "08 Dec 2026",
          priceHigh: 65,
          lotSize: 225
        },
        {
          companyName: "Monomark Engineering",
          boardType: "MAINBOARD",
          source: "ipowatch_upcoming",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceLow: 60,
          priceHigh: 65,
          lotSize: 225
        }
      ],
      [],
      DEC_03_2026_0900_IST + 60 * 60 * 1000
    );
    const writtenSecond = finalizePriceBandsForWrite(secondRun.ipos);
    expect(writtenSecond[0].priceLow).toBe(60);
    expect(writtenSecond[0].priceHigh).toBe(65);
    expect(writtenSecond[0].lastRealPriceLow).toBe(60);
    expect(writtenSecond[0].lastRealPriceHigh).toBe(65);
    expect(writtenSecond[0].priceBandIncomplete).toBeUndefined();
  });

  it("a stored item with priceLow 172 and lastRealPriceLow 163 is restored to 163-172 in finalizePriceBandItemForWrite, merge, and runSyncPipeline with bandRestoredFromHistory logged", async () => {
    // 1. Direct finalizePriceBandItemForWrite restoration (clears priceBandIncomplete and notifies)
    const brokenWithHistory = makeStoredItem({
      id: "matangi-rubber-mainboard",
      companyName: "Matangi Rubber",
      normalizedKey: "matangi rubber",
      priceLow: 172,
      priceHigh: 172,
      lastRealPriceLow: 163,
      lastRealPriceHigh: 172,
      priceBandIncomplete: true
    });

    const directRestoredNotices: BandRestoredNotice[] = [];
    const directFixed = finalizePriceBandItemForWrite(brokenWithHistory, (n) =>
      directRestoredNotices.push(n)
    );
    expect(directFixed.priceLow).toBe(163);
    expect(directFixed.priceHigh).toBe(172);
    expect(directFixed.lastRealPriceLow).toBe(163);
    expect(directFixed.lastRealPriceHigh).toBe(172);
    expect(directFixed.priceBandIncomplete).toBeUndefined();
    expect(directRestoredNotices).toEqual([
      {
        id: "matangi-rubber-mainboard",
        companyName: "Matangi Rubber",
        wrongBand: "172-172",
        restoredBand: "163-172"
      }
    ]);

    // 2. Also works in merge + runSyncPipeline when InvestorGain only reports single price 172
    const store = new InMemoryStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_03_2026_0900_IST - 60 * 60 * 1000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [brokenWithHistory]
    };

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_03_2026_0900_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Matangi Rubber",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "01 Dec 2026",
              closeDate: "03 Dec 2026",
              allotmentDate: "04 Dec 2026",
              listingDate: "08 Dec 2026",
              priceHigh: 172,
              lotSize: 87
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    expect(store.bundle?.ipos[0].priceLow).toBe(163);
    expect(store.bundle?.ipos[0].priceHigh).toBe(172);
    expect(store.bundle?.ipos[0].lastRealPriceLow).toBe(163);
    expect(store.bundle?.ipos[0].lastRealPriceHigh).toBe(172);
    expect(store.bundle?.ipos[0].priceBandIncomplete).toBeUndefined();

    const restoredLogs = logs
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((e): e is Record<string, unknown> => e !== null && e.event === "bandRestoredFromHistory");

    expect(restoredLogs).toHaveLength(1);
    expect(restoredLogs[0]).toMatchObject({
      event: "bandRestoredFromHistory",
      id: "matangi-rubber-mainboard",
      wrongBand: "172-172",
      restoredBand: "163-172"
    });
  });

  it("a new real band from any source updates lastRealPriceLow and lastRealPriceHigh", () => {
    const storedWithOldReal = makeStoredItem({
      id: "swara-fibrotech-sme",
      companyName: "Swara Fibrotech",
      normalizedKey: "swara fibrotech",
      boardType: "SME",
      priceLow: 100,
      priceHigh: 106,
      lastRealPriceLow: 100,
      lastRealPriceHigh: 106,
      lotSize: 1200
    });

    const merged = mergeIpoCatalogWithStats(
      [storedWithOldReal],
      [
        {
          companyName: "Swara Fibrotech",
          boardType: "SME",
          source: "ipowatch_dates",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          listingDate: "08 Dec 2026",
          priceLow: 105,
          priceHigh: 111,
          lotSize: 1200
        }
      ],
      [],
      DEC_03_2026_0900_IST
    );

    expect(merged.bandRestoredFromHistory).toHaveLength(0);
    const finalized = finalizePriceBandsForWrite(merged.ipos);
    expect(finalized[0].priceLow).toBe(105);
    expect(finalized[0].priceHigh).toBe(111);
    expect(finalized[0].lastRealPriceLow).toBe(105);
    expect(finalized[0].lastRealPriceHigh).toBe(111);
    expect(finalized[0].priceBandIncomplete).toBeUndefined();
  });

  it("migration: single price with no history stays single with lastRealPriceLow=0 and gets priceBandIncomplete true (never invents a band)", () => {
    const legacySingleStored = makeStoredItem({
      id: "cloud-interiors-sme",
      companyName: "Cloud Interiors",
      normalizedKey: "cloud interiors",
      boardType: "SME",
      priceLow: 66,
      priceHigh: 66,
      // No lastRealPriceLow / lastRealPriceHigh fields (pre-migration stored item)
      lotSize: 2000
    });

    // Finalizing pre-migration single-price item keeps it single and sets lastReal to 0
    const migratedSingle = finalizePriceBandItemForWrite(legacySingleStored);
    expect(migratedSingle.priceLow).toBe(66);
    expect(migratedSingle.priceHigh).toBe(66);
    expect(migratedSingle.lastRealPriceLow).toBe(0);
    expect(migratedSingle.lastRealPriceHigh).toBe(0);
    expect(migratedSingle.priceBandIncomplete).toBe(true);

    // Merging with incoming single price 66 and no history stays single + priceBandIncomplete: true
    const merged = mergeIpoCatalogWithStats(
      [legacySingleStored],
      [
        {
          companyName: "Cloud Interiors",
          boardType: "SME",
          source: "investorgain_catalog",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          listingDate: "08 Dec 2026",
          priceHigh: 66,
          lotSize: 2000
        }
      ],
      [],
      DEC_03_2026_0900_IST
    );
    expect(merged.bandRestoredFromHistory).toHaveLength(0);
    const written = finalizePriceBandsForWrite(merged.ipos);
    expect(written[0].priceLow).toBe(66);
    expect(written[0].priceHigh).toBe(66);
    expect(written[0].lastRealPriceLow).toBe(0);
    expect(written[0].lastRealPriceHigh).toBe(0);
    expect(written[0].priceBandIncomplete).toBe(true);
  });
});

describe("Listed group classification by listingDate (IST) and listedByDate logging", () => {
  it("a CLOSED IPO with listingDate yesterday is listed, not active, and does not count toward active cap", () => {
    const shree = makeStoredItem({
      id: "shree-siddhivinayak-greentech-industries-sme",
      companyName: "Shree Siddhivinayak Greentech Industries",
      normalizedKey: "shree siddhivinayak greentech industries",
      boardType: "SME",
      status: "CLOSED",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      allotmentDate: "28 Nov 2026",
      listingDate: "02 Dec 2026", // yesterday relative to 03 Dec 2026
      priceLow: 85,
      priceHigh: 90,
      lotSize: 1200
    });

    // 1. Standalone check on 03 Dec 2026 (09:00 IST): listingDate is yesterday -> listed, not active
    expect(isIpoListed(shree, DEC_03_2026_0900_IST)).toBe(true);
    const solo = selectRelevantIpos([shree], DEC_03_2026_0900_IST);
    expect(solo.ipos).toHaveLength(1);
    expect(solo.stats.listedCount).toBe(1);
    expect(solo.stats.activeCount).toBe(0);

    // 2. Even with 20 active IPOs (at MAX_IPOS_ACTIVE), Shree stays in the listed group (up to MAX_IPOS_LISTED=8)
    const twentyActive: IpoBundleItem[] = Array.from({ length: DEFAULT_MAX_IPOS_ACTIVE }, (_, idx) =>
      makeStoredItem({
        id: `active-ipo-${idx + 1}-mainboard`,
        companyName: `Active IPO ${idx + 1} Ltd`,
        normalizedKey: `active ipo ${idx + 1}`,
        status: idx < 10 ? "LIVE" : "UPCOMING",
        openDate: idx < 10 ? "02 Dec 2026" : "07 Dec 2026",
        closeDate: idx < 10 ? "04 Dec 2026" : "09 Dec 2026",
        allotmentDate: idx < 10 ? "05 Dec 2026" : "10 Dec 2026",
        listingDate: idx < 10 ? "09 Dec 2026" : "14 Dec 2026"
      })
    );

    const combined = selectRelevantIpos([...twentyActive, shree], DEC_03_2026_0900_IST);
    expect(combined.stats.maxIposActive).toBe(DEFAULT_MAX_IPOS_ACTIVE);
    expect(combined.stats.maxIposListed).toBe(DEFAULT_MAX_IPOS_LISTED);
    expect(combined.stats.activeCount).toBe(DEFAULT_MAX_IPOS_ACTIVE);
    expect(combined.stats.listedCount).toBe(1);
    expect(combined.ipos).toHaveLength(DEFAULT_MAX_IPOS_ACTIVE + 1);
    expect(combined.ipos.some((i) => i.id === shree.id)).toBe(true);
    expect(combined.stats.droppedByReason.overActiveCap).toBe(0);
    expect(combined.stats.droppedByReason.overListedCap).toBe(0);
  });

  it("treats listingDate === today as active before 10:00 IST and listed after 10:00 IST", () => {
    const listingToday = makeStoredItem({
      id: "shree-siddhivinayak-sme",
      companyName: "Shree Siddhivinayak Greentech Industries",
      normalizedKey: "shree siddhivinayak greentech industries",
      boardType: "SME",
      status: "CLOSED",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      allotmentDate: "28 Nov 2026",
      listingDate: "02 Dec 2026"
    });

    // At 09:30 IST on listing day -> NOT listed yet (active/awaiting)
    expect(isIpoListed(listingToday, DEC_02_2026_0930_IST)).toBe(false);
    const before10 = selectRelevantIpos([listingToday], DEC_02_2026_0930_IST);
    expect(before10.stats.activeCount).toBe(1);
    expect(before10.stats.listedCount).toBe(0);

    // At 10:05 IST on listing day -> LISTED
    expect(isIpoListed(listingToday, DEC_02_2026_1005_IST)).toBe(true);
    const after10 = selectRelevantIpos([listingToday], DEC_02_2026_1005_IST);
    expect(after10.stats.activeCount).toBe(0);
    expect(after10.stats.listedCount).toBe(1);
  });

  it("logs listedByDate and listedCapApplied in runSyncPipeline and enforces MAX_IPOS_LISTED=16", async () => {
    const store = new InMemoryStore();
    const logs: string[] = [];

    // 18 listed IPOs within 14 days + 1 active IPO -> 16 listed kept (most recent first), 2 dropped, 1 active kept
    const listedRecords: RawIpoRecord[] = Array.from({ length: 18 }, (_, idx) => {
      const daysAgo = idx === 0 ? 1 : Math.min(14, Math.floor(((idx - 1) * 12) / 16) + 2);
      const listMs = DEC_03_2026_0900_IST - daysAgo * DAY_MS;
      const num = String(idx + 1).padStart(2, "0");
      return {
        companyName:
          idx === 0
            ? "Shree Siddhivinayak Greentech Industries"
            : `Listed Corp ${num} Ltd`,
        boardType: idx === 0 ? "SME" : "MAINBOARD",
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

    const activeRecord: RawIpoRecord = {
      companyName: "Live Active Corp Ltd",
      boardType: "MAINBOARD",
      source: "investorgain_catalog",
      openDate: "02 Dec 2026",
      closeDate: "04 Dec 2026",
      allotmentDate: "05 Dec 2026",
      listingDate: "09 Dec 2026",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87
    };

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_03_2026_0900_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [...listedRecords, activeRecord],
          subscriptionRecords: []
        }
      ]
    });

    const parsedLogs = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((obj): obj is Record<string, unknown> => obj !== null);

    const listedLogs = parsedLogs.filter((e) => e.event === "listedByDate");
    expect(listedLogs).toHaveLength(1);
    expect(listedLogs[0].count).toBe(DEFAULT_MAX_IPOS_LISTED);
    const loggedIds = listedLogs[0].ids as string[];
    expect(loggedIds).toHaveLength(16);
    expect(loggedIds[0]).toBe("shree-siddhivinayak-greentech-industries-sme");
    expect(loggedIds).not.toContain("live-active-corp-mainboard");

    const capLogs = parsedLogs.filter((e) => e.event === "listedCapApplied");
    expect(capLogs).toHaveLength(1);
    expect(capLogs[0].count).toBe(2);
    expect(capLogs[0].ids as string[]).toHaveLength(2);
  });
});
