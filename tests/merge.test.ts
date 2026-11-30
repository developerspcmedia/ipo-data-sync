import { afterEach, describe, expect, it } from "vitest";
import {
  DAY_MS,
  formatIstDate,
  isSubscriptionWindowIst,
  istDateToUtcMs,
  shouldRunCatalogInAllMode
} from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  computeIposHash,
  DEFAULT_MAX_IPOS,
  LAST_SEEN_MERGE_WINDOW_MS,
  MAX_UNDATED_PRICE_BAND_IPOS,
  mergeIpoCatalog,
  mergeIpoCatalogWithStats,
  parseMaxIpos,
  patchCatalogWithIncrementalUpdates,
  resolveGmp,
  selectRelevantIpos,
  trimBundleToByteLimit
} from "../src/merge.js";
import { areSameCompany, tokenizeCompanyName } from "../src/normalize.js";
import type { PoliteHttpClient } from "../src/http.js";
import { probeNseBidDetailsForLiveIpos } from "../src/sources.js";
import {
  CATALOG_STALE_WINDOW_MS,
  formatSourceDiagnostic,
  MIN_STORED_IPOS_FOR_CATALOG,
  parseRunMode,
  parseTimestampMs,
  resolvePhasesForRun,
  runSyncPipeline
} from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord,
  RawSubscriptionRecord
} from "../src/types.js";

// Friday, 27 Nov 2026 at 12:00 IST
const TODAY_START_MS = istDateToUtcMs(2026, 11, 27)!;
const NOW_MS = TODAY_START_MS + 12 * 60 * 60 * 1000;

function istDateOffset(daysFromToday: number): string {
  return formatIstDate(TODAY_START_MS + daysFromToday * DAY_MS);
}

function makeExistingItem(overrides: Partial<IpoBundleItem> = {}): IpoBundleItem {
  return {
    id: "acme-solar-mainboard",
    companyName: "Acme Solar Ltd",
    normalizedKey: "acme solar",
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "25 Nov 2026",
    closeDate: "27 Nov 2026",
    allotmentDate: "28 Nov 2026",
    listingDate: "02 Dec 2026",
    priceLow: 275,
    priceHigh: 289,
    lotSize: 51,
    issueSizeCr: 2900,
    gmpRupees: 45,
    gmpUpdatedAtMs: NOW_MS - 3_600_000,
    qibSubX: 10.2,
    bNiiSubX: 15.1,
    sNiiSubX: 8.4,
    niiSubX: 11.5,
    retailSubX: 3.9,
    employeeSubX: 1.1,
    totalSubX: 7.8,
    subUpdatedAtMs: NOW_MS - 3_600_000,
    registrarName: "KFin Technologies",
    registrarUrl: "https://ris.kfintech.com/",
    sources: ["investorgain_gmp", "chittorgarh_list"],
    lastSeenAtMs: NOW_MS - 3_600_000,
    ...overrides
  };
}

class InMemorySyncStore implements SyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;
  bundleWrites = 0;
  metaWrites = 0;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle;
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta;
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
    this.bundleWrites += 1;
    this.bundle = { ...doc, updatedAt: "SERVER_TIMESTAMP" };
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.metaWrites += 1;
    this.meta = { ...this.meta, ...doc, updatedAt: "SERVER_TIMESTAMP" };
  }
}

const originalMaxIposEnv = process.env.MAX_IPOS;
const originalRunModeEnv = process.env.RUN_MODE;
const originalGithubEventEnv = process.env.GITHUB_EVENT_NAME;

afterEach(() => {
  if (originalMaxIposEnv === undefined) {
    delete process.env.MAX_IPOS;
  } else {
    process.env.MAX_IPOS = originalMaxIposEnv;
  }
  if (originalRunModeEnv === undefined) {
    delete process.env.RUN_MODE;
  } else {
    process.env.RUN_MODE = originalRunModeEnv;
  }
  if (originalGithubEventEnv === undefined) {
    delete process.env.GITHUB_EVENT_NAME;
  } else {
    process.env.GITHUB_EVENT_NAME = originalGithubEventEnv;
  }
});

describe("Company matching & deduplication", () => {
  it("uses ONLY legal suffixes as stop words and never merges Alpha Industries with Alpha Technologies", () => {
    expect(tokenizeCompanyName("Alpha Industries Ltd")).toEqual(["alpha", "industries"]);
    expect(tokenizeCompanyName("Alpha Technologies Limited")).toEqual(["alpha", "technologies"]);

    expect(
      areSameCompany(
        { companyName: "Alpha Industries Ltd", boardType: "MAINBOARD" },
        { companyName: "Alpha Technologies Ltd", boardType: "MAINBOARD" }
      )
    ).toBe(false);

    expect(
      areSameCompany(
        { companyName: "Alpha Industries Ltd", boardType: "MAINBOARD" },
        { companyName: "Alpha Industries Limited", boardType: "MAINBOARD" }
      )
    ).toBe(true);
  });

  it("deduplicates same company across sources, resolves boardType conflicts by trust hierarchy, and logs boardTypeConflict", () => {
    expect(
      areSameCompany(
        { companyName: "Alpha Industries Ltd", boardType: "MAINBOARD" },
        { companyName: "Alpha Industries Ltd", boardType: "SME" }
      )
    ).toBe(false);

    const res = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Alpha Industries Ltd",
          boardType: "MAINBOARD",
          source: "chittorgarh_list",
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026",
          priceLow: 100,
          priceHigh: 105
        },
        {
          companyName: "Alpha Industries Limited IPO",
          boardType: "MAINBOARD",
          source: "investorgain_gmp",
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026",
          priceLow: 100,
          priceHigh: 105,
          gmpRupees: 25,
          gmpUpdatedAtMs: NOW_MS
        },
        {
          companyName: "Alpha Industries Ltd",
          boardType: "MAINBOARD",
          source: "ipowatch_gmp",
          gmpRupees: 27,
          gmpUpdatedAtMs: NOW_MS + 1000
        },
        {
          companyName: "Alpha Industries Ltd",
          boardType: "SME",
          source: "nse_current",
          isAuthoritative: true,
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026"
        }
      ],
      [],
      NOW_MS
    );

    // Same company across conflicting boardTypes merges into ONE record; NSE explicit exchange wins (SME)
    expect(res.ipos).toHaveLength(1);
    expect(res.ipos[0].id).toBe("alpha-industries-sme");
    expect(res.ipos[0].boardType).toBe("SME");
    expect(res.ipos[0].sources).toEqual([
      "chittorgarh_list",
      "investorgain_gmp",
      "ipowatch_gmp",
      "nse_current"
    ]);
    expect(res.ipos[0].gmpRupees).toBe(27);
    expect(res.boardTypeConflicts).toHaveLength(1);
    expect(res.boardTypeConflicts[0]).toMatchObject({
      id: "alpha-industries-sme",
      chosen: "SME",
      chosenSource: "nse_current"
    });
  });
});

describe("GMP & field agreement merge rules", () => {
  it("uses most recently updated GMP when sources agree within 30%", () => {
    const res = resolveGmp([
      { family: "investorgain", gmpRupees: 100, updatedAtMs: NOW_MS - 60_000 },
      { family: "ipowatch", gmpRupees: 120, updatedAtMs: NOW_MS }
    ]);
    expect(res).toEqual({ gmpRupees: 120, gmpUpdatedAtMs: NOW_MS });
  });

  it("falls back to median when GMP sources differ by more than 30%", () => {
    const res = resolveGmp([
      { family: "investorgain", gmpRupees: 50, updatedAtMs: NOW_MS - 120_000 },
      { family: "ipowatch", gmpRupees: 80, updatedAtMs: NOW_MS - 60_000 },
      { family: "chittorgarh", gmpRupees: 200, updatedAtMs: NOW_MS }
    ]);
    expect(res).toEqual({ gmpRupees: 80, gmpUpdatedAtMs: NOW_MS });
  });

  it("accepts single-source validated dates/fields and resolves conflicts preferring NSE > InvestorGain > IPOWatch while recording conflicts", () => {
    // 1. Single IPOWatch source with valid dates/price/lot -> ACCEPTED (no longer dropped as noDates)
    const singleSource: RawIpoRecord[] = [
      {
        companyName: "Delta Robotics Ltd",
        boardType: "MAINBOARD",
        source: "ipowatch_upcoming",
        openDate: "01 Dec 2026",
        closeDate: "03 Dec 2026",
        priceLow: 100,
        priceHigh: 110,
        lotSize: 135
      }
    ];
    const res1 = mergeIpoCatalogWithStats([], singleSource, [], NOW_MS);
    expect(res1.ipos).toHaveLength(1);
    expect(res1.conflicts).toHaveLength(0);
    expect(res1.ipos[0]).toMatchObject({
      companyName: "Delta Robotics Ltd",
      status: "UPCOMING",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      priceLow: 100,
      priceHigh: 110,
      lotSize: 135
    });

    // 2. InvestorGain vs IPOWatch disagreement -> InvestorGain wins, conflict recorded
    const igVsIpoWatch: RawIpoRecord[] = [
      {
        companyName: "Delta Robotics Ltd",
        boardType: "MAINBOARD",
        source: "ipowatch_upcoming",
        openDate: "01 Dec 2026",
        closeDate: "03 Dec 2026",
        priceLow: 100,
        priceHigh: 110,
        lotSize: 135
      },
      {
        companyName: "Delta Robotics Limited",
        boardType: "MAINBOARD",
        source: "investorgain_gmp_html",
        openDate: "02 Dec 2026",
        closeDate: "04 Dec 2026",
        allotmentDate: "05 Dec 2026",
        listingDate: "08 Dec 2026",
        priceLow: 110,
        priceHigh: 110, // single upper price matching IPOWatch's 100-110 -> keeps full band 100-110!
        lotSize: 135
      }
    ];
    const resIg = mergeIpoCatalogWithStats([], igVsIpoWatch, [], NOW_MS);
    expect(resIg.ipos).toHaveLength(1);
    expect(resIg.ipos[0]).toMatchObject({
      openDate: "02 Dec 2026",
      closeDate: "04 Dec 2026",
      allotmentDate: "05 Dec 2026",
      listingDate: "08 Dec 2026",
      priceLow: 100,
      priceHigh: 110
    });
    expect(resIg.conflicts.map((c) => c.field)).toEqual(["openDate", "closeDate"]);
    expect(resIg.conflicts[0]).toMatchObject({
      field: "openDate",
      chosen: "02 Dec 2026",
      chosenSource: "investorgain_gmp_html"
    });

    // 3. NSE vs InvestorGain vs IPOWatch disagreement -> NSE wins, conflict recorded
    const allThree: RawIpoRecord[] = [
      ...igVsIpoWatch,
      {
        companyName: "Delta Robotics Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        priceLow: 105,
        priceHigh: 115,
        lotSize: 130
      }
    ];
    const resNse = mergeIpoCatalogWithStats([], allThree, [], NOW_MS);
    expect(resNse.ipos).toHaveLength(1);
    expect(resNse.ipos[0]).toMatchObject({
      status: "LIVE", // computed from NSE dates (25 Nov <= 27 Nov <= 27 Nov)
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      priceLow: 105,
      priceHigh: 115,
      lotSize: 130
    });
    expect(resNse.conflicts.some((c) => c.field === "openDate" && c.chosenSource === "nse_current")).toBe(true);
    expect(resNse.conflicts.some((c) => c.field === "priceBand" && c.chosenSource === "nse_current")).toBe(true);
    expect(resNse.conflicts.some((c) => c.field === "lotSize" && c.chosenSource === "nse_current")).toBe(true);
  });

  it("applies subscriptions ONLY to LIVE or closed-within-2-days IPOs", () => {
    const existing = [
      makeExistingItem({
        id: "live-energy-mainboard",
        companyName: "Live Energy Ltd",
        normalizedKey: "live energy",
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        qibSubX: 0,
        totalSubX: 0
      }),
      makeExistingItem({
        id: "recent-closed-mainboard",
        companyName: "Recent Closed Ltd",
        normalizedKey: "recent closed",
        openDate: "23 Nov 2026",
        closeDate: "25 Nov 2026", // 2 days before 27 Nov -> eligible
        listingDate: "30 Nov 2026",
        qibSubX: 0,
        totalSubX: 0
      }),
      makeExistingItem({
        id: "old-closed-mainboard",
        companyName: "Old Closed Ltd",
        normalizedKey: "old closed",
        openDate: "18 Nov 2026",
        closeDate: "20 Nov 2026", // 7 days ago -> NOT eligible for subscription updates
        listingDate: "25 Nov 2026", // listed 2 days ago -> still kept as recently listed
        qibSubX: 2.5,
        totalSubX: 3.1
      }),
      makeExistingItem({
        id: "upcoming-energy-mainboard",
        companyName: "Upcoming Energy Ltd",
        normalizedKey: "upcoming energy",
        openDate: "05 Dec 2026",
        closeDate: "08 Dec 2026",
        listingDate: "12 Dec 2026",
        qibSubX: 0,
        totalSubX: 0
      })
    ];

    const subs: RawSubscriptionRecord[] = [
      { companyName: "Live Energy Ltd", boardType: "MAINBOARD", source: "investorgain_subscription", qibSubX: 11, totalSubX: 9.5, subUpdatedAtMs: NOW_MS },
      { companyName: "Recent Closed Ltd", boardType: "MAINBOARD", source: "investorgain_subscription", qibSubX: 22, totalSubX: 18.4, subUpdatedAtMs: NOW_MS },
      { companyName: "Old Closed Ltd", boardType: "MAINBOARD", source: "investorgain_subscription", qibSubX: 99, totalSubX: 99, subUpdatedAtMs: NOW_MS },
      { companyName: "Upcoming Energy Ltd", boardType: "MAINBOARD", source: "investorgain_subscription", qibSubX: 5, totalSubX: 5, subUpdatedAtMs: NOW_MS }
    ];

    const merged = mergeIpoCatalog(existing, [], subs, NOW_MS);
    const byId = new Map(merged.map((i) => [i.id, i]));

    expect(byId.get("live-energy-mainboard")?.totalSubX).toBe(9.5);
    expect(byId.get("recent-closed-mainboard")?.totalSubX).toBe(18.4);
    expect(byId.get("old-closed-mainboard")?.totalSubX).toBe(3.1); // untouched
    expect(byId.get("upcoming-energy-mainboard")?.totalSubX).toBe(0); // untouched
  });
});

describe("IST Selection Windows & Eligibility", () => {
  it("keeps LIVE, upcoming <=30d, max 3 undated with price band, awaiting listing <=14d, and recently listed <=14d while dropping everything else", () => {
    const candidates: IpoBundleItem[] = [
      // 1. LIVE today
      makeExistingItem({
        id: "live-today-mainboard",
        companyName: "Live Today Ltd",
        normalizedKey: "live today",
        openDate: istDateOffset(-1),
        closeDate: istDateOffset(1),
        listingDate: istDateOffset(5)
      }),
      // 2. Upcoming exactly 30 days away -> KEEP
      makeExistingItem({
        id: "upcoming-30d-mainboard",
        companyName: "Upcoming 30D Ltd",
        normalizedKey: "upcoming 30d",
        openDate: istDateOffset(30),
        closeDate: istDateOffset(32),
        listingDate: istDateOffset(37)
      }),
      // 3. Upcoming 31 days away -> DROP (tooFarFuture)
      makeExistingItem({
        id: "upcoming-31d-mainboard",
        companyName: "Upcoming 31D Ltd",
        normalizedKey: "upcoming 31d",
        openDate: istDateOffset(31),
        closeDate: istDateOffset(33),
        listingDate: istDateOffset(38)
      }),
      // 4. Undated with price band (5 items -> keep max 3, drop 2 as overCap)
      ...Array.from({ length: 5 }, (_, idx) =>
        makeExistingItem({
          id: `undated-priced-${idx}-mainboard`,
          companyName: `Undated Priced ${idx} Ltd`,
          normalizedKey: `undated priced ${idx}`,
          status: "UPCOMING",
          openDate: "",
          closeDate: "",
          allotmentDate: "",
          listingDate: "",
          priceLow: 100 + idx * 10,
          priceHigh: 110 + idx * 10,
          gmpRupees: 0,
          gmpUpdatedAtMs: 0,
          qibSubX: 0,
          bNiiSubX: 0,
          sNiiSubX: 0,
          retailSubX: 0,
          totalSubX: 0
        })
      ),
      // 5. Undated WITHOUT price band (DRHP/RHP only) -> DROP (noDates)
      makeExistingItem({
        id: "drhp-only-mainboard",
        companyName: "DRHP Only Ventures Ltd",
        normalizedKey: "drhp only ventures",
        status: "UPCOMING",
        openDate: "",
        closeDate: "",
        allotmentDate: "",
        listingDate: "",
        priceLow: 0,
        priceHigh: 0,
        lotSize: 0
      }),
      // 6. Awaiting listing: closed 14 days ago, listing in 2 days -> KEEP
      makeExistingItem({
        id: "awaiting-14d-mainboard",
        companyName: "Awaiting 14D Ltd",
        normalizedKey: "awaiting 14d",
        status: "CLOSED",
        openDate: istDateOffset(-16),
        closeDate: istDateOffset(-14),
        listingDate: istDateOffset(2)
      }),
      // 7. Closed 15 days ago, listing still not passed -> DROP (tooOld)
      makeExistingItem({
        id: "awaiting-15d-mainboard",
        companyName: "Awaiting 15D Ltd",
        normalizedKey: "awaiting 15d",
        status: "CLOSED",
        openDate: istDateOffset(-17),
        closeDate: istDateOffset(-15),
        listingDate: istDateOffset(2)
      }),
      // 8. Recently listed 14 days ago -> KEEP
      makeExistingItem({
        id: "listed-14d-mainboard",
        companyName: "Listed 14D Ltd",
        normalizedKey: "listed 14d",
        status: "CLOSED",
        openDate: istDateOffset(-19),
        closeDate: istDateOffset(-17),
        listingDate: istDateOffset(-14)
      }),
      // 9. Listed 15 days ago -> DROP (tooOld)
      makeExistingItem({
        id: "listed-15d-mainboard",
        companyName: "Listed 15D Ltd",
        normalizedKey: "listed 15d",
        status: "CLOSED",
        openDate: istDateOffset(-21),
        closeDate: istDateOffset(-19),
        listingDate: istDateOffset(-15)
      }),
      // 10. Withdrawn IPO -> DROP (withdrawn)
      makeExistingItem({
        id: "withdrawn-corp-mainboard",
        companyName: "Withdrawn Corp Ltd (Withdrawn)",
        normalizedKey: "withdrawn corp",
        openDate: istDateOffset(2),
        closeDate: istDateOffset(4)
      }),
      // 11. Placeholder header row -> DROP (placeholder)
      makeExistingItem({
        id: "company-name-mainboard",
        companyName: "Company Name",
        normalizedKey: "company name",
        openDate: istDateOffset(1),
        closeDate: istDateOffset(3)
      })
    ];

    const { ipos, stats } = selectRelevantIpos(candidates, NOW_MS, DEFAULT_MAX_IPOS);
    const ids = ipos.map((i) => i.id);

    expect(ids).toContain("live-today-mainboard");
    expect(ids).toContain("upcoming-30d-mainboard");
    expect(ids).toContain("awaiting-14d-mainboard");
    expect(ids).toContain("listed-14d-mainboard");

    // Undated with price band capped at exactly 3
    const undatedKept = ids.filter((id) => id.startsWith("undated-priced-"));
    expect(undatedKept).toHaveLength(MAX_UNDATED_PRICE_BAND_IPOS);

    // Dropped entries
    expect(ids).not.toContain("upcoming-31d-mainboard");
    expect(ids).not.toContain("drhp-only-mainboard");
    expect(ids).not.toContain("awaiting-15d-mainboard");
    expect(ids).not.toContain("listed-15d-mainboard");
    expect(ids).not.toContain("withdrawn-corp-mainboard");
    expect(ids).not.toContain("company-name-mainboard");

    expect(stats.droppedByReason).toEqual({
      tooOld: 2,
      tooFarFuture: 1,
      noDates: 1,
      placeholder: 1,
      withdrawn: 1,
      overCap: 2,
      noCatalogMatch: 0
    });
    expect(stats.beforeCap).toBe(9); // 1 live + 1 upcoming + 5 undated priced + 1 awaiting + 1 listed
    expect(stats.afterCap).toBe(7); // 2 undated priced trimmed by 3-item undated cap
  });

  it("drops withdrawn IPOs when ANY source sets isWithdrawn=true in mergeIpoCatalogWithStats", () => {
    const records: RawIpoRecord[] = [
      {
        companyName: "Cancelled Tech Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: istDateOffset(0),
        closeDate: istDateOffset(2),
        isWithdrawn: false
      },
      {
        companyName: "Cancelled Tech Limited",
        boardType: "MAINBOARD",
        source: "chittorgarh_list",
        isWithdrawn: true
      }
    ];

    const { ipos, stats } = mergeIpoCatalogWithStats([], records, [], NOW_MS);
    expect(ipos).toHaveLength(0);
    expect(stats.droppedByReason.withdrawn).toBe(1);
  });
});

describe("MAX_IPOS cap & priority ordering", () => {
  it("enforces default hard cap of 20 in exact priority order: LIVE (closing soonest) -> awaiting listing -> nearest upcoming -> recently listed (desc)", () => {
    const items: IpoBundleItem[] = [
      // 4 LIVE IPOs closing on different days (out of order)
      makeExistingItem({
        id: "live-closes-day3-mainboard",
        companyName: "Live Day3 Ltd",
        normalizedKey: "live day3",
        openDate: istDateOffset(0),
        closeDate: istDateOffset(3),
        listingDate: istDateOffset(7)
      }),
      makeExistingItem({
        id: "live-closes-today-mainboard",
        companyName: "Live Today Ltd",
        normalizedKey: "live today",
        openDate: istDateOffset(-2),
        closeDate: istDateOffset(0),
        listingDate: istDateOffset(4)
      }),
      makeExistingItem({
        id: "live-closes-day1-sme",
        companyName: "Live Day1 Ltd",
        normalizedKey: "live day1",
        boardType: "SME",
        openDate: istDateOffset(-1),
        closeDate: istDateOffset(1),
        listingDate: istDateOffset(5)
      }),
      makeExistingItem({
        id: "live-closes-day2-mainboard",
        companyName: "Live Day2 Ltd",
        normalizedKey: "live day2",
        openDate: istDateOffset(0),
        closeDate: istDateOffset(2),
        listingDate: istDateOffset(6)
      }),

      // 5 Awaiting listing IPOs
      ...Array.from({ length: 5 }, (_, idx) =>
        makeExistingItem({
          id: `awaiting-${idx}-mainboard`,
          companyName: `Awaiting ${idx} Ltd`,
          normalizedKey: `awaiting ${idx}`,
          status: "CLOSED",
          openDate: istDateOffset(-6),
          closeDate: istDateOffset(-4),
          listingDate: istDateOffset(5 - idx) // idx 4 lists soonest (+1d), idx 0 lists latest (+5d)
        })
      ),

      // 8 Upcoming IPOs within 21 days
      ...Array.from({ length: 8 }, (_, idx) =>
        makeExistingItem({
          id: `upcoming-${idx}-mainboard`,
          companyName: `Upcoming ${idx} Ltd`,
          normalizedKey: `upcoming ${idx}`,
          status: "UPCOMING",
          openDate: istDateOffset(10 - idx), // idx 7 opens soonest (+3d), idx 0 opens latest (+10d)
          closeDate: istDateOffset(12 - idx),
          listingDate: istDateOffset(16 - idx)
        })
      ),

      // 7 Recently listed IPOs within 7 days (days -1 .. -7)
      ...Array.from({ length: 7 }, (_, idx) =>
        makeExistingItem({
          id: `recent-listed-day${idx + 1}-mainboard`,
          companyName: `Recent Listed Day${idx + 1} Ltd`,
          normalizedKey: `recent listed day${idx + 1}`,
          status: "CLOSED",
          openDate: istDateOffset(-(idx + 7)),
          closeDate: istDateOffset(-(idx + 5)),
          listingDate: istDateOffset(-(idx + 1)) // day1 = yesterday (newest), day7 = 7d ago (oldest)
        })
      )
    ];

    // Total eligible = 4 + 5 + 8 + 7 = 24 -> cap at 20 (drops 4 oldest recently listed)
    const { ipos, stats } = selectRelevantIpos(items, NOW_MS);
    expect(ipos).toHaveLength(20);
    expect(stats.maxIpos).toBe(20);
    expect(stats.beforeCap).toBe(24);
    expect(stats.afterCap).toBe(20);
    expect(stats.droppedByReason.overCap).toBe(4);

    // 1. First 4 must be LIVE sorted by closeDate ascending
    expect(ipos.slice(0, 4).map((i) => i.id)).toEqual([
      "live-closes-today-mainboard",
      "live-closes-day1-sme",
      "live-closes-day2-mainboard",
      "live-closes-day3-mainboard"
    ]);

    // 2. Next 5 must be Awaiting listing sorted by soonest listingDate ascending
    expect(ipos.slice(4, 9).map((i) => i.id)).toEqual([
      "awaiting-4-mainboard",
      "awaiting-3-mainboard",
      "awaiting-2-mainboard",
      "awaiting-1-mainboard",
      "awaiting-0-mainboard"
    ]);

    // 3. Next 8 must be Upcoming sorted by nearest openDate ascending
    expect(ipos.slice(9, 17).map((i) => i.id)).toEqual([
      "upcoming-7-mainboard",
      "upcoming-6-mainboard",
      "upcoming-5-mainboard",
      "upcoming-4-mainboard",
      "upcoming-3-mainboard",
      "upcoming-2-mainboard",
      "upcoming-1-mainboard",
      "upcoming-0-mainboard"
    ]);

    // 4. Final 3 slots filled by most recently listed (listingDate descending)
    expect(ipos.slice(17, 20).map((i) => i.id)).toEqual([
      "recent-listed-day1-mainboard",
      "recent-listed-day2-mainboard",
      "recent-listed-day3-mainboard"
    ]);
  });

  it("supports overriding MAX_IPOS via environment variable", () => {
    process.env.MAX_IPOS = "15";
    expect(parseMaxIpos()).toBe(15);
    expect(parseMaxIpos("invalid")).toBe(20);
    expect(parseMaxIpos("0")).toBe(20);

    const items = Array.from({ length: 18 }, (_, idx) =>
      makeExistingItem({
        id: `live-${idx}-mainboard`,
        companyName: `Live ${idx} Ltd`,
        normalizedKey: `live ${idx}`,
        openDate: istDateOffset(0),
        closeDate: istDateOffset(1 + (idx % 3)),
        listingDate: istDateOffset(6)
      })
    );

    const { ipos, stats } = selectRelevantIpos(items, NOW_MS);
    expect(ipos).toHaveLength(15);
    expect(stats.maxIpos).toBe(15);
    expect(stats.beforeCap).toBe(18);
    expect(stats.afterCap).toBe(15);
    expect(stats.droppedByReason.overCap).toBe(3);
  });
});

describe("Replacement-only array policy & 24h per-field merge window", () => {
  it("REPLACES the old ipos array completely and NEVER merges/appends old IPOs back", () => {
    // Existing Firestore bundle has 400 old/stale IPOs
    const oldBundleItems: IpoBundleItem[] = Array.from({ length: 400 }, (_, idx) =>
      makeExistingItem({
        id: `legacy-ipo-${idx}-mainboard`,
        companyName: `Legacy IPO ${idx} Ltd`,
        normalizedKey: `legacy ipo ${idx}`,
        openDate: istDateOffset(-1),
        closeDate: istDateOffset(1),
        listingDate: istDateOffset(5),
        lastSeenAtMs: NOW_MS - 1_000 // even if seen 1s ago, NOT in new scrape -> MUST NOT be carried forward
      })
    );

    // New scrape returns only 3 current IPOs
    const newRecords: RawIpoRecord[] = Array.from({ length: 3 }, (_, idx) => ({
      companyName: `Fresh Solar ${idx} Ltd`,
      boardType: "MAINBOARD",
      source: "nse_current",
      isAuthoritative: true,
      openDate: istDateOffset(0),
      closeDate: istDateOffset(2),
      listingDate: istDateOffset(6),
      priceLow: 200,
      priceHigh: 210,
      lotSize: 70
    }));

    const merged = mergeIpoCatalog(oldBundleItems, newRecords, [], NOW_MS);
    expect(merged).toHaveLength(3);
    expect(merged.every((i) => i.id.startsWith("fresh-solar-"))).toBe(true);
    expect(merged.some((i) => i.id.startsWith("legacy-ipo-"))).toBe(false);
    expect(merged.every((i) => i.lastSeenAtMs === NOW_MS)).toBe(true);
  });

  it("allows per-field fallback ONLY for items in the new selection when old lastSeenAtMs is within 24 hours", () => {
    const freshExisting = makeExistingItem({
      id: "acme-solar-mainboard",
      companyName: "Acme Solar Ltd",
      normalizedKey: "acme solar",
      lastSeenAtMs: NOW_MS - (LAST_SEEN_MERGE_WINDOW_MS - 60_000) // 23h 59m ago -> eligible
    });

    // Sparse GMP-only scrape (simulating catalog source temporarily failing)
    const sparseScrape: RawIpoRecord[] = [
      {
        companyName: "Acme Solar Ltd",
        boardType: "MAINBOARD",
        source: "ipowatch_gmp",
        gmpRupees: 52,
        gmpUpdatedAtMs: NOW_MS
      }
    ];

    const merged = mergeIpoCatalog([freshExisting], sparseScrape, [], NOW_MS);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      priceLow: 275,
      priceHigh: 289,
      lotSize: 51,
      issueSizeCr: 2900,
      registrarName: "KFin Technologies",
      registrarUrl: "https://ris.kfintech.com/",
      gmpRupees: 52,
      qibSubX: 10.2,
      totalSubX: 7.8,
      lastSeenAtMs: NOW_MS
    });
  });

  it("does NOT merge fields from existing item when lastSeenAtMs is older than 24 hours or missing", () => {
    const staleExisting = makeExistingItem({
      id: "stale-solar-mainboard",
      companyName: "Stale Solar Ltd",
      normalizedKey: "stale solar",
      registrarName: "Old Registrar",
      issueSizeCr: 9999,
      gmpRupees: 75,
      gmpUpdatedAtMs: NOW_MS - 25 * 60 * 60 * 1000,
      lastSeenAtMs: NOW_MS - (LAST_SEEN_MERGE_WINDOW_MS + 60_000) // 24h 1m ago -> EXPIRED
    });

    const missingLastSeenExisting = makeExistingItem({
      id: "missing-ts-mainboard",
      companyName: "Missing Ts Ltd",
      normalizedKey: "missing ts",
      registrarName: "Legacy Registrar",
      issueSizeCr: 5000,
      lastSeenAtMs: undefined
    });

    const newRecords: RawIpoRecord[] = [
      {
        companyName: "Stale Solar Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: istDateOffset(0),
        closeDate: istDateOffset(2),
        priceLow: 100,
        priceHigh: 110,
        lotSize: 100
      },
      {
        companyName: "Missing Ts Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: istDateOffset(0),
        closeDate: istDateOffset(2),
        priceLow: 120,
        priceHigh: 130,
        lotSize: 90
      }
    ];

    const merged = mergeIpoCatalog([staleExisting, missingLastSeenExisting], newRecords, [], NOW_MS);
    expect(merged).toHaveLength(2);

    const staleOut = merged.find((i) => i.id === "stale-solar-mainboard")!;
    expect(staleOut.registrarName).toBe("");
    expect(staleOut.issueSizeCr).toBe(0);
    expect(staleOut.gmpRupees).toBe(0);
    expect(staleOut.lastSeenAtMs).toBe(NOW_MS);

    const missingOut = merged.find((i) => i.id === "missing-ts-mainboard")!;
    expect(missingOut.registrarName).toBe("");
    expect(missingOut.issueSizeCr).toBe(0);
    expect(missingOut.lastSeenAtMs).toBe(NOW_MS);
  });
});

describe("Pipeline: replacement write, selection JSON logging, byte cap, hash skip, and failure handling", () => {
  it("logs ONE JSON line after selection with counts, status/boardType breakdown, drop reasons, and field coverage", async () => {
    const store = new InMemorySyncStore();
    // Seed store with 4 old items (new selection has 2 items = 50%, so data-loss guard passes)
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(NOW_MS - 3_600_000).toISOString(),
      sourcesOk: ["chittorgarh_list"],
      sourcesFailed: [],
      ipos: Array.from({ length: 4 }, (_, idx) =>
        makeExistingItem({
          id: `old-item-${idx}-mainboard`,
          companyName: `Old Item ${idx} Ltd`,
          normalizedKey: `old item ${idx}`,
          openDate: istDateOffset(-40),
          closeDate: istDateOffset(-38),
          listingDate: istDateOffset(-33)
        })
      )
    };

    const loggedLines: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "all",
      isManualDispatch: false,
      nowMs: NOW_MS,
      maxIpos: 20,
      log: (line) => loggedLines.push(line),
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Alpha Solar Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(-1),
              closeDate: istDateOffset(1),
              allotmentDate: istDateOffset(2),
              listingDate: istDateOffset(5),
              priceLow: 200,
              priceHigh: 210,
              lotSize: 70,
              gmpRupees: 40,
              gmpUpdatedAtMs: NOW_MS
            },
            {
              companyName: "Beta SME Tech Ltd",
              boardType: "SME",
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(5),
              closeDate: istDateOffset(7),
              priceLow: 90,
              priceHigh: 95,
              lotSize: 1200
            },
            {
              companyName: "Too Old Listed Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(-30),
              closeDate: istDateOffset(-28),
              listingDate: istDateOffset(-20)
            }
          ],
          subscriptionRecords: [
            {
              companyName: "Alpha Solar Ltd",
              boardType: "MAINBOARD",
              source: "nse_subscription",
              isAuthoritative: true,
              qibSubX: 4.5,
              bNiiSubX: 8.2,
              sNiiSubX: 5.1,
              retailSubX: 3.3,
              totalSubX: 5.0,
              subUpdatedAtMs: NOW_MS
            }
          ]
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    expect(summary.catalogReason).toBe("last_catalog_missing");
    expect(store.bundle?.ipos).toHaveLength(2);
    expect(loggedLines.every((l) => !l.includes("\n"))).toBe(true);

    const parsedLogs = loggedLines.map((l) => JSON.parse(l));
    const sourceLog = parsedLogs.find((o) => o.event === "source_parsed");
    expect(sourceLog).toMatchObject({
      event: "source_parsed",
      source: "nse_current",
      ok: true,
      rowsParsed: 4,
      ipoRowsParsed: 3,
      subscriptionRowsParsed: 1,
      withOpenDate: 3,
      withCloseDate: 3,
      withAllotmentDate: 1,
      withListingDate: 2
    });

    const parsed = parsedLogs.find((o) => o.event === "ipo_selection");
    expect(parsed).toEqual({
      event: "ipo_selection",
      runCatalog: true,
      catalogReason: "last_catalog_missing",
      maxIpos: 20,
      beforeCap: 2,
      afterCap: 2,
      byStatus: { LIVE: 1, PRE_APPLY: 0, UPCOMING: 1, CLOSED: 0 },
      byBoardType: { MAINBOARD: 1, SME: 1 },
      droppedByReason: {
        tooOld: 1,
        tooFarFuture: 0,
        noDates: 0,
        placeholder: 0,
        withdrawn: 0,
        overCap: 0,
        noCatalogMatch: 0
      },
      fieldCoverage: {
        gmpRupees: 1,
        openDate: 2,
        closeDate: 2,
        allotmentDate: 1,
        listingDate: 1,
        totalSubX: 1,
        qibSubX: 1,
        bNiiSubX: 1,
        sNiiSubX: 1,
        niiSubX: 0,
        retailSubX: 1
      },
      source: {
        newlySelected: 2,
        carriedOverUnchanged: 0,
        updated: 0,
        dropped: 1
      }
    });
  });

  it("GMP-only run (runCatalog: false) never shrinks the base list, patches ONLY GMP on matched items, and drops unmatched under noCatalogMatch", async () => {
    const store = new InMemorySyncStore();
    // Base list of 12 IPOs, including an undated item and an old listed item to prove
    // noDates / tooOld / overCap filters are NOT re-run during GMP-only runs.
    const baseItems: IpoBundleItem[] = [
      makeExistingItem({
        id: "alpha-solar-mainboard",
        companyName: "Alpha Solar Ltd",
        normalizedKey: "alpha solar",
        boardType: "MAINBOARD",
        status: "LIVE",
        openDate: istDateOffset(-1),
        closeDate: istDateOffset(1),
        priceLow: 200,
        priceHigh: 210,
        gmpRupees: 30,
        gmpUpdatedAtMs: NOW_MS - 3_600_000,
        sources: ["chittorgarh_list"]
      }),
      makeExistingItem({
        id: "beta-sme-sme",
        companyName: "Beta SME Ltd",
        normalizedKey: "beta sme",
        boardType: "SME",
        status: "UPCOMING",
        openDate: istDateOffset(3),
        closeDate: istDateOffset(5),
        priceLow: 90,
        priceHigh: 95,
        gmpRupees: 10,
        gmpUpdatedAtMs: NOW_MS - 3_600_000,
        sources: ["chittorgarh_list"]
      }),
      // Item without dates (would be dropped by noDates if full selection ran)
      makeExistingItem({
        id: "undated-base-mainboard",
        companyName: "Undated Base Ltd",
        normalizedKey: "undated base",
        status: "UPCOMING",
        openDate: "",
        closeDate: "",
        allotmentDate: "",
        listingDate: "",
        priceLow: 0,
        priceHigh: 0
      }),
      // Older listed item (would be dropped by tooOld if full selection ran)
      makeExistingItem({
        id: "old-listed-base-mainboard",
        companyName: "Old Listed Base Ltd",
        normalizedKey: "old listed base",
        status: "CLOSED",
        openDate: istDateOffset(-30),
        closeDate: istDateOffset(-28),
        listingDate: istDateOffset(-20)
      }),
      ...Array.from({ length: 8 }, (_, idx) =>
        makeExistingItem({
          id: `carried-${idx}-mainboard`,
          companyName: `Carried ${idx} Ltd`,
          normalizedKey: `carried ${idx}`,
          openDate: istDateOffset(2 + idx),
          closeDate: istDateOffset(4 + idx),
          listingDate: istDateOffset(9 + idx)
        })
      )
    ];

    store.bundle = {
      version: 1,
      updatedAt: "EXISTING",
      lastSuccessAt: new Date(NOW_MS - 1_800_000).toISOString(),
      sourcesOk: ["chittorgarh_list"],
      sourcesFailed: [],
      ipos: baseItems
    };
    store.meta = {
      updatedAt: "EXISTING",
      lastRunMode: "all",
      sourcesOk: ["chittorgarh_list"],
      sourcesFailed: [],
      lastCatalogSyncAtMs: NOW_MS - 15 * 60 * 1000 // 15 min ago -> runCatalog: false in "all" mode
    };

    const loggedLines: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "all",
      nowMs: NOW_MS,
      maxIpos: 5, // smaller than 12 -> must NOT overCap base items when runCatalog: false
      log: (line) => loggedLines.push(line),
      fetchSources: async (phases) => {
        expect(phases.runCatalog).toBe(false);
        expect(phases.runGmp).toBe(true);
        return [
          {
            sourceName: "investorgain_gmp",
            kind: "gmp",
            ok: true,
            ipoRecords: [
              // Matched by normalized name + boardType, with different dates/price/status that MUST be ignored
              {
                companyName: "Alpha Solar Limited IPO",
                boardType: "MAINBOARD",
                source: "investorgain_gmp",
                statusHint: "CLOSED",
                openDate: "01 Jan 2020",
                closeDate: "03 Jan 2020",
                priceLow: 999,
                priceHigh: 999,
                gmpRupees: 65,
                gmpUpdatedAtMs: NOW_MS
              },
              // Same company name as Beta SME but wrong boardType -> must NOT match (noCatalogMatch)
              {
                companyName: "Beta SME Ltd",
                boardType: "MAINBOARD",
                source: "investorgain_gmp",
                gmpRupees: 99,
                gmpUpdatedAtMs: NOW_MS
              },
              // Brand-new company not in base list -> must NOT be added (noCatalogMatch)
              {
                companyName: "Unknown Startup Ltd",
                boardType: "MAINBOARD",
                source: "investorgain_gmp",
                gmpRupees: 40,
                gmpUpdatedAtMs: NOW_MS
              }
            ],
            subscriptionRecords: []
          }
        ];
      }
    });

    expect(summary.phases.runCatalog).toBe(false);
    expect(summary.wroteBundle).toBe(true);
    expect(summary.abortedByDataLossGuard).toBe(false);
    // Base list MUST NOT shrink (all 12 preserved, including undated & old listed)
    expect(store.bundle?.ipos).toHaveLength(12);
    expect(store.bundle?.ipos.some((i) => i.id === "undated-base-mainboard")).toBe(true);
    expect(store.bundle?.ipos.some((i) => i.id === "old-listed-base-mainboard")).toBe(true);
    expect(store.bundle?.ipos.some((i) => i.normalizedKey === "unknown startup")).toBe(false);

    // Alpha Solar had ONLY GMP updated; dates, status, and price band untouched
    const alpha = store.bundle!.ipos.find((i) => i.id === "alpha-solar-mainboard")!;
    expect(alpha.gmpRupees).toBe(65);
    expect(alpha.gmpUpdatedAtMs).toBe(NOW_MS);
    expect(alpha.openDate).toBe(istDateOffset(-1));
    expect(alpha.closeDate).toBe(istDateOffset(1));
    expect(alpha.status).toBe("LIVE");
    expect(alpha.priceLow).toBe(200);
    expect(alpha.priceHigh).toBe(210);

    // Beta SME remained untouched because incoming record had boardType MAINBOARD
    const beta = store.bundle!.ipos.find((i) => i.id === "beta-sme-sme")!;
    expect(beta.gmpRupees).toBe(10);

    // Verify logged JSON counts & source breakdown
    const logObj = loggedLines.map((l) => JSON.parse(l)).find((o) => o.event === "ipo_selection");
    expect(logObj.runCatalog).toBe(false);
    expect(logObj.droppedByReason.noCatalogMatch).toBe(2);
    expect(logObj.droppedByReason.noDates).toBe(0);
    expect(logObj.droppedByReason.tooOld).toBe(0);
    expect(logObj.droppedByReason.overCap).toBe(0);
    expect(logObj.source).toEqual({
      newlySelected: 0,
      carriedOverUnchanged: 11,
      updated: 1,
      dropped: 2
    });
  });

  it("leaves the base list fully unchanged when no fetched row matches any catalog item in a non-catalog run", async () => {
    const store = new InMemorySyncStore();
    const baseItems: IpoBundleItem[] = Array.from({ length: 10 }, (_, idx) =>
      makeExistingItem({
        id: `catalog-ipo-${idx}-mainboard`,
        companyName: `Catalog IPO ${idx} Ltd`,
        normalizedKey: `catalog ipo ${idx}`,
        openDate: istDateOffset(1 + idx),
        closeDate: istDateOffset(3 + idx),
        listingDate: istDateOffset(8 + idx)
      })
    );

    store.bundle = {
      version: 1,
      updatedAt: "ORIGINAL_TS",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["chittorgarh_list"],
      sourcesFailed: [],
      ipos: baseItems
    };

    const loggedLines: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "gmp",
      nowMs: NOW_MS,
      log: (line) => loggedLines.push(line),
      fetchSources: async () => [
        {
          sourceName: "ipowatch_gmp",
          kind: "gmp",
          ok: true,
          ipoRecords: [
            { companyName: "Unmatched One Ltd", boardType: "MAINBOARD", source: "ipowatch_gmp", gmpRupees: 20, gmpUpdatedAtMs: NOW_MS },
            { companyName: "Unmatched Two Ltd", boardType: "SME", source: "ipowatch_gmp", gmpRupees: 35, gmpUpdatedAtMs: NOW_MS }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(false);
    expect(summary.skippedUnchanged).toBe(true);
    expect(summary.abortedByDataLossGuard).toBe(false);
    expect(store.bundleWrites).toBe(0);
    expect(store.bundle.updatedAt).toBe("ORIGINAL_TS");
    expect(store.bundle.ipos).toEqual(baseItems);
    expect(summary.selectionStats?.droppedByReason.noCatalogMatch).toBe(2);
    expect(summary.selectionStats?.source).toEqual({
      newlySelected: 0,
      carriedOverUnchanged: 10,
      updated: 0,
      dropped: 2
    });
  });

  it("data-loss guard blocks writes that shrink ipos by more than 50% or produce an empty array, logging to ipo_live_meta/sync without touching ipo_live_bundle/current", async () => {
    const store = new InMemorySyncStore();
    const existing10: IpoBundleItem[] = Array.from({ length: 10 }, (_, idx) =>
      makeExistingItem({
        id: `existing-${idx}-mainboard`,
        companyName: `Existing ${idx} Ltd`,
        normalizedKey: `existing ${idx}`,
        openDate: istDateOffset(0),
        closeDate: istDateOffset(2),
        listingDate: istDateOffset(6)
      })
    );

    store.bundle = {
      version: 1,
      updatedAt: "SAFE_BUNDLE",
      lastSuccessAt: new Date(NOW_MS - 3_600_000).toISOString(),
      sourcesOk: ["nse_current"],
      sourcesFailed: [],
      ipos: existing10
    };
    store.meta = {
      updatedAt: "PREV_META",
      lastRunMode: "catalog",
      sourcesOk: ["nse_current"],
      sourcesFailed: [],
      lastCatalogSyncAtMs: NOW_MS - 7_200_000,
      lastBundleHash: computeIposHash(existing10)
    };

    // Case 1: 10 -> 4 items (< 50%) MUST be aborted
    const shrinkLogs: string[] = [];
    const shrinkSummary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => shrinkLogs.push(line),
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: Array.from({ length: 4 }, (_, idx) => ({
            companyName: `Existing ${idx} Ltd`,
            boardType: "MAINBOARD" as const,
            source: "nse_current",
            isAuthoritative: true,
            openDate: istDateOffset(0),
            closeDate: istDateOffset(2),
            listingDate: istDateOffset(6),
            priceLow: 100,
            priceHigh: 110,
            lotSize: 100
          })),
          subscriptionRecords: []
        }
      ]
    });

    expect(shrinkSummary.abortedByDataLossGuard).toBe(true);
    expect(shrinkSummary.wroteBundle).toBe(false);
    expect(store.bundleWrites).toBe(0);
    expect(store.bundle.updatedAt).toBe("SAFE_BUNDLE");
    expect(store.bundle.ipos).toHaveLength(10);
    expect(store.meta?.lastEvent).toBe("sync_aborted_data_loss_guard");
    expect(store.meta?.lastDataLossGuard).toEqual({
      event: "sync_aborted_data_loss_guard",
      existingCount: 10,
      newCount: 4,
      atMs: NOW_MS
    });
    expect(store.meta?.lastCatalogSyncAtMs).toBe(NOW_MS - 7_200_000); // preserved so next run can retry
    const guardLog = shrinkLogs.map((l) => JSON.parse(l)).find((o) => o.event === "sync_aborted_data_loss_guard");
    expect(guardLog).toMatchObject({
      event: "sync_aborted_data_loss_guard",
      existingCount: 10,
      newCount: 4
    });

    // Case 2: 10 -> 0 items (empty) MUST be aborted
    const emptySummary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Ancient Listed Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(-60),
              closeDate: istDateOffset(-58),
              listingDate: istDateOffset(-50)
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(emptySummary.abortedByDataLossGuard).toBe(true);
    expect(emptySummary.wroteBundle).toBe(false);
    expect(store.bundleWrites).toBe(0);
    expect(store.bundle.ipos).toHaveLength(10);
    expect(store.meta?.lastDataLossGuard).toEqual({
      event: "sync_aborted_data_loss_guard",
      existingCount: 10,
      newCount: 0,
      atMs: NOW_MS
    });

    // Case 3: 10 -> 5 items (exactly 50%) is ALLOWED
    const okSummary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: Array.from({ length: 5 }, (_, idx) => ({
            companyName: `Existing ${idx} Ltd`,
            boardType: "MAINBOARD" as const,
            source: "nse_current",
            isAuthoritative: true,
            openDate: istDateOffset(0),
            closeDate: istDateOffset(2),
            listingDate: istDateOffset(6),
            priceLow: 100,
            priceHigh: 110,
            lotSize: 100
          })),
          subscriptionRecords: []
        }
      ]
    });

    expect(okSummary.abortedByDataLossGuard).toBe(false);
    expect(okSummary.wroteBundle).toBe(true);
    expect(store.bundleWrites).toBe(1);
    expect(store.bundle.ipos).toHaveLength(5);
  });

  it("patchCatalogWithIncrementalUpdates updates subscription fields on matched LIVE items without modifying dates or price band", () => {
    const base = [
      makeExistingItem({
        id: "live-sub-mainboard",
        companyName: "Live Sub Ltd",
        normalizedKey: "live sub",
        openDate: istDateOffset(-1),
        closeDate: istDateOffset(1),
        priceLow: 300,
        priceHigh: 315,
        qibSubX: 1.0,
        retailSubX: 0.5,
        totalSubX: 0.8
      })
    ];

    const { ipos, stats } = patchCatalogWithIncrementalUpdates(
      base,
      [],
      [
        {
          companyName: "Live Sub Limited",
          boardType: "MAINBOARD",
          source: "nse_subscription",
          isAuthoritative: true,
          qibSubX: 12.4,
          retailSubX: 6.2,
          totalSubX: 9.1,
          subUpdatedAtMs: NOW_MS
        }
      ],
      NOW_MS
    );

    expect(ipos).toHaveLength(1);
    expect(ipos[0]).toMatchObject({
      openDate: istDateOffset(-1),
      closeDate: istDateOffset(1),
      priceLow: 300,
      priceHigh: 315,
      qibSubX: 12.4,
      retailSubX: 6.2,
      totalSubX: 9.1,
      subUpdatedAtMs: NOW_MS
    });
    expect(stats.source).toEqual({
      newlySelected: 0,
      carriedOverUnchanged: 0,
      updated: 1,
      dropped: 0
    });
  });

  it("drops oldest listed IPOs first when bundle exceeds byte cap", () => {
    const active = makeExistingItem({
      id: "keep-active-mainboard",
      companyName: "Keep Active Ltd",
      normalizedKey: "keep active",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      listingDate: "02 Dec 2026"
    });
    const oldListed = makeExistingItem({
      id: "old-listed-mainboard",
      companyName: "Old Listed Ltd",
      normalizedKey: "old listed",
      status: "CLOSED",
      openDate: "01 Oct 2026",
      closeDate: "03 Oct 2026",
      listingDate: "08 Oct 2026",
      registrarName: "X".repeat(800)
    });
    const newerListed = makeExistingItem({
      id: "newer-listed-mainboard",
      companyName: "Newer Listed Ltd",
      normalizedKey: "newer listed",
      status: "CLOSED",
      openDate: "15 Nov 2026",
      closeDate: "17 Nov 2026",
      listingDate: "20 Nov 2026",
      registrarName: "Y".repeat(800)
    });

    const trimmed = trimBundleToByteLimit(
      {
        version: 1,
        lastSuccessAt: new Date(NOW_MS).toISOString(),
        sourcesOk: ["chittorgarh_list"],
        sourcesFailed: [],
        ipos: [active, oldListed, newerListed]
      },
      NOW_MS,
      2_500 // artificial small cap to test oldest-listed-first trimming
    );

    expect(trimmed.ipos.some((i) => i.id === "keep-active-mainboard")).toBe(true);
    expect(trimmed.ipos.some((i) => i.id === "newer-listed-mainboard")).toBe(true);
    expect(trimmed.ipos.some((i) => i.id === "old-listed-mainboard")).toBe(false);
  });

  it("skips writing ipo_live_bundle/current when SHA-256 hash of ipos is unchanged and lastSeenAtMs is fresh", async () => {
    const store = new InMemorySyncStore();
    const existingItem = makeExistingItem({
      sources: ["investorgain_gmp"],
      lastSeenAtMs: NOW_MS - 3_600_000 // 1h old (< 12h refresh threshold)
    });
    store.bundle = {
      version: 1,
      updatedAt: "PREV",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["investorgain_gmp"],
      sourcesFailed: [],
      ipos: [existingItem]
    };

    const summary = await runSyncPipeline({
      store,
      runMode: "gmp",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_gmp",
          kind: "gmp",
          ok: true,
          ipoRecords: [
            {
              companyName: "Acme Solar Ltd",
              boardType: "MAINBOARD",
              source: "investorgain_gmp",
              gmpRupees: 45,
              gmpUpdatedAtMs: existingItem.gmpUpdatedAtMs // same timestamp & value
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.skippedUnchanged).toBe(true);
    expect(summary.wroteBundle).toBe(false);
    expect(store.bundleWrites).toBe(0);
    expect(store.metaWrites).toBe(1);
    expect(computeIposHash(store.bundle.ipos)).toBe(store.meta?.lastBundleHash);
  });

  it("writes NOTHING to ipo_live_bundle/current when every source fails, updating only ipo_live_meta/sync", async () => {
    const store = new InMemorySyncStore();
    const originalItem = makeExistingItem();
    store.bundle = {
      version: 1,
      updatedAt: "ORIGINAL",
      lastSuccessAt: "2026-11-27T05:00:00.000Z",
      sourcesOk: ["investorgain_gmp"],
      sourcesFailed: [],
      ipos: [originalItem]
    };

    const summary = await runSyncPipeline({
      store,
      runMode: "gmp",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_gmp",
          kind: "gmp",
          ok: false,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "HTTP 503"
        },
        {
          sourceName: "ipowatch_gmp",
          kind: "gmp",
          ok: false,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Timeout"
        }
      ]
    });

    expect(summary.allSourcesFailed).toBe(true);
    expect(summary.wroteBundle).toBe(false);
    expect(store.bundleWrites).toBe(0);
    expect(store.bundle.updatedAt).toBe("ORIGINAL");
    expect(store.metaWrites).toBe(1);
    expect(store.meta?.sourcesFailed).toEqual(["investorgain_gmp", "ipowatch_gmp"]);
    expect(store.meta?.lastError).toContain("HTTP 503");
  });

  it("evaluates IST schedule helpers for RUN_MODE=all accurately", () => {
    const friMidday = istDateToUtcMs(2026, 11, 27)! + 11.5 * 60 * 60 * 1000;
    const friMorning = istDateToUtcMs(2026, 11, 27)! + 9.5 * 60 * 60 * 1000;
    const satMidday = istDateToUtcMs(2026, 11, 28)! + 12 * 60 * 60 * 1000;

    expect(isSubscriptionWindowIst(friMidday)).toBe(true);
    expect(isSubscriptionWindowIst(friMorning)).toBe(false);
    expect(isSubscriptionWindowIst(satMidday)).toBe(false);

    expect(shouldRunCatalogInAllMode(undefined, friMidday)).toBe(true);
    expect(shouldRunCatalogInAllMode(friMidday - 30 * 60 * 1000, friMidday)).toBe(false);
    expect(shouldRunCatalogInAllMode(friMidday - 61 * 60 * 1000, friMidday)).toBe(true);
  });
});

describe("Catalog trigger rules, lastCatalogRunAt persistence, RUN_MODE env, and sourceErrors diagnostics", () => {
  it("evaluates every catalog trigger rule and logs the exact catalogReason", () => {
    const freshTs = NOW_MS - 15 * 60 * 1000; // 15 min ago (< 60 min)
    const staleTs = NOW_MS - CATALOG_STALE_WINDOW_MS - 1_000; // > 60 min ago

    // 1. RUN_MODE === "catalog" -> always runs catalog
    expect(
      resolvePhasesForRun("catalog", freshTs, NOW_MS, {
        isManualDispatch: false,
        storedIpoCount: 15
      })
    ).toMatchObject({
      runCatalog: true,
      runGmp: false,
      runSubscription: false,
      catalogReason: "run_mode_catalog"
    });

    // 2. Manual workflow_dispatch with RUN_MODE === "all" -> always runs catalog even when bundle >= 8 and fresh
    expect(
      resolvePhasesForRun("all", freshTs, NOW_MS, {
        isManualDispatch: true,
        storedIpoCount: 15
      })
    ).toMatchObject({
      runCatalog: true,
      runGmp: true,
      catalogReason: "manual_workflow_dispatch"
    });

    // 3. lastCatalogRunAt missing -> runs catalog
    expect(
      resolvePhasesForRun("all", undefined, NOW_MS, {
        isManualDispatch: false,
        storedIpoCount: 15
      })
    ).toMatchObject({
      runCatalog: true,
      catalogReason: "last_catalog_missing"
    });

    // 4. lastCatalogRunAt older than 60 minutes -> runs catalog
    expect(
      resolvePhasesForRun("all", staleTs, NOW_MS, {
        isManualDispatch: false,
        storedIpoCount: 15
      })
    ).toMatchObject({
      runCatalog: true,
      catalogReason: "last_catalog_stale"
    });

    // 5. Stored bundle has fewer than 8 IPOs -> runs catalog even if lastCatalogRunAt is 15 min ago
    expect(
      resolvePhasesForRun("all", freshTs, NOW_MS, {
        isManualDispatch: false,
        storedIpoCount: MIN_STORED_IPOS_FOR_CATALOG - 1 // 7 < 8
      })
    ).toMatchObject({
      runCatalog: true,
      catalogReason: "bundle_below_min_ipos"
    });
    expect(
      resolvePhasesForRun("all", freshTs, NOW_MS, {
        isManualDispatch: false,
        storedIpoCount: 2 // exact production bug scenario
      })
    ).toMatchObject({
      runCatalog: true,
      catalogReason: "bundle_below_min_ipos"
    });

    // 6. Scheduled "all" run with >= 8 IPOs and fresh lastCatalogRunAt -> skips catalog
    expect(
      resolvePhasesForRun("all", freshTs, NOW_MS, {
        isManualDispatch: false,
        storedIpoCount: MIN_STORED_IPOS_FOR_CATALOG // 8
      })
    ).toMatchObject({
      runCatalog: false,
      runGmp: true,
      catalogReason: "skipped_recent_catalog"
    });

    // 7. Explicit gmp / subscription mode skips catalog
    expect(
      resolvePhasesForRun("gmp", undefined, NOW_MS, {
        isManualDispatch: true,
        storedIpoCount: 2
      })
    ).toMatchObject({
      runCatalog: false,
      runGmp: true,
      runSubscription: false,
      catalogReason: "skipped_non_catalog_mode"
    });
    expect(
      resolvePhasesForRun("subscription", undefined, NOW_MS, {
        isManualDispatch: true,
        storedIpoCount: 2
      })
    ).toMatchObject({
      runCatalog: false,
      runGmp: false,
      runSubscription: true,
      catalogReason: "skipped_non_catalog_mode"
    });
  });

  it("forces catalog refill in pipeline when stored bundle has only 2 IPOs even if lastCatalogRunAt is 10 minutes old", async () => {
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["investorgain_gmp"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "tiny-0-mainboard",
          companyName: "Tiny 0 Ltd",
          normalizedKey: "tiny 0",
          openDate: istDateOffset(-1),
          closeDate: istDateOffset(1),
          listingDate: istDateOffset(5)
        }),
        makeExistingItem({
          id: "tiny-1-mainboard",
          companyName: "Tiny 1 Ltd",
          normalizedKey: "tiny 1",
          openDate: istDateOffset(1),
          closeDate: istDateOffset(3),
          listingDate: istDateOffset(7)
        })
      ]
    };
    store.meta = {
      updatedAt: "OLD",
      lastRunMode: "all",
      sourcesOk: ["investorgain_gmp"],
      sourcesFailed: [],
      // Simulated Firestore Timestamp object 10 minutes ago
      lastCatalogRunAt: { toMillis: () => NOW_MS - 10 * 60 * 1000 }
    };

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "all",
      isManualDispatch: false,
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async (phases) => {
        expect(phases.runCatalog).toBe(true);
        return [
          {
            sourceName: "nse_current",
            kind: "catalog",
            ok: true,
            ipoRecords: Array.from({ length: 10 }, (_, idx) => ({
              companyName: `Refilled Corp ${idx} Ltd`,
              boardType: "MAINBOARD" as const,
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(idx),
              closeDate: istDateOffset(idx + 2),
              listingDate: istDateOffset(idx + 6),
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
            })),
            subscriptionRecords: []
          }
        ];
      }
    });

    expect(summary.phases.runCatalog).toBe(true);
    expect(summary.catalogReason).toBe("bundle_below_min_ipos");
    expect(summary.wroteBundle).toBe(true);
    expect(store.bundle?.ipos).toHaveLength(10);
    expect(parseTimestampMs(store.meta?.lastCatalogRunAt)).toBe(NOW_MS);
    expect(store.meta?.lastCatalogReason).toBe("bundle_below_min_ipos");

    const logEntry = logs.map((l) => JSON.parse(l)).find((o) => o.event === "ipo_selection");
    expect(logEntry.catalogReason).toBe("bundle_below_min_ipos");
  });

  it("stores lastCatalogRunAt in ipo_live_meta/sync after a catalog run completes EVEN when bundle data is unchanged", async () => {
    const store = new InMemorySyncStore();
    const existingItem = makeExistingItem({
      id: "steady-solar-mainboard",
      companyName: "Steady Solar Ltd",
      normalizedKey: "steady solar",
      openDate: istDateOffset(-1),
      closeDate: istDateOffset(1),
      allotmentDate: "",
      listingDate: istDateOffset(5),
      priceLow: 200,
      priceHigh: 210,
      lotSize: 70,
      issueSizeCr: 0,
      gmpRupees: 0,
      gmpUpdatedAtMs: 0,
      qibSubX: 0,
      bNiiSubX: 0,
      sNiiSubX: 0,
      retailSubX: 0,
      employeeSubX: 0,
      totalSubX: 0,
      subUpdatedAtMs: 0,
      registrarName: "",
      registrarUrl: "",
      sources: ["nse_current"],
      lastSeenAtMs: NOW_MS - 30 * 60 * 1000 // < 12h refresh threshold
    });

    store.bundle = {
      version: 1,
      updatedAt: "PREV",
      lastSuccessAt: new Date(NOW_MS - 30 * 60 * 1000).toISOString(),
      sourcesOk: ["nse_current"],
      sourcesFailed: [],
      ipos: [existingItem]
    };
    store.meta = {
      updatedAt: "PREV",
      lastRunMode: "catalog",
      sourcesOk: ["nse_current"],
      sourcesFailed: [],
      lastCatalogRunAt: new Date(NOW_MS - 90 * 60 * 1000),
      lastCatalogSyncAtMs: NOW_MS - 90 * 60 * 1000
    };

    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      isManualDispatch: false,
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async (phases) => {
        expect(phases.runCatalog).toBe(true);
        return [
          {
            sourceName: "nse_current",
            kind: "catalog",
            ok: true,
            ipoRecords: [
              {
                companyName: "Steady Solar Ltd",
                boardType: "MAINBOARD",
                source: "nse_current",
                isAuthoritative: true,
                openDate: istDateOffset(-1),
                closeDate: istDateOffset(1),
                listingDate: istDateOffset(5),
                priceLow: 200,
                priceHigh: 210,
                lotSize: 70
              }
            ],
            subscriptionRecords: []
          }
        ];
      }
    });

    expect(summary.wroteBundle).toBe(false);
    expect(summary.skippedUnchanged).toBe(true);
    expect(store.bundleWrites).toBe(0);
    expect(store.metaWrites).toBe(1);
    expect(store.meta?.lastCatalogRunAt).toBeInstanceOf(Date);
    expect(parseTimestampMs(store.meta?.lastCatalogRunAt)).toBe(NOW_MS);
    expect(store.meta?.lastCatalogSyncAtMs).toBe(NOW_MS);
    expect(store.meta?.lastCatalogReason).toBe("run_mode_catalog");
  });

  it("reads RUN_MODE and GITHUB_EVENT_NAME from process.env when not passed explicitly", async () => {
    expect(parseRunMode(undefined)).toBe("all");
    expect(parseRunMode("CATALOG")).toBe("catalog");
    expect(parseRunMode("gmp")).toBe("gmp");
    expect(parseRunMode("subscription")).toBe("subscription");
    expect(parseRunMode("unknown")).toBe("all");

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "OLD",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["nse_current"],
      sourcesFailed: [],
      ipos: Array.from({ length: 10 }, (_, idx) =>
        makeExistingItem({
          id: `env-ipo-${idx}-mainboard`,
          companyName: `Env IPO ${idx} Ltd`,
          normalizedKey: `env ipo ${idx}`,
          openDate: istDateOffset(idx),
          closeDate: istDateOffset(idx + 2),
          listingDate: istDateOffset(idx + 6)
        })
      )
    };
    store.meta = {
      updatedAt: "OLD",
      lastRunMode: "all",
      sourcesOk: ["nse_current"],
      sourcesFailed: [],
      lastCatalogRunAt: new Date(NOW_MS - 5 * 60 * 1000) // only 5 min ago
    };

    // Simulate manual workflow_dispatch with RUN_MODE=all via env
    process.env.RUN_MODE = "all";
    process.env.GITHUB_EVENT_NAME = "workflow_dispatch";

    const manualSummary = await runSyncPipeline({
      store,
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async (phases) => {
        expect(phases.runCatalog).toBe(true);
        return [
          {
            sourceName: "nse_current",
            kind: "catalog",
            ok: true,
            ipoRecords: Array.from({ length: 10 }, (_, idx) => ({
              companyName: `Env IPO ${idx} Ltd`,
              boardType: "MAINBOARD" as const,
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(idx),
              closeDate: istDateOffset(idx + 2),
              listingDate: istDateOffset(idx + 6),
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
            })),
            subscriptionRecords: []
          }
        ];
      }
    });

    expect(manualSummary.runMode).toBe("all");
    expect(manualSummary.phases.runCatalog).toBe(true);
    expect(manualSummary.catalogReason).toBe("manual_workflow_dispatch");

    // Simulate RUN_MODE=catalog via env
    process.env.RUN_MODE = "catalog";
    process.env.GITHUB_EVENT_NAME = "schedule";

    const catalogOnlySummary = await runSyncPipeline({
      store,
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async (phases) => {
        expect(phases).toEqual({
          runCatalog: true,
          runGmp: false,
          runSubscription: false
        });
        return [
          {
            sourceName: "nse_current",
            kind: "catalog",
            ok: true,
            ipoRecords: Array.from({ length: 10 }, (_, idx) => ({
              companyName: `Env IPO ${idx} Ltd`,
              boardType: "MAINBOARD" as const,
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(idx),
              closeDate: istDateOffset(idx + 2),
              listingDate: istDateOffset(idx + 6),
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
            })),
            subscriptionRecords: []
          }
        ];
      }
    });

    expect(catalogOnlySummary.runMode).toBe("catalog");
    expect(catalogOnlySummary.catalogReason).toBe("run_mode_catalog");
  });

  it("writes sanitized per-source diagnostics (sourceErrors) to ipo_live_meta/sync without HTML or secrets", async () => {
    // Unit-check sanitizer against raw HTML / secrets
    expect(
      formatSourceDiagnostic({
        sourceName: "chittorgarh_list",
        kind: "catalog",
        ok: false,
        ipoRecords: [],
        subscriptionRecords: [],
        error: "<html><body>Forbidden bearer=super_secret_token_123</body></html>"
      })
    ).not.toMatch(/<html|super_secret_token_123/i);

    const store = new InMemorySyncStore();
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      isManualDispatch: false,
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "chittorgarh_list",
          kind: "catalog",
          ok: false,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "HTTP 403"
        },
        {
          sourceName: "chittorgarh_upcoming",
          kind: "catalog",
          ok: false,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "HTTP 429"
        },
        {
          sourceName: "ipowatch_upcoming",
          kind: "catalog",
          ok: false,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "The operation was aborted due to timeout"
        },
        {
          sourceName: "investorgain_listed",
          kind: "catalog",
          ok: false,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "Parsed 0 valid rows from InvestorGain JSON"
        },
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Diagnostic Solar Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(0),
              closeDate: istDateOffset(2),
              listingDate: istDateOffset(6),
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
            },
            {
              companyName: "Diagnostic Wind Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: istDateOffset(1),
              closeDate: istDateOffset(3),
              listingDate: istDateOffset(7),
              priceLow: 150,
              priceHigh: 160,
              lotSize: 80
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const expectedDiagnostics = {
      chittorgarh_list: "HTTP 403",
      chittorgarh_upcoming: "HTTP 429",
      investorgain_listed: "0 rows parsed",
      ipowatch_upcoming: "timeout",
      nse_current: "ok (2 rows)"
    };

    expect(summary.sourceErrors).toEqual(expectedDiagnostics);
    expect(store.meta?.sourceErrors).toEqual(expectedDiagnostics);
  });
});

describe("InvestorGain primary subscription merge, NSE >10% conflict, and summary logging", () => {
  it("prefers NSE over InvestorGain, logs merge_conflict only when differing by >10%, never overwrites non-zero with 0/null, and stores InvestorGain subUpdatedAtMs", async () => {
    const parsedIgTs = istDateToUtcMs(2026, 11, 27)! + (17 * 60 + 55) * 60 * 1000;
    const baseFoodlink = makeExistingItem({
      id: "foodlink-f-b-holdings-mainboard",
      companyName: "Foodlink F&B Holdings Ltd",
      normalizedKey: "foodlink f b holdings",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: istDateOffset(0),
      closeDate: istDateOffset(3), // 30 Nov 2026 -> LIVE on 29 Nov 2026
      listingDate: istDateOffset(6),
      qibSubX: 2.5,
      bNiiSubX: 0,
      sNiiSubX: 0,
      niiSubX: 0,
      retailSubX: 0,
      totalSubX: 0,
      subUpdatedAtMs: 0,
      nseSymbol: "FOODLINK"
    });
    const baseAirpro = makeExistingItem({
      id: "airpro-technology-sme",
      companyName: "Airpro Technology Ltd",
      normalizedKey: "airpro technology",
      boardType: "SME",
      status: "LIVE",
      openDate: istDateOffset(0),
      closeDate: istDateOffset(4), // 01 Dec 2026 -> LIVE on 29 Nov 2026
      listingDate: istDateOffset(7),
      qibSubX: 0,
      bNiiSubX: 0,
      sNiiSubX: 0,
      niiSubX: 0,
      retailSubX: 0,
      totalSubX: 0,
      subUpdatedAtMs: 0
    });

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "SERVER_TIMESTAMP",
      lastSuccessAt: new Date(NOW_MS - 1_800_000).toISOString(),
      sourcesOk: ["investorgain_gmp_html"],
      sourcesFailed: [],
      ipos: [baseFoodlink, baseAirpro]
    };

    const logs: string[] = [];
    let capturedLiveSymbols: Array<{ symbol: string; companyName: string }> = [];

    // Run in "subscription" mode on Sunday night (must still run regardless of day/time)
    const sundayNightIst = istDateToUtcMs(2026, 11, 29)! + 22 * 60 * 60 * 1000;
    const summary = await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: sundayNightIst,
      log: (line) => logs.push(line),
      fetchSources: async (phases, context) => {
        expect(phases).toEqual({
          runCatalog: false,
          runGmp: false,
          runSubscription: true
        });
        capturedLiveSymbols = context?.liveNseSymbols ?? [];
        return [
          {
            sourceName: "investorgain_subscription",
            kind: "subscription",
            ok: true,
            ipoRecords: [],
            subscriptionRecords: [
              {
                companyName: "Foodlink F&B Holdings",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                totalSubX: 1.49,
                qibSubX: 0, // must NOT overwrite existing 2.5
                sNiiSubX: 1.0,
                bNiiSubX: 0.61,
                niiSubX: 0.74,
                retailSubX: 4.09,
                subUpdatedAtMs: parsedIgTs
              },
              {
                companyName: "Airpro Technology",
                boardType: "SME",
                source: "investorgain_subscription",
                totalSubX: 0.8,
                subUpdatedAtMs: parsedIgTs
              },
              {
                companyName: "Unmatched Mystery IPO",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                totalSubX: 5.5,
                subUpdatedAtMs: parsedIgTs
              }
            ]
          },
          {
            sourceName: "nse_subscription",
            kind: "subscription",
            ok: true,
            ipoRecords: [],
            subscriptionRecords: [
              {
                companyName: "Foodlink F&B Holdings Limited",
                boardType: "MAINBOARD",
                source: "nse_subscription",
                isAuthoritative: true,
                nseSymbol: "FOODLINK",
                // Differs from IG 1.49 by +20.8% (>10%) -> prefer NSE 1.80 & log conflict
                totalSubX: 1.8,
                // Differs from IG 4.09 by +2.7% (<=10%) -> prefer NSE 4.20, NO conflict
                retailSubX: 4.2,
                // NSE reports 0 while IG has 0.74 -> must NOT overwrite IG 0.74 with 0
                niiSubX: 0,
                subUpdatedAtMs: parsedIgTs
              }
            ]
          }
        ];
      }
    });

    expect(summary.wroteBundle).toBe(true);
    expect(capturedLiveSymbols).toEqual([
      { symbol: "FOODLINK", companyName: "Foodlink F&B Holdings Ltd" }
    ]);

    const foodlink = store.bundle!.ipos.find((i) => i.id === "foodlink-f-b-holdings-mainboard")!;
    expect(foodlink.totalSubX).toBe(1.8); // NSE preferred
    expect(foodlink.retailSubX).toBe(4.2); // NSE preferred (<=10% diff, no conflict)
    expect(foodlink.qibSubX).toBe(2.5); // Existing 2.5 never overwritten with 0
    expect(foodlink.sNiiSubX).toBe(1.0); // From InvestorGain
    expect(foodlink.bNiiSubX).toBe(0.61); // From InvestorGain
    expect(foodlink.niiSubX).toBe(0.74); // From InvestorGain (not overwritten by NSE 0)
    expect(foodlink.subUpdatedAtMs).toBe(parsedIgTs); // Parsed timestamp, not sundayNightIst

    const airpro = store.bundle!.ipos.find((i) => i.id === "airpro-technology-sme")!;
    expect(airpro.totalSubX).toBe(0.8);
    expect(airpro.subUpdatedAtMs).toBe(parsedIgTs);

    // Unmatched row recorded under droppedByReason.noCatalogMatch
    expect(summary.selectionStats?.droppedByReason.noCatalogMatch).toBe(1);

    // Exactly ONE merge_conflict logged (totalSubX >10% diff; retailSubX <=10% diff does NOT log)
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const conflictLogs = parsedLogs.filter((l) => l.event === "merge_conflict");
    expect(conflictLogs).toHaveLength(1);
    expect(conflictLogs[0]).toMatchObject({
      event: "merge_conflict",
      field: "totalSubX",
      chosen: "1.8",
      chosenSource: "nse_subscription"
    });

    // Per-run subscription_summary log has rowsParsed, rowsMatched, and all 6 coverage counts
    const subSummaryLog = parsedLogs.find((l) => l.event === "subscription_summary");
    expect(subSummaryLog).toEqual({
      event: "subscription_summary",
      runMode: "subscription",
      runSubscription: true,
      rowsParsed: 4,
      rowsMatched: 3,
      coverage: {
        totalSubX: 2,
        qibSubX: 1,
        sNiiSubX: 1,
        bNiiSubX: 1,
        niiSubX: 1,
        retailSubX: 1
      }
    });
  });

  it("runs subscription in 'all' mode on weekdays 10:00-18:00 IST and skips outside that window, while 'subscription' mode always runs", () => {
    // Weekday 10:00 IST (Mon 30 Nov 2026 10:00 IST) -> true
    const mon1000 = istDateToUtcMs(2026, 11, 30)! + 10 * 60 * 60 * 1000;
    expect(resolvePhasesForRun("all", mon1000 - 10 * 60_000, mon1000, { storedIpoCount: 15 }).runSubscription).toBe(true);

    // Weekday 18:00 IST -> true
    const mon1800 = istDateToUtcMs(2026, 11, 30)! + 18 * 60 * 60 * 1000;
    expect(resolvePhasesForRun("all", mon1800 - 10 * 60_000, mon1800, { storedIpoCount: 15 }).runSubscription).toBe(true);

    // Weekday 09:59 IST -> false in "all" mode, true in "subscription" mode
    const mon0959 = istDateToUtcMs(2026, 11, 30)! + (9 * 60 + 59) * 60 * 1000;
    expect(resolvePhasesForRun("all", mon0959 - 10 * 60_000, mon0959, { storedIpoCount: 15 }).runSubscription).toBe(false);
    expect(resolvePhasesForRun("subscription", mon0959 - 10 * 60_000, mon0959, { storedIpoCount: 15 }).runSubscription).toBe(true);

    // Sunday 14:00 IST -> false in "all" mode, true in "subscription" mode
    const sun1400 = istDateToUtcMs(2026, 11, 29)! + 14 * 60 * 60 * 1000;
    expect(resolvePhasesForRun("all", sun1400 - 10 * 60_000, sun1400, { storedIpoCount: 15 }).runSubscription).toBe(false);
    expect(resolvePhasesForRun("subscription", sun1400 - 10 * 60_000, sun1400, { storedIpoCount: 15 }).runSubscription).toBe(true);
  });

  it("probes GET /api/ipo-bid-details?symbol=<SYMBOL> for LIVE NSE IPOs and logs HTTP status and category names", async () => {
    const requestedUrls: string[] = [];
    const logs: string[] = [];

    const stubClient = {
      fetchNseJson: async (url: string) => {
        requestedUrls.push(url);
        return {
          ok: true,
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            dataList: [
              { category: "Qualified Institutional Buyers (QIBs)", noOfTime: "1.00" },
              { category: "Non Institutional Investors", noOfTime: "0.74" },
              { category: "Retail Individual Investors (RIIs)", noOfTime: "4.09" }
            ]
          })
        };
      }
    } as unknown as PoliteHttpClient;

    await probeNseBidDetailsForLiveIpos(
      stubClient,
      [
        { symbol: "FOODLINK", companyName: "Foodlink F&B Holdings Ltd" },
        { symbol: "foodlink", companyName: "Foodlink F&B Holdings Ltd" } // duplicate must be deduped
      ],
      (line) => logs.push(line)
    );

    expect(requestedUrls).toEqual([
      "https://www.nseindia.com/api/ipo-bid-details?symbol=FOODLINK"
    ]);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toEqual({
      event: "nse_bid_details_probe",
      symbol: "FOODLINK",
      companyName: "Foodlink F&B Holdings Ltd",
      httpStatus: 200,
      ok: true,
      categories: [
        "Qualified Institutional Buyers (QIBs)",
        "Non Institutional Investors",
        "Retail Individual Investors (RIIs)"
      ]
    });
  });
});

describe("Board type trust, real price band, total issue size, and stale-value correction rules", () => {
  it("Matangi Rubber: merges IPOWatch upcoming (SME label, band 163-172, lot 87, open 01 Dec 2026) + InvestorGain & IPOWatch GMP (MAINBOARD, single price 172) into ONE MAINBOARD record with band 163-172 and lot 87", () => {
    const res = mergeIpoCatalogWithStats(
      [],
      [
        // Record A: IPOWatch upcoming mislabelled as SME, but carries real band 163-172 and lot 87
        {
          companyName: "Matangi Rubber",
          boardType: "SME",
          source: "ipowatch_upcoming",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceLow: 163,
          priceHigh: 172,
          lotSize: 87
        },
        // Record B1: InvestorGain MAINBOARD badge, single price 172 (priceLow undefined)
        {
          companyName: "Matangi Rubber Ltd",
          boardType: "MAINBOARD",
          boardTypeConfidence: "badge",
          source: "investorgain_gmp_html",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceHigh: 172,
          gmpRupees: 15,
          gmpUpdatedAtMs: NOW_MS
        },
        // Record B2: IPOWatch GMP TYPE=Mainboard, single price 172
        {
          companyName: "Matangi Rubber",
          boardType: "MAINBOARD",
          boardTypeConfidence: "explicit",
          source: "ipowatch_gmp",
          priceHigh: 172,
          gmpRupees: 16,
          gmpUpdatedAtMs: NOW_MS + 1_000
        }
      ],
      [],
      NOW_MS
    );

    expect(res.ipos).toHaveLength(1);
    expect(res.ipos[0]).toMatchObject({
      id: "matangi-rubber-mainboard",
      boardType: "MAINBOARD",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87,
      gmpRupees: 16
    });
    // No priceBandIncomplete because a real band (163-172) existed
    expect(res.priceBandIncomplete).toHaveLength(0);
    // boardTypeConflict logged with disagreeing sources
    expect(res.boardTypeConflicts).toHaveLength(1);
    expect(res.boardTypeConflicts[0].chosen).toBe("MAINBOARD");
    expect(res.boardTypeConflicts[0].candidates.some((c) => c.source === "ipowatch_upcoming" && c.boardType === "SME")).toBe(true);
    expect(res.boardTypeConflicts[0].candidates.some((c) => c.source === "investorgain_gmp_html" && c.boardType === "MAINBOARD")).toBe(true);
  });

  it("Foodlink: NSE 200.05 (fresh-only) + InvestorGain 360.76 (total) resolves issueSizeCr to 360.76 and logs conflict in mergeConflicts", () => {
    const res = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Foodlink F&B Holdings Ltd",
          boardType: "MAINBOARD",
          source: "nse_current",
          isAuthoritative: true,
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026",
          priceLow: 210,
          priceHigh: 222,
          lotSize: 67,
          issueSizeCr: 200.05
        },
        {
          companyName: "Foodlink F&B Holdings",
          boardType: "MAINBOARD",
          source: "investorgain_gmp_html",
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026",
          priceHigh: 222,
          lotSize: 67,
          issueSizeCr: 360.76
        }
      ],
      [],
      NOW_MS
    );

    expect(res.ipos).toHaveLength(1);
    expect(res.ipos[0].issueSizeCr).toBe(360.76);
    const issueConflict = res.conflicts.find((c) => c.field === "issueSizeCr");
    expect(issueConflict).toBeDefined();
    expect(issueConflict).toMatchObject({
      field: "issueSizeCr",
      chosen: "360.76",
      chosenSource: "investorgain_gmp_html"
    });
    expect(issueConflict!.candidates).toEqual([
      { source: "investorgain_gmp_html", value: "360.76" },
      { source: "nse_current", value: "200.05" }
    ]);

    // NSE issue size is still used when no other source provides one
    const nseOnly = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Foodlink F&B Holdings Ltd",
          boardType: "MAINBOARD",
          source: "nse_current",
          isAuthoritative: true,
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026",
          priceLow: 210,
          priceHigh: 222,
          lotSize: 67,
          issueSizeCr: 200.05
        }
      ],
      [],
      NOW_MS
    );
    expect(nseOnly.ipos[0].issueSizeCr).toBe(200.05);
    expect(nseOnly.conflicts.some((c) => c.field === "issueSizeCr")).toBe(false);
  });

  it("single-price-only sources accept priceLow == priceHigh and log priceBandIncomplete, and never replace an existing real band", () => {
    // 1. Only single-price source -> accepted as 172..172 and logs priceBandIncomplete
    const singleOnly = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Single Price Corp",
          boardType: "MAINBOARD",
          source: "investorgain_gmp_html",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceHigh: 172,
          lotSize: 87
        }
      ],
      [],
      NOW_MS
    );
    expect(singleOnly.ipos).toHaveLength(1);
    expect(singleOnly.ipos[0].priceLow).toBe(172);
    expect(singleOnly.ipos[0].priceHigh).toBe(172);
    expect(singleOnly.priceBandIncomplete).toHaveLength(1);
    expect(singleOnly.priceBandIncomplete[0]).toMatchObject({
      id: "single-price-mainboard",
      priceHigh: 172,
      sources: ["investorgain_gmp_html"]
    });

    // 2. Existing stored item already has a real band (163-172) -> single-price 172 MUST NOT overwrite it
    const existingWithBand = makeExistingItem({
      id: "matangi-rubber-mainboard",
      companyName: "Matangi Rubber",
      normalizedKey: "matangi rubber",
      boardType: "MAINBOARD",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87,
      lastSeenAtMs: NOW_MS - 3_600_000
    });
    const preserved = mergeIpoCatalogWithStats(
      [existingWithBand],
      [
        {
          companyName: "Matangi Rubber",
          boardType: "MAINBOARD",
          source: "investorgain_gmp_html",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceHigh: 172
        }
      ],
      [],
      NOW_MS
    );
    expect(preserved.ipos[0].priceLow).toBe(163);
    expect(preserved.ipos[0].priceHigh).toBe(172);
    expect(preserved.priceBandIncomplete).toHaveLength(0);
  });

  it("corrects stored stale priceLow of 172, wrong boardType, and stale issueSizeCr when authoritative/higher-priority data arrives", () => {
    const staleStored = makeExistingItem({
      id: "matangi-rubber-sme",
      companyName: "Matangi Rubber",
      normalizedKey: "matangi rubber",
      boardType: "SME",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      priceLow: 172,
      priceHigh: 172,
      lotSize: 87,
      issueSizeCr: 200.05,
      gmpRupees: 14,
      gmpUpdatedAtMs: NOW_MS - 1_800_000,
      lastSeenAtMs: NOW_MS - 3_600_000
    });

    const corrected = mergeIpoCatalogWithStats(
      [staleStored],
      [
        {
          companyName: "Matangi Rubber",
          boardType: "MAINBOARD",
          boardTypeConfidence: "explicit",
          source: "ipowatch_gmp",
          priceLow: 160,
          priceHigh: 170
        },
        {
          companyName: "Matangi Rubber",
          boardType: "SME",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_upcoming",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceLow: 163,
          priceHigh: 172,
          lotSize: 87
        },
        {
          companyName: "Matangi Rubber",
          boardType: "MAINBOARD",
          boardTypeConfidence: "badge",
          source: "investorgain_gmp_html",
          priceHigh: 172,
          issueSizeCr: 360.76
        }
      ],
      [],
      NOW_MS
    );

    expect(corrected.ipos).toHaveLength(1);
    // Stored priceLow=172 is corrected to real band 163-172 (IPOWatch upcoming > IPOWatch GMP),
    // boardType SME -> MAINBOARD, issueSizeCr 200.05 -> 360.76, while non-fetched GMP 14 is preserved
    expect(corrected.ipos[0]).toMatchObject({
      id: "matangi-rubber-mainboard",
      boardType: "MAINBOARD",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87,
      issueSizeCr: 360.76,
      gmpRupees: 14
    });
  });

  it("weak table-position hint does not override check (c) minimum application in merge", () => {
    const res = mergeIpoCatalogWithStats(
      [],
      [
        // Matangi Rubber: weak hint SME, but 87 * 172 = 14,964 <= 20,000 -> MAINBOARD
        {
          companyName: "Matangi Rubber",
          boardType: "SME",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_upcoming",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceLow: 163,
          priceHigh: 172,
          lotSize: 87
        },
        // Monomark Engineering: weak hint SME, but 225 * 65 = 14,625 <= 20,000 -> MAINBOARD
        {
          companyName: "Monomark Engineering",
          boardType: "SME",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_upcoming",
          openDate: "02 Dec 2026",
          closeDate: "04 Dec 2026",
          priceLow: 60,
          priceHigh: 65,
          lotSize: 225
        },
        // A J Packaging: weak hint MAINBOARD, but 800 * 180 = 144,000 >= 80,000 -> SME
        {
          companyName: "A J Packaging",
          boardType: "MAINBOARD",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_upcoming",
          openDate: "02 Dec 2026",
          closeDate: "04 Dec 2026",
          priceLow: 170,
          priceHigh: 180,
          lotSize: 800
        },
        // Lot 1 (unknown) -> skip check (c), keep weak hint SME
        {
          companyName: "Tiny Lot Hint Ltd",
          boardType: "SME",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_upcoming",
          openDate: "03 Dec 2026",
          closeDate: "05 Dec 2026",
          priceLow: 100,
          priceHigh: 110,
          lotSize: 1
        }
      ],
      [],
      NOW_MS
    );

    expect(res.ipos).toHaveLength(4);
    expect(res.ipos.find((i) => i.companyName === "Matangi Rubber")?.boardType).toBe("MAINBOARD");
    expect(res.ipos.find((i) => i.companyName === "Monomark Engineering")?.boardType).toBe("MAINBOARD");
    expect(res.ipos.find((i) => i.companyName === "A J Packaging")?.boardType).toBe("SME");
    expect(res.ipos.find((i) => i.companyName === "Tiny Lot Hint Ltd")?.boardType).toBe("SME");
  });

  it("emits boardTypeConflict, priceBandIncomplete, and issueSizeCr merge_conflict logs in runSyncPipeline", async () => {
    const store = new InMemorySyncStore();
    const logs: string[] = [];

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "ipowatch_upcoming",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Matangi Rubber",
              boardType: "SME",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_upcoming",
              openDate: "01 Dec 2026",
              closeDate: "03 Dec 2026",
              priceLow: 163,
              priceHigh: 172,
              lotSize: 87
            }
          ],
          subscriptionRecords: []
        },
        {
          sourceName: "investorgain_gmp_html",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Matangi Rubber",
              boardType: "MAINBOARD",
              boardTypeConfidence: "badge",
              source: "investorgain_gmp_html",
              openDate: "01 Dec 2026",
              closeDate: "03 Dec 2026",
              priceHigh: 172,
              issueSizeCr: 360.76
            },
            {
              companyName: "Single Price Only Ltd",
              boardType: "MAINBOARD",
              boardTypeConfidence: "badge",
              source: "investorgain_gmp_html",
              openDate: "02 Dec 2026",
              closeDate: "04 Dec 2026",
              priceHigh: 250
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
              companyName: "Matangi Rubber",
              boardType: "MAINBOARD",
              boardTypeConfidence: "explicit",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "01 Dec 2026",
              closeDate: "03 Dec 2026",
              issueSizeCr: 200.05
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs.some((e) => e.event === "boardTypeConflict" && e.id === "matangi-rubber-mainboard")).toBe(true);
    expect(parsedLogs.some((e) => e.event === "priceBandIncomplete" && e.id === "single-price-only-mainboard")).toBe(true);
    expect(
      parsedLogs.some(
        (e) =>
          e.event === "merge_conflict" &&
          e.field === "issueSizeCr" &&
          e.chosen === "360.76"
      )
    ).toBe(true);
  });
});

