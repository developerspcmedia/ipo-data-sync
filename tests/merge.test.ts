import { afterEach, describe, expect, it } from "vitest";
import {
  DAY_MS,
  formatIstDate,
  isSubscriptionWindowIst,
  istDateToUtcMs,
  parseOrdinalIstTimestampMs,
  shouldRunCatalogInAllMode
} from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  assertNoDuplicatesBeforeWrite,
  cleanAndDedupeBaseList,
  computeIposHash,
  deduplicateBundleItemsWithStats,
  DEFAULT_MAX_IPOS,
  finalizePriceBandsForWrite,
  hasLegacyGmpFields,
  LAST_SEEN_MERGE_WINDOW_MS,
  MAX_UNDATED_PRICE_BAND_IPOS,
  mergeDailySubscriptions,
  mergeIpoCatalog,
  mergeIpoCatalogWithStats,
  parseMaxIpos,
  patchCatalogWithIncrementalUpdates,
  selectRelevantIpos,
  stripLegacyGmpFields,
  trimBundleToByteLimit
} from "../src/merge.js";
import { GeminiFallbackExtractor } from "../src/geminiFallback.js";
import { areSameCompany, parseInvestorGainNameBadge, tokenizeCompanyName } from "../src/normalize.js";
import {
  parseInvestorGainCatalogHtml,
  parseInvestorGainSubscriptionHtmlWithDebug
} from "../src/parsers/htmlTables.js";
import { parseNseBidDetailsPayload, parseNseIpoJson } from "../src/parsers/nse.js";
import { filterValidIpoRecords, filterValidSubscriptionRecords } from "../src/validation.js";
import type { PoliteHttpClient } from "../src/http.js";
import {
  DISABLED_SOURCES,
  fetchAllEnabledSources,
  fetchNseBidDetailsForLiveIpos,
  getRememberedNseSmeSeries,
  IPOWATCH_UPCOMING_MAX_RETRIES,
  IPOWATCH_UPCOMING_TIMEOUT_MS,
  resetRememberedNseSmeSeries
} from "../src/sources.js";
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
    qibSubX: 10.2,
    bNiiSubX: 15.1,
    sNiiSubX: 8.4,
    niiSubX: 11.5,
    retailSubX: 3.9,
    employeeSubX: 1.1,
    totalSubX: 7.8,
    subUpdatedAtMs: NOW_MS - 3_600_000,
    registrarName: "KFin Technologies",
    registrarUrl: "https://ipostatus.kfintech.com/",
    sources: ["investorgain_catalog", "ipowatch_upcoming"],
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
          source: "investorgain_catalog",
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026",
          priceLow: 100,
          priceHigh: 105
        },
        {
          companyName: "Alpha Industries Ltd",
          boardType: "MAINBOARD",
          source: "ipowatch_upcoming",
          lotSize: 135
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
      "investorgain_catalog",
      "ipowatch_upcoming",
      "nse_current"
    ]);
    expect(res.boardTypeConflicts).toHaveLength(1);
    expect(res.boardTypeConflicts[0]).toMatchObject({
      id: "alpha-industries-sme",
      chosen: "SME",
      chosenSource: "nse_current"
    });
  });
});

describe("Field agreement merge rules", () => {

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
        source: "investorgain_catalog_html",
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
      chosenSource: "investorgain_catalog_html"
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
    expect(byId.get("old-closed-mainboard")?.status).toBe("LISTED");
    expect(byId.get("old-closed-mainboard")?.totalSubX).toBeUndefined(); // listed lite drops subscription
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
      overCap: 0,
      overActiveCap: 0,
      overListedCap: 0,
      overUndatedCap: 2,
      noCatalogMatch: 0
    });
    expect(stats.beforeCap).toBe(9); // 1 live + 1 upcoming + 5 undated priced + 1 awaiting + 1 listed
    expect(stats.afterCap).toBe(7); // 2 undated priced trimmed by 3-item undated cap (overUndatedCap, NOT overCap)
    expect(stats.activeCount).toBe(6);
    expect(stats.listedCount).toBe(1);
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

    // Total eligible = 17 active (4 LIVE + 5 awaiting + 8 upcoming) + 7 recently listed = 24
    // With two-group caps (MAX_IPOS_ACTIVE=30, MAX_IPOS_LISTED=16), all 17 active AND all 7 listed are kept.
    const { ipos, stats } = selectRelevantIpos(items, NOW_MS);
    expect(ipos).toHaveLength(24);
    expect(stats.maxIpos).toBe(30);
    expect(stats.maxIposActive).toBe(30);
    expect(stats.maxIposListed).toBe(16);
    expect(stats.beforeCap).toBe(24);
    expect(stats.afterCap).toBe(24);
    expect(stats.activeCount).toBe(17);
    expect(stats.listedCount).toBe(7);
    expect(stats.droppedByReason.overCap).toBe(0);
    expect(stats.droppedByReason.overActiveCap).toBe(0);
    expect(stats.droppedByReason.overListedCap).toBe(0);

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

    // 4. Recently listed group sorted by listingDate descending (newest first)
    expect(ipos.slice(17, 24).map((i) => i.id)).toEqual([
      "recent-listed-day1-mainboard",
      "recent-listed-day2-mainboard",
      "recent-listed-day3-mainboard",
      "recent-listed-day4-mainboard",
      "recent-listed-day5-mainboard",
      "recent-listed-day6-mainboard",
      "recent-listed-day7-mainboard"
    ]);
  });

  it("supports overriding MAX_IPOS via environment variable", () => {
    process.env.MAX_IPOS = "15";
    expect(parseMaxIpos()).toBe(15);
    expect(parseMaxIpos("invalid")).toBe(30);
    expect(parseMaxIpos("0")).toBe(30);

    const items = Array.from({ length: 18 }, (_, idx) =>
      makeExistingItem({
        id: `upcoming-${idx}-mainboard`,
        companyName: `Upcoming ${idx} Ltd`,
        normalizedKey: `upcoming ${idx}`,
        status: "UPCOMING",
        openDate: istDateOffset(1 + (idx % 3)),
        closeDate: istDateOffset(4 + (idx % 3)),
        listingDate: istDateOffset(9)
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

    // Sparse catalog scrape (simulating another catalog source temporarily failing)
    const sparseScrape: RawIpoRecord[] = [
      {
        companyName: "Acme Solar Ltd",
        boardType: "MAINBOARD",
        source: "investorgain_catalog",
        listingDate: "02 Dec 2026"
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
      registrarUrl: "https://ipostatus.kfintech.com/",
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
              lotSize: 70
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
              source: "investorgain_subscription",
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
      disabledSources: [...DISABLED_SOURCES],
      maxIpos: 20,
      maxIposActive: 20,
      maxIposListed: 16,
      beforeCap: 2,
      afterCap: 2,
      activeBeforeCap: 2,
      listedBeforeCap: 0,
      activeCount: 2,
      listedCount: 0,
      byStatus: { LIVE: 1, PRE_APPLY: 0, UPCOMING: 1, CLOSED: 0, LISTED: 0 },
      byBoardType: { MAINBOARD: 1, SME: 1 },
      droppedByReason: {
        tooOld: 1,
        tooFarFuture: 0,
        noDates: 0,
        placeholder: 0,
        withdrawn: 0,
        overCap: 0,
        overActiveCap: 0,
        overListedCap: 0,
        overUndatedCap: 0,
        noCatalogMatch: 0
      },
      fieldCoverage: {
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

  it("subscription-only run (runCatalog: false) never shrinks the base list, patches ONLY subscription on matched items, and drops unmatched under noCatalogMatch", async () => {
    const store = new InMemorySyncStore();
    // Base list of 12 IPOs, including an undated item and an old listed item to prove
    // noDates / tooOld / overCap filters are NOT re-run during non-catalog runs.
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
        qibSubX: 1.2,
        bNiiSubX: 0,
        sNiiSubX: 0,
        niiSubX: 0,
        retailSubX: 1.8,
        employeeSubX: 0,
        totalSubX: 1.5,
        subUpdatedAtMs: NOW_MS - 3_600_000,
        sources: ["investorgain_catalog"]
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
        totalSubX: 0,
        subUpdatedAtMs: 0,
        sources: ["investorgain_catalog"]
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
      // Older listed item (already stored in lite shape; would be dropped by tooOld if full selection ran)
      {
        id: "old-listed-base-mainboard",
        companyName: "Old Listed Base Ltd",
        boardType: "MAINBOARD",
        status: "LISTED",
        listingDate: istDateOffset(-20),
        priceHigh: 110,
        sources: ["investorgain_catalog"]
      } as unknown as IpoBundleItem,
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
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: baseItems
    };
    store.meta = {
      updatedAt: "EXISTING",
      lastRunMode: "all",
      sourcesOk: ["investorgain_catalog"],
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
        expect(phases.runSubscription).toBe(true);
        return [
          {
            sourceName: "investorgain_subscription",
            kind: "subscription",
            ok: true,
            ipoRecords: [],
            subscriptionRecords: [
              {
                companyName: "Alpha Solar Limited IPO",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                qibSubX: 5.5,
                retailSubX: 3.2,
                totalSubX: 4.8,
                subUpdatedAtMs: NOW_MS
              },
              // Same company name as Beta SME but wrong boardType -> must NOT match (noCatalogMatch)
              {
                companyName: "Beta SME Ltd",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                totalSubX: 2.1,
                subUpdatedAtMs: NOW_MS
              },
              // Brand-new company not in base list -> must NOT be added (noCatalogMatch)
              {
                companyName: "Unknown Startup Ltd",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                totalSubX: 1.9,
                subUpdatedAtMs: NOW_MS
              }
            ]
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

    // Alpha Solar had ONLY subscription updated; dates, status, and price band untouched
    const alpha = store.bundle!.ipos.find((i) => i.id === "alpha-solar-mainboard")!;
    expect(alpha.totalSubX).toBe(4.8);
    expect(alpha.qibSubX).toBe(5.5);
    expect(alpha.subUpdatedAtMs).toBe(NOW_MS);
    expect(alpha.openDate).toBe(istDateOffset(-1));
    expect(alpha.closeDate).toBe(istDateOffset(1));
    expect(alpha.status).toBe("LIVE");
    expect(alpha.priceLow).toBe(200);
    expect(alpha.priceHigh).toBe(210);

    // Beta SME remained untouched because incoming record had boardType MAINBOARD
    const beta = store.bundle!.ipos.find((i) => i.id === "beta-sme-sme")!;
    expect(beta.totalSubX).toBe(0);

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
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: baseItems
    };

    const loggedLines: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: NOW_MS,
      log: (line) => loggedLines.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            { companyName: "Unmatched One Ltd", boardType: "MAINBOARD", source: "investorgain_subscription", totalSubX: 2.0, subUpdatedAtMs: NOW_MS },
            { companyName: "Unmatched Two Ltd", boardType: "SME", source: "investorgain_subscription", totalSubX: 3.5, subUpdatedAtMs: NOW_MS }
          ]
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
      [
        {
          companyName: "Live Sub Limited",
          boardType: "MAINBOARD",
          source: "investorgain_subscription",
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
    const baseExisting = makeExistingItem({
      sources: ["investorgain_subscription"],
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE",
      lastSeenAtMs: NOW_MS - 3_600_000 // 1h old (< 12h refresh threshold)
    });
    const existingItem = {
      ...baseExisting,
      dailySubscriptions: mergeDailySubscriptions(
        undefined,
        undefined,
        {
          qibSubX: baseExisting.qibSubX,
          bNiiSubX: baseExisting.bNiiSubX,
          sNiiSubX: baseExisting.sNiiSubX,
          niiSubX: baseExisting.niiSubX,
          retailSubX: baseExisting.retailSubX,
          totalSubX: baseExisting.totalSubX
        },
        {
          openDate: baseExisting.openDate,
          closeDate: baseExisting.closeDate,
          status: baseExisting.status
        },
        baseExisting.subUpdatedAtMs,
        NOW_MS
      )
    };
    store.bundle = {
      version: 1,
      updatedAt: "PREV",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["investorgain_subscription"],
      sourcesFailed: [],
      ipos: [existingItem]
    };

    const summary = await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Acme Solar Ltd",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              qibSubX: existingItem.qibSubX ?? undefined,
              bNiiSubX: existingItem.bNiiSubX ?? undefined,
              sNiiSubX: existingItem.sNiiSubX ?? undefined,
              niiSubX: existingItem.niiSubX ?? undefined,
              retailSubX: existingItem.retailSubX ?? undefined,
              employeeSubX: existingItem.employeeSubX ?? undefined,
              totalSubX: existingItem.totalSubX ?? undefined,
              subUpdatedAtMs: existingItem.subUpdatedAtMs ?? NOW_MS
            }
          ]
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
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [originalItem]
    };

    const summary = await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: false,
          ipoRecords: [],
          subscriptionRecords: [],
          error: "HTTP 503"
        },
        {
          sourceName: "nse_subscription",
          kind: "subscription",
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
    expect(store.meta?.sourcesFailed).toEqual(["investorgain_subscription", "nse_subscription"]);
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
      catalogReason: "skipped_recent_catalog"
    });

    // 7. Explicit subscription mode skips catalog
    expect(
      resolvePhasesForRun("subscription", undefined, NOW_MS, {
        isManualDispatch: true,
        storedIpoCount: 2
      })
    ).toMatchObject({
      runCatalog: false,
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
    expect(parseRunMode("gmp")).toBe("all");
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

describe("InvestorGain primary Mainboard subscription merge, nseSubscription isolation, and NSE bid-details fetching", () => {
  it("keeps InvestorGain headline on Mainboard, stores NSE in nseSubscription (NSE_ONLY), logs informational merge_conflict >10%, never overwrites non-zero with 0, and preserves IG subUpdatedAtMs", async () => {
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
      subTotalSource: "investorgain_subscription",
      nseSymbol: "FOODLINK"
    });
    const baseAirpro = makeExistingItem({
      id: "airpro-technology-sme",
      companyName: "Airpro Technology Ltd",
      normalizedKey: "airpro technology",
      boardType: "SME",
      smeExchange: "NSE_SME",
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
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [baseFoodlink, baseAirpro]
    };

    const logs: string[] = [];
    let capturedLiveSymbols: Array<{ symbol: string; companyName: string; boardType?: string }> = [];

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
                qibSubX: 0, // must NOT overwrite existing same-source 2.5
                sNiiSubX: 1.0,
                bNiiSubX: 0.61,
                niiSubX: 0.74,
                retailSubX: 4.09,
                subUpdatedAtMs: parsedIgTs
              },
              {
                companyName: "Airpro Technology",
                boardType: "SME",
                smeExchange: "NSE_SME",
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
            sourceName: "nse_bid_details",
            kind: "subscription",
            ok: true,
            ipoRecords: [],
            subscriptionRecords: [
              {
                companyName: "Foodlink F&B Holdings Limited",
                boardType: "MAINBOARD",
                source: "nse_bid_details",
                isAuthoritative: true,
                nseSymbol: "FOODLINK",
                // Mainboard NSE goes ONLY into nseSubscription (scope: NSE_ONLY), NEVER headline
                totalSubX: 1.8,
                qibSubX: 1.2,
                retailSubX: 4.2,
                niiSubX: 0.7,
                subUpdatedAtMs: parsedIgTs
              }
            ]
          }
        ];
      }
    });

    expect(summary.wroteBundle).toBe(true);
    expect(capturedLiveSymbols).toEqual([
      { symbol: "FOODLINK", companyName: "Foodlink F&B Holdings Ltd", boardType: "MAINBOARD" }
    ]);

    const foodlink = store.bundle!.ipos.find((i) => i.id === "foodlink-f-b-holdings-mainboard")!;
    // Headline stays 100% InvestorGain (combined)
    expect(foodlink.totalSubX).toBe(1.49);
    expect(foodlink.retailSubX).toBe(4.09);
    expect(foodlink.qibSubX).toBe(2.5); // Existing same-source 2.5 never overwritten with 0
    expect(foodlink.sNiiSubX).toBe(1.0);
    expect(foodlink.bNiiSubX).toBe(0.61);
    expect(foodlink.niiSubX).toBe(0.74);
    expect(foodlink.subUpdatedAtMs).toBe(parsedIgTs);
    expect(foodlink.subscriptionSource).toBe("investorgain");
    expect(foodlink.subscriptionScope).toBe("COMBINED_NSE_BSE");
    // NSE values live ONLY in nseSubscription with scope NSE_ONLY (unknown categories are null)
    expect(foodlink.nseSubscription).toEqual({
      totalSubX: 1.8,
      qibSubX: 1.2,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: 0.7,
      retailSubX: 4.2,
      updatedAtMs: parsedIgTs,
      scope: "NSE_ONLY"
    });

    const airpro = store.bundle!.ipos.find((i) => i.id === "airpro-technology-sme")!;
    expect(airpro.totalSubX).toBe(0.8);
    expect(airpro.subscriptionScope).toBe("COMPLETE");
    expect(airpro.subUpdatedAtMs).toBe(parsedIgTs);

    // Unmatched row recorded under droppedByReason.noCatalogMatch
    expect(summary.selectionStats?.droppedByReason.noCatalogMatch).toBe(1);

    // Informational merge_conflict logged (>10% diff on totalSubX), with IG chosen
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const conflictLogs = parsedLogs.filter((l) => l.event === "merge_conflict");
    expect(conflictLogs).toHaveLength(1);
    expect(conflictLogs[0]).toMatchObject({
      event: "merge_conflict",
      field: "totalSubX",
      chosen: "1.49",
      chosenSource: "investorgain_subscription"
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

  it("fetches NSE ipo-bid-details with series=EQ for Mainboard, tries SM -> SME -> EQ for SME (remembering working series + logging 200-char attempt once per run), logs nse_bid_details_parsed on success and nse_bid_details_sample ONLY on failure", async () => {
    resetRememberedNseSmeSeries();
    const calls: Array<{ url: string; referer?: string }> = [];
    const logs: string[] = [];

    const matangiBody = JSON.stringify({
      data: [
        { category: "Category", noOfSharesOffered: "Offered", noOfTime: "Times", noOfsharesBid: "Bid", srNo: "Sr. No." },
        { category: "Qualified Institutional Buyers(QIBs)", noOfSharesOffered: "1455397.0", noOfTime: "3.5090040848017203", noOfsharesBid: "5107000.0", srNo: "1" },
        { category: "Non Institutional Investors", noOfSharesOffered: "1091548.0", noOfTime: "9.758697265356602", noOfsharesBid: "10652087.0", srNo: "2" },
        { category: "Bid amount of more than Rs. 10 Lakhs", noOfSharesOffered: "727699.0", noOfTime: "8.09206403737804", noOfsharesBid: "5888587.0", srNo: "2.1" },
        { category: "Bid amount of Rs. 2 Lakhs to Rs. 10 Lakhs", noOfSharesOffered: "363849.0", noOfTime: "13.091963721313729", noOfsharesBid: "4763500.0", srNo: "2.2" },
        { category: "Retail Individual Investors(RIIs)", noOfSharesOffered: "2546946.0", noOfTime: "7.123493784320516", noOfsharesBid: "18143160.0", srNo: "3" },
        { category: "Total", noOfSharesOffered: "5093891.0", noOfTime: "6.65547162277324", noOfsharesBid: "3.3902247E7", srNo: null }
      ],
      updateTime: "Updated as on 02-Dec-2026 10:20:11 hrs"
    });

    const smeBody = JSON.stringify({
      data: [
        { category: "Category", noOfSharesOffered: "Offered", noOfTime: "Times", noOfsharesBid: "Bid", srNo: "Sr. No." },
        { category: "Non Institutional Investors", noOfSharesOffered: "500000.0", noOfTime: "4.20", noOfsharesBid: "2100000.0", srNo: "2" },
        { category: "Retail Individual Investors(RIIs)", noOfSharesOffered: "500000.0", noOfTime: "6.80", noOfsharesBid: "3400000.0", srNo: "3" },
        { category: "Total", noOfSharesOffered: "1000000.0", noOfTime: "5.50", noOfsharesBid: "5500000.0", srNo: null }
      ],
      updateTime: "Updated as on 02-Dec-2026 10:35:00 hrs",
      padding: "p".repeat(300)
    });

    const stubClient = {
      fetchNseJson: async (url: string, referer?: string) => {
        calls.push({ url, referer });
        if (url.includes("symbol=MATANGI&series=EQ")) {
          return { ok: true, status: 200, contentType: "application/json", body: matangiBody };
        }
        if (url.endsWith("symbol=AJPACK&series=SM")) {
          return { ok: true, status: 200, contentType: "application/json", body: JSON.stringify({ data: [], msg: "no sm" }) + "x".repeat(250) };
        }
        if (url.endsWith("symbol=AJPACK&series=SME")) {
          return { ok: true, status: 200, contentType: "application/json", body: smeBody };
        }
        if (url.endsWith("symbol=NEXTSME&series=SME")) {
          return { ok: true, status: 200, contentType: "application/json", body: smeBody };
        }
        return { ok: true, status: 200, contentType: "text/html", body: "<html>missing params</html>" };
      }
    } as unknown as PoliteHttpClient;

    const records = await fetchNseBidDetailsForLiveIpos(
      stubClient,
      [
        { symbol: "MATANGI", companyName: "Matangi Rubber Limited", boardType: "MAINBOARD" },
        { symbol: "AJPACK", companyName: "Ajpack Packaging Limited", boardType: "SME", smeExchange: "NSE_SME" },
        { symbol: "NEXTSME", companyName: "Next SME Limited", boardType: "SME", smeExchange: "NSE_SME" },
        { symbol: "BSESMECO", companyName: "BSE Only SME", boardType: "SME", smeExchange: "BSE_SME" } // skipped
      ],
      (line) => logs.push(line),
      NOW_MS
    );

    // 1. Exact URLs & Referer headers (defaulting to www.nseindia.in); BSE_SME skipped; NEXTSME reused remembered "SME" first!
    expect(calls).toEqual([
      {
        url: "https://www.nseindia.in/api/ipo-bid-details?symbol=MATANGI&series=EQ",
        referer: "https://www.nseindia.in/market-data/issue-information?symbol=MATANGI&series=EQ&type=Active"
      },
      {
        url: "https://www.nseindia.in/api/ipo-bid-details?symbol=AJPACK&series=SM",
        referer: "https://www.nseindia.in/market-data/issue-information?symbol=AJPACK&series=SM&type=Active"
      },
      {
        url: "https://www.nseindia.in/api/ipo-bid-details?symbol=AJPACK&series=SME",
        referer: "https://www.nseindia.in/market-data/issue-information?symbol=AJPACK&series=SME&type=Active"
      },
      {
        url: "https://www.nseindia.in/api/ipo-bid-details?symbol=NEXTSME&series=SME",
        referer: "https://www.nseindia.in/market-data/issue-information?symbol=NEXTSME&series=SME&type=Active"
      }
    ]);
    expect(getRememberedNseSmeSeries()).toBe("SME");

    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      nseSymbol: "MATANGI",
      boardType: "MAINBOARD",
      qibSubX: 3.51,
      niiSubX: 9.76,
      bNiiSubX: 8.09,
      sNiiSubX: 13.09,
      retailSubX: 7.12,
      totalSubX: 6.66
    });
    expect(records[1]).toMatchObject({
      nseSymbol: "AJPACK",
      boardType: "SME",
      smeExchange: "NSE_SME",
      niiSubX: 4.2,
      retailSubX: 6.8,
      totalSubX: 5.5
    });

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    // SME attempt logs happened ONLY for AJPACK (once per run), each bodySample <= 200 chars, no cookies
    const smeAttempts = parsedLogs.filter((l) => l.event === "nse_bid_details_sme_attempt");
    expect(smeAttempts).toHaveLength(2);
    expect(smeAttempts[0]).toMatchObject({ symbol: "AJPACK", series: "SM", httpStatus: 200 });
    expect(String(smeAttempts[0].bodySample).length).toBeLessThanOrEqual(200);
    expect(smeAttempts[1]).toMatchObject({ symbol: "AJPACK", series: "SME", httpStatus: 200 });
    expect(String(smeAttempts[1].bodySample).length).toBeLessThanOrEqual(200);

    // nse_bid_details_parsed logged for each succeeded IPO
    const parsedEvents = parsedLogs.filter((l) => l.event === "nse_bid_details_parsed");
    expect(parsedEvents).toHaveLength(3);
    expect(parsedEvents[0]).toMatchObject({
      event: "nse_bid_details_parsed",
      symbol: "MATANGI",
      series: "EQ",
      totalSubX: 6.66,
      qibSubX: 3.51,
      niiSubX: 9.76,
      bNiiSubX: 8.09,
      sNiiSubX: 13.09,
      retailSubX: 7.12
    });

    // On success, nse_bid_details_sample must NEVER be logged
    expect(parsedLogs.filter((l) => l.event === "nse_bid_details_sample")).toHaveLength(0);
    expect(logs.join("\n").toLowerCase()).not.toContain("cookie");

    // Verify full SM -> SME -> EQ fallback order AND nse_bid_details_sample logged ONLY on failure
    resetRememberedNseSmeSeries();
    const fallbackSeries: string[] = [];
    const fallbackLogs: string[] = [];
    const eqFallbackClient = {
      fetchNseJson: async (url: string) => {
        const m = url.match(/series=([A-Z]+)/);
        if (m) fallbackSeries.push(m[1]);
        if (url.includes("symbol=FALLBACKSME&series=EQ")) {
          return { ok: true, status: 200, contentType: "application/json", body: smeBody };
        }
        return { ok: true, status: 200, contentType: "text/html", body: "<html><body>bad series</body></html>" };
      }
    } as unknown as PoliteHttpClient;

    const eqRes = await fetchNseBidDetailsForLiveIpos(
      eqFallbackClient,
      [
        { symbol: "FALLBACKSME", companyName: "Fallback SME Ltd", boardType: "SME", smeExchange: "NSE_SME" },
        { symbol: "FAILINGMAIN", companyName: "Failing Mainboard Ltd", boardType: "MAINBOARD" }
      ],
      (line) => fallbackLogs.push(line),
      NOW_MS
    );

    expect(fallbackSeries).toEqual(["SM", "SME", "EQ", "EQ"]);
    expect(getRememberedNseSmeSeries()).toBe("EQ");
    expect(eqRes).toHaveLength(1);
    expect(eqRes[0].nseSymbol).toBe("FALLBACKSME");

    const fbParsed = fallbackLogs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const sampleEvents = fbParsed.filter((l) => l.event === "nse_bid_details_sample");
    expect(sampleEvents).toHaveLength(1);
    expect(sampleEvents[0]).toMatchObject({
      event: "nse_bid_details_sample",
      symbol: "FAILINGMAIN",
      series: "EQ",
      httpStatus: 200
    });
    expect(fallbackLogs.join("\n").toLowerCase()).not.toContain("cookie");
    resetRememberedNseSmeSeries();
  });
});

describe("Board type trust, real price band, total issue size, and stale-value correction rules", () => {
  it("Matangi Rubber: merges IPOWatch upcoming (SME label, band 163-172, lot 87, open 01 Dec 2026) + InvestorGain catalog (MAINBOARD, single price 172) into ONE MAINBOARD record with band 163-172 and lot 87", () => {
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
          source: "investorgain_catalog",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          priceHigh: 172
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
      lotSize: 87
    });
    // No priceBandIncomplete because a real band (163-172) existed
    expect(res.priceBandIncomplete).toHaveLength(0);
    // boardTypeConflict logged with disagreeing sources
    expect(res.boardTypeConflicts).toHaveLength(1);
    expect(res.boardTypeConflicts[0].chosen).toBe("MAINBOARD");
    expect(res.boardTypeConflicts[0].candidates.some((c) => c.source === "ipowatch_upcoming" && c.boardType === "SME")).toBe(true);
    expect(res.boardTypeConflicts[0].candidates.some((c) => c.source === "investorgain_catalog" && c.boardType === "MAINBOARD")).toBe(true);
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
          source: "investorgain_catalog_html",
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
      chosenSource: "investorgain_catalog_html"
    });
    expect(issueConflict!.candidates).toEqual([
      { source: "investorgain_catalog_html", value: "360.76" },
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

  it("single-price-only sources keep priceLow=0 during merge and set priceLow=priceHigh + priceBandIncomplete:true at final write step only, never replacing an existing real band", () => {
    // 1. Only single-price source -> merge keeps priceLow=0, marks priceBandIncomplete:true
    const singleOnly = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Single Price Corp",
          boardType: "MAINBOARD",
          source: "investorgain_catalog_html",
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
    expect(singleOnly.ipos[0].priceLow).toBe(0);
    expect(singleOnly.ipos[0].priceHigh).toBe(172);
    expect(singleOnly.ipos[0].priceBandIncomplete).toBe(true);
    expect(singleOnly.priceBandIncomplete).toHaveLength(1);
    expect(singleOnly.priceBandIncomplete[0]).toMatchObject({
      id: "single-price-mainboard",
      priceHigh: 172,
      sources: ["investorgain_catalog_html"]
    });

    // Final write step ONLY copies priceHigh into priceLow and keeps priceBandIncomplete: true
    const finalized = finalizePriceBandsForWrite(singleOnly.ipos);
    expect(finalized[0].priceLow).toBe(172);
    expect(finalized[0].priceHigh).toBe(172);
    expect(finalized[0].priceBandIncomplete).toBe(true);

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
          source: "investorgain_catalog_html",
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
      lastSeenAtMs: NOW_MS - 3_600_000
    });

    const corrected = mergeIpoCatalogWithStats(
      [staleStored],
      [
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
          source: "investorgain_catalog",
          priceHigh: 172,
          issueSizeCr: 360.76
        }
      ],
      [],
      NOW_MS
    );

    expect(corrected.ipos).toHaveLength(1);
    // Stored priceLow=172 is corrected to real band 163-172, boardType SME -> MAINBOARD, issueSizeCr 200.05 -> 360.76
    expect(corrected.ipos[0]).toMatchObject({
      id: "matangi-rubber-mainboard",
      boardType: "MAINBOARD",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87,
      issueSizeCr: 360.76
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
          sourceName: "investorgain_catalog_html",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Matangi Rubber",
              boardType: "MAINBOARD",
              boardTypeConfidence: "badge",
              source: "investorgain_catalog_html",
              openDate: "01 Dec 2026",
              closeDate: "03 Dec 2026",
              priceHigh: 172,
              issueSizeCr: 360.76
            },
            {
              companyName: "Single Price Only Ltd",
              boardType: "MAINBOARD",
              boardTypeConfidence: "badge",
              source: "investorgain_catalog_html",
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
    const incompleteSummary = parsedLogs.filter((e) => e.event === "priceBandIncomplete");
    expect(incompleteSummary).toHaveLength(1);
    expect(incompleteSummary[0]).toEqual({
      event: "priceBandIncomplete",
      count: 1,
      ids: ["single-price-only-mainboard"]
    });
    expect(
      parsedLogs.some(
        (e) =>
          e.event === "merge_conflict" &&
          e.field === "issueSizeCr" &&
          e.chosen === "360.76"
      )
    ).toBe(true);
    // Final written item has priceLow === priceHigh and priceBandIncomplete: true
    const written = await store.readBundle();
    const writtenSingle = written?.ipos.find((i) => i.id === "single-price-only-mainboard");
    expect(writtenSingle?.priceLow).toBe(250);
    expect(writtenSingle?.priceHigh).toBe(250);
    expect(writtenSingle?.priceBandIncomplete).toBe(true);
  });

  it("merges cleaned InvestorGain 'Foodlink F&B Holdings' (catalog + category subscription) with NSE 'Foodlink F&B Holdings (India) Limited'", () => {
    const cleanedCat = parseInvestorGainNameBadge("Foodlink F&B Holdings IPOCT");
    const cleanedSub = parseInvestorGainNameBadge("Foodlink F&B HoldingsIPOGM");
    expect(cleanedCat.companyName).toBe("Foodlink F&B Holdings");
    expect(cleanedSub.companyName).toBe("Foodlink F&B Holdings");

    const res = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Foodlink F&B Holdings (India) Limited",
          boardType: "MAINBOARD",
          boardTypeConfidence: "explicit",
          source: "nse_current",
          isAuthoritative: true,
          nseSymbol: "FOODLINK",
          openDate: "25 Nov 2026",
          closeDate: "30 Nov 2026",
          priceLow: 181,
          priceHigh: 191,
          lotSize: 78,
          issueSizeCr: 200.05
        },
        {
          companyName: cleanedCat.companyName,
          boardType: cleanedCat.boardType ?? "MAINBOARD",
          boardTypeConfidence: "badge",
          source: "investorgain_catalog",
          openDate: "25 Nov 2026",
          closeDate: "30 Nov 2026",
          priceHigh: 191,
          issueSizeCr: 360.76
        }
      ],
      [
        {
          companyName: cleanedSub.companyName,
          boardType: cleanedSub.boardType ?? "MAINBOARD",
          source: "investorgain_subscription",
          totalSubX: 1.49,
          qibSubX: 1.0,
          sNiiSubX: 1.0,
          bNiiSubX: 0.61,
          niiSubX: 0.74,
          retailSubX: 4.09,
          subUpdatedAtMs: NOW_MS
        }
      ],
      NOW_MS
    );

    expect(res.ipos).toHaveLength(1);
    expect(res.ipos[0]).toMatchObject({
      id: "foodlink-f-b-holdings-mainboard",
      companyName: "Foodlink F&B Holdings (India) Limited",
      boardType: "MAINBOARD",
      nseSymbol: "FOODLINK",
      priceLow: 181,
      priceHigh: 191,
      issueSizeCr: 360.76,
      totalSubX: 1.49,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09
    });
    expect(res.stats.droppedByReason.noCatalogMatch).toBe(0);
    expect(res.subscriptionRowsMatched).toBe(1);
  });

  it("counts ONLY MAX_IPOS removals under overCap and reports undated bucket trimming under overUndatedCap (beforeCap 27, afterCap 16 -> overCap 0, overUndatedCap 11)", () => {
    const candidates: IpoBundleItem[] = [];
    // 13 dated upcoming/live IPOs
    for (let i = 1; i <= 13; i++) {
      candidates.push(
        makeExistingItem({
          id: `dated-ipo-${i}-mainboard`,
          companyName: `Dated Company ${i} Ltd`,
          normalizedKey: `dated company ${i}`,
          openDate: istDateOffset(i),
          closeDate: istDateOffset(i + 2),
          priceLow: 100,
          priceHigh: 110
        })
      );
    }
    // 14 undated price-band IPOs -> 3 kept, 11 trimmed by MAX_UNDATED_PRICE_BAND_IPOS
    for (let i = 1; i <= 14; i++) {
      candidates.push(
        makeExistingItem({
          id: `undated-ipo-${i}-mainboard`,
          companyName: `Undated Band ${i} Ltd`,
          normalizedKey: `undated band ${i}`,
          openDate: "",
          closeDate: "",
          listingDate: "",
          priceLow: 200,
          priceHigh: 210
        })
      );
    }

    const { ipos, stats } = selectRelevantIpos(candidates, NOW_MS, DEFAULT_MAX_IPOS);
    expect(stats.beforeCap).toBe(27);
    expect(stats.afterCap).toBe(16);
    expect(ipos).toHaveLength(16);
    expect(stats.droppedByReason.overCap).toBe(0);
    expect(stats.droppedByReason.overUndatedCap).toBe(11);
  });

  it("emits ONE priceBandIncomplete summary (capped at 10 ids), ONE subscription_columns_debug, ONE final_selection, and disabledSources once in runSyncPipeline", async () => {
    const store = new InMemorySyncStore();
    const logs: string[] = [];

    const subHtml = `
      <table>
        <thead>
          <tr>
            <th>Name ▲</th>
            <th>Total ↕</th>
            <th>QIB</th>
            <th>SHNI</th>
            <th>BHNI</th>
            <th>NII</th>
            <th>RII</th>
            <th>IPO Size</th>
            <th>IPO Price</th>
            <th>Closing Date</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Foodlink F&amp;B HoldingsIPOGM</td>
            <td>1.49<small>27th Nov 17:55</small></td>
            <td>1.00</td>
            <td>1.00</td>
            <td>0.61</td>
            <td>0.74</td>
            <td>4.09</td>
            <td>Rs 360.76 Cr</td>
            <td>191</td>
            <td>30-11-2026</td>
          </tr>
        </tbody>
      </table>
    `;
    const parsedSub = parseInvestorGainSubscriptionHtmlWithDebug(
      subHtml,
      "investorgain_subscription",
      NOW_MS
    );

    const incompleteRecords: RawIpoRecord[] = Array.from({ length: 12 }, (_, idx) => ({
      companyName: `Single Price Item ${idx + 1} Ltd`,
      boardType: "MAINBOARD",
      source: "investorgain_catalog_html",
      openDate: istDateOffset(idx + 1),
      closeDate: istDateOffset(idx + 3),
      priceHigh: 150 + idx
    }));

    const summary = await runSyncPipeline({
      store,
      runMode: "all",
      isManualDispatch: true,
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Foodlink F&B Holdings (India) Limited",
              boardType: "MAINBOARD",
              boardTypeConfidence: "explicit",
              source: "nse_current",
              isAuthoritative: true,
              nseSymbol: "FOODLINK",
              openDate: istDateOffset(-1),
              closeDate: istDateOffset(2),
              priceLow: 181,
              priceHigh: 191,
              lotSize: 78,
              issueSizeCr: 200.05
            },
            ...incompleteRecords
          ],
          subscriptionRecords: []
        },
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: parsedSub.records,
          subscriptionDebug: parsedSub.debug
        }
      ]
    });

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);

    // 1. ONE priceBandIncomplete summary line with count=12 and first 10 ids
    const incompleteLogs = parsedLogs.filter((e) => e.event === "priceBandIncomplete");
    expect(incompleteLogs).toHaveLength(1);
    expect(incompleteLogs[0].count).toBe(12);
    expect((incompleteLogs[0].ids as string[]).length).toBe(10);

    // 2. ONE subscription_columns_debug line with normalizedHeaders, missingHeaders, and matched LIVE Foodlink row
    const subDebugLogs = parsedLogs.filter((e) => e.event === "subscription_columns_debug");
    expect(subDebugLogs).toHaveLength(1);
    expect(subDebugLogs[0].missingHeaders).toEqual(["ANCHOR", "PE"]);
    const matchedLive = subDebugLogs[0].matchedLiveIpos as Array<Record<string, unknown>>;
    expect(matchedLive).toHaveLength(1);
    expect(matchedLive[0].companyName).toBe("Foodlink F&B Holdings");
    expect(matchedLive[0].parsed).toMatchObject({
      totalSubX: 1.49,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09
    });

    // 3. disabledSources listed once in ipo_selection and on summary
    const selectionLogs = parsedLogs.filter((e) => e.event === "ipo_selection");
    expect(selectionLogs).toHaveLength(1);
    expect(selectionLogs[0].disabledSources).toEqual([...DISABLED_SOURCES]);
    expect(summary.disabledSources).toContain("investorgain_listed");
    expect(summary.disabledSources).toContain("investorgain_prev_month");
    expect(summary.disabledSources).toContain("nse_upcoming");

    // 4. ONE final_selection log with compact item fields before writing (NO GMP fields)
    const finalSelectionLogs = parsedLogs.filter((e) => e.event === "final_selection");
    expect(finalSelectionLogs).toHaveLength(1);
    const finalItems = finalSelectionLogs[0].items as Array<Record<string, unknown>>;
    expect(finalItems).toHaveLength(13);
    const foodlinkFinal = finalItems.find((i) => i.id === "foodlink-f-b-holdings-mainboard");
    expect(foodlinkFinal).toEqual({
      id: "foodlink-f-b-holdings-mainboard",
      companyName: "Foodlink F&B Holdings (India) Limited",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: istDateOffset(-1),
      closeDate: istDateOffset(2),
      allotmentDate: "",
      listingDate: "",
      priceLow: 181,
      priceHigh: 191,
      issueSizeCr: 200.05,
      faceValue: null,
      freshIssueCr: null,
      ofsCr: null,
      brlms: [],
      bidCloseTimeIst: null,
      listingPrice: null,
      lotSize: 78,
      totalSubX: 1.49,
      qibSubX: 1,
      sNiiSubX: 1,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09,
      empSubX: null,
      empShares: null,
      empLots: null,
      empPctOfTotal: null,
      anchorInvestors: [],
      anchorCount: 0,
      anchorTotalCr: 0,
      subUpdatedAtMs: parseOrdinalIstTimestampMs("27th Nov 17:55", NOW_MS),
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE",
      sources: ["investorgain_subscription", "nse_current"]
    });
  });

  it("fetchAllEnabledSources skips disabled sources, includes ipowatch_listed, and never emits ipowatch_gmp", async () => {
    const fetchedUrls: string[] = [];
    const stubClient = {
      fetchText: async (url: string) => {
        fetchedUrls.push(url);
        return { ok: false, status: 404, body: "", contentType: "", error: "HTTP 404" };
      },
      fetchNseJson: async (url: string) => {
        fetchedUrls.push(url);
        return { ok: false, status: 403, body: "", contentType: "", error: "HTTP 403" };
      }
    } as unknown as PoliteHttpClient;

    const results = await fetchAllEnabledSources(
      stubClient,
      new GeminiFallbackExtractor(undefined),
      { runCatalog: true, runSubscription: true },
      NOW_MS,
      () => {}
    );

    const sourceNames = results.map((r) => r.sourceName);
    expect(sourceNames).not.toContain("ipowatch_gmp");
    expect(sourceNames).toContain("ipowatch_listed");
    expect(sourceNames).not.toContain("investorgain_gmp");
    expect(sourceNames).not.toContain("investorgain_listed");
    expect(sourceNames).not.toContain("investorgain_prev_month");
    expect(sourceNames).not.toContain("nse_upcoming");
    expect(sourceNames).toContain("investorgain_catalog");
    expect(sourceNames).toContain("ipowatch_upcoming");
    expect(sourceNames).toContain("investorgain_subscription");
    expect(
      fetchedUrls.some((u) => u === "https://ipowatch.in/ipo-grey-market-premium-latest-ipo-gmp/")
    ).toBe(true);
    expect(fetchedUrls.some((u) => u.includes("webnodejs.investorgain.com"))).toBe(false);
    expect(fetchedUrls.some((u) => u.includes("ipo-upcoming"))).toBe(false);
  });
});

describe("Complete GMP removal & legacy field cleanup guarantees", () => {
  it("never writes gmpRupees, gmpPercent, gmpUpdatedAtMs, or any GMP-derived key on catalog or subscription runs", async () => {
    const store = new InMemorySyncStore();
    const summary = await runSyncPipeline({
      store,
      runMode: "all",
      isManualDispatch: true,
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Clean Official Corp Ltd",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: istDateOffset(-1),
              closeDate: istDateOffset(1),
              allotmentDate: istDateOffset(2),
              listingDate: istDateOffset(5),
              priceLow: 100,
              priceHigh: 110,
              lotSize: 135,
              issueSizeCr: 500
            }
          ],
          subscriptionRecords: []
        },
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Clean Official Corp Ltd",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 3.45,
              qibSubX: 2.1,
              retailSubX: 4.5,
              subUpdatedAtMs: NOW_MS
            }
          ]
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    expect(store.bundle?.ipos).toHaveLength(1);
    const written = store.bundle!.ipos[0] as unknown as Record<string, unknown>;
    expect(hasLegacyGmpFields(store.bundle!.ipos)).toBe(false);
    for (const key of Object.keys(written)) {
      expect(key).not.toMatch(/gmp|grey|gray|expectedgain|estimatedlist|estlist|sentiment/i);
    }
    expect("gmpRupees" in written).toBe(false);
    expect("gmpPercent" in written).toBe(false);
    expect("gmpUpdatedAtMs" in written).toBe(false);
  });

  it("deletes legacy gmpRupees, gmpPercent, gmpUpdatedAtMs, and GMP-derived fields from every item already stored in ipo_live_bundle/current on the next run (even when all other fields are unchanged)", async () => {
    const store = new InMemorySyncStore();
    const legacyItemA = {
      ...makeExistingItem({
        id: "legacy-a-mainboard",
        companyName: "Legacy A Ltd",
        normalizedKey: "legacy a",
        openDate: istDateOffset(-1),
        closeDate: istDateOffset(1),
        priceLow: 100,
        priceHigh: 110,
        lotSize: 135,
        sources: ["investorgain_catalog"],
        lastSeenAtMs: NOW_MS - 600_000
      }),
      gmpRupees: 45,
      gmpPercent: 40.9,
      gmpUpdatedAtMs: NOW_MS - 600_000,
      estimatedListingPrice: 155,
      expectedGainPercent: 40.9,
      gmpSentiment: "Bullish"
    } as unknown as IpoBundleItem;

    const legacyItemB = {
      ...makeExistingItem({
        id: "legacy-b-sme",
        companyName: "Legacy B SME Ltd",
        normalizedKey: "legacy b sme",
        boardType: "SME",
        openDate: istDateOffset(2),
        closeDate: istDateOffset(4),
        priceLow: 80,
        priceHigh: 85,
        lotSize: 1600,
        sources: ["ipowatch_upcoming"],
        lastSeenAtMs: NOW_MS - 600_000
      }),
      gmpRupees: -5,
      gmpPercent: -5.88,
      gmpUpdatedAtMs: NOW_MS - 600_000
    } as unknown as IpoBundleItem;

    expect(hasLegacyGmpFields([legacyItemA, legacyItemB])).toBe(true);

    store.bundle = {
      version: 1,
      updatedAt: "OLD_WITH_GMP",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [legacyItemA, legacyItemB]
    };

    // Case 1: Subscription-only run with ZERO matching updates still overwrites bundle to delete legacy GMP keys!
    const subSummary = await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Unrelated Corp",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 1.0,
              subUpdatedAtMs: NOW_MS
            }
          ]
        }
      ]
    });

    expect(subSummary.wroteBundle).toBe(true);
    expect(subSummary.skippedUnchanged).toBe(false);
    expect(store.bundleWrites).toBe(1);
    expect(store.bundle?.ipos).toHaveLength(2);
    expect(hasLegacyGmpFields(store.bundle!.ipos)).toBe(false);
    for (const item of store.bundle!.ipos) {
      const record = item as unknown as Record<string, unknown>;
      expect("gmpRupees" in record).toBe(false);
      expect("gmpPercent" in record).toBe(false);
      expect("gmpUpdatedAtMs" in record).toBe(false);
      expect("estimatedListingPrice" in record).toBe(false);
      expect("expectedGainPercent" in record).toBe(false);
      expect("gmpSentiment" in record).toBe(false);
    }

    // Case 2: Off-hours run (no catalog, no subscription) with legacy GMP still purges them immediately
    const offHoursStore = new InMemorySyncStore();
    const offHoursItems = Array.from({ length: 10 }, (_, idx) => ({
      ...makeExistingItem({
        id: `off-hours-${idx}-mainboard`,
        companyName: `Off Hours ${idx} Ltd`,
        normalizedKey: `off hours ${idx}`
      }),
      gmpRupees: 20 + idx,
      gmpPercent: 10,
      gmpUpdatedAtMs: NOW_MS - 600_000
    })) as unknown as IpoBundleItem[];
    offHoursStore.bundle = {
      version: 1,
      updatedAt: "OLD_OFF_HOURS",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: offHoursItems
    };
    const sundayNightIst = istDateToUtcMs(2026, 11, 29)! + 22 * 60 * 60 * 1000;
    offHoursStore.meta = {
      updatedAt: "OLD_META",
      lastRunMode: "all",
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      lastCatalogRunAt: new Date(sundayNightIst - 10 * 60 * 1000)
    };

    const offHoursSummary = await runSyncPipeline({
      store: offHoursStore,
      runMode: "all",
      isManualDispatch: false,
      nowMs: sundayNightIst,
      log: () => {},
      fetchSources: async () => {
        throw new Error("Should not fetch sources during off-hours legacy GMP purge");
      }
    });

    expect(offHoursSummary.wroteBundle).toBe(true);
    expect(offHoursStore.bundleWrites).toBe(1);
    expect(hasLegacyGmpFields(offHoursStore.bundle!.ipos)).toBe(false);
    expect(stripLegacyGmpFields(legacyItemA)).not.toHaveProperty("gmpRupees");
  });
});

describe("InvestorGain Page A + Page B join via investorgainId and unknown-cell preservation", () => {
  const NOV_30_2026_NOON_IST = istDateToUtcMs(2026, 11, 30)! + 12 * 60 * 60 * 1000;

  it("joins Page A subscription and Page B catalog through investorgainId 1810 (even when names differ), routes unmatched rows to noCatalogMatch, and never overwrites good values with empty cells", () => {
    const pageBHtml = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><a href="/gmp/foodlink-fb-ipo/1810/" title="Foodlink Food and Beverages">Foodlink Food and Beverages</a> <span class="badge bg-secondary">IPO</span></td>
            <td data-label="GMP">&#8377;3 (1.57%)</td>
            <td data-label="Rating">4/5</td>
            <td data-label="Sub">9.99x</td>
            <td data-label="Price (&#8377;)">191</td>
            <td data-label="IPO Size">&#8377;360.76 Cr</td>
            <td data-label="Lot">78</td>
            <td data-label="Open">26-Nov<br><small>Thu</small></td>
            <td data-label="Close">30-Nov<br><small>Mon</small></td>
            <td data-label="BoA Dt">01-Dec<br><small>Tue</small></td>
            <td data-label="Listing">03-Dec<br><small>Thu</small></td>
          </tr>
          <tr>
            <td data-label="Name"><a href="/gmp/airpro-technology-ipo/1815/" title="Airpro Technology">Airpro Technology</a> <span class="badge bg-secondary">NSE SME</span></td>
            <td data-label="GMP">&#8377;12 (12.12%)</td>
            <td data-label="Rating">3/5</td>
            <td data-label="Sub">0.50x</td>
            <td data-label="Price (&#8377;)">99</td>
            <td data-label="IPO Size">&#8377;35.64 Cr</td>
            <td data-label="Lot">1200</td>
            <td data-label="Open">27-Nov<br><small>Fri</small></td>
            <td data-label="Close">01-Dec<br><small>Tue</small></td>
            <td data-label="BoA Dt">02-Dec<br><small>Wed</small></td>
            <td data-label="Listing">04-Dec<br><small>Fri</small></td>
          </tr>
        </tbody>
      </table>
    `;

    const pageAHtml = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><div class="mono-num"><a href="/subscription/foodlink-fb-ipo/1810/" title="Foodlink F&B Holdings">Foodlink F&B Holdings</a><br><span class="badge bg-secondary">IPO</span><small>GMP:&#8377;<b>3</b> (1.57%)</small><span class="badge bg-danger">CT</span></div></td>
            <td data-label="Total"><div class="mono-num"><b>1.49</b><br><small><b>30th Nov 10:10</b></small></div></td>
            <td data-label="QIB"><div class="mono-num">1.00</div></td>
            <td data-label="SHNI"><div class="mono-num">1.00</div></td>
            <td data-label="BHNI"><div class="mono-num">0.61</div></td>
            <td data-label="NII"><div class="mono-num">0.74</div></td>
            <td data-label="RII"><div class="mono-num">4.09</div></td>
            <td data-label="Anchor"><span>&#9989;</span></td>
            <td data-label="IPO Size"><div class="mono-num">&#8377;360.76 Cr</div></td>
            <td data-label="IPO Price"><div class="mono-num">191</div></td>
            <td data-label="P/E"><div class="mono-num">34.29</div></td>
            <td data-label="Closing Date"><div class="mono-num">30-11-2026</div></td>
          </tr>
          <tr>
            <td data-label="Name"><div class="mono-num"><a href="/subscription/airpro-technology-ipo/1815/" title="Airpro Technology">Airpro Technology</a><br><span class="badge bg-secondary">NSE SME</span><span class="badge bg-success">O</span></div></td>
            <td data-label="Total"><div class="mono-num"><b>0.8</b><br><small><b>27th Nov 17:55</b></small></div></td>
            <td data-label="QIB"><div class="mono-num"></div></td>
            <td data-label="SHNI"><div class="mono-num"></div></td>
            <td data-label="BHNI"><div class="mono-num"></div></td>
            <td data-label="NII"><div class="mono-num">0.59</div></td>
            <td data-label="RII"><div class="mono-num">1.00</div></td>
            <td data-label="Anchor"><span></span></td>
            <td data-label="IPO Size"><div class="mono-num">&#8377;35.64 Cr</div></td>
            <td data-label="IPO Price"><div class="mono-num">99</div></td>
            <td data-label="P/E"><div class="mono-num">14.20</div></td>
            <td data-label="Closing Date"><div class="mono-num">1-12-2026</div></td>
          </tr>
          <tr>
            <td data-label="Name"><div class="mono-num"><a href="/subscription/orphan-ventures-ipo/9999/" title="Orphan Ventures">Orphan Ventures</a><br><span class="badge bg-secondary">IPO</span><span class="badge bg-success">O</span></div></td>
            <td data-label="Total"><div class="mono-num"><b>2.10</b><br><small><b>30th Nov 10:15</b></small></div></td>
            <td data-label="QIB"><div class="mono-num">1.50</div></td>
            <td data-label="SHNI"><div class="mono-num">1.10</div></td>
            <td data-label="BHNI"><div class="mono-num">1.20</div></td>
            <td data-label="NII"><div class="mono-num">1.15</div></td>
            <td data-label="RII"><div class="mono-num">3.10</div></td>
            <td data-label="Anchor"><span></span></td>
            <td data-label="IPO Size"><div class="mono-num">&#8377;120 Cr</div></td>
            <td data-label="IPO Price"><div class="mono-num">150</div></td>
            <td data-label="P/E"><div class="mono-num">20.00</div></td>
            <td data-label="Closing Date"><div class="mono-num">30-11-2026</div></td>
          </tr>
        </tbody>
      </table>
    `;

    const catalogParsed = parseInvestorGainCatalogHtml(
      pageBHtml,
      "investorgain_catalog",
      NOV_30_2026_NOON_IST
    );
    expect(catalogParsed.subscriptionRecords).toEqual([]);

    const subParsed = parseInvestorGainSubscriptionHtmlWithDebug(
      pageAHtml,
      "investorgain_subscription",
      NOV_30_2026_NOON_IST
    );

    const validIpos = filterValidIpoRecords(catalogParsed.ipoRecords);
    const validSubs = filterValidSubscriptionRecords(subParsed.records);
    expect(validIpos.rejectedCount).toBe(0);
    expect(validSubs.rejectedCount).toBe(0);

    const merged = mergeIpoCatalogWithStats(
      [],
      validIpos.valid,
      validSubs.valid,
      NOV_30_2026_NOON_IST
    );

    // Orphan Ventures has no catalog match -> droppedByReason.noCatalogMatch
    expect(merged.stats.droppedByReason.noCatalogMatch).toBe(1);
    expect(merged.ipos).toHaveLength(2);

    const foodlink = merged.ipos.find((i) => i.investorgainId === "1810");
    expect(foodlink).toBeDefined();
    expect(foodlink).toMatchObject({
      investorgainId: "1810",
      boardType: "MAINBOARD",
      totalSubX: 1.49,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09,
      lotSize: 78,
      priceHigh: 191,
      issueSizeCr: 360.76
    });
    expect(foodlink!.subUpdatedAtMs).toBe(Date.UTC(2026, 10, 30, 4, 40, 0));

    const airproParsedSub = subParsed.records.find((r) => r.investorgainId === "1815");
    expect(airproParsedSub?.qibSubX).toBeUndefined();
    expect(airproParsedSub?.sNiiSubX).toBeUndefined();
    expect(airproParsedSub?.bNiiSubX).toBeUndefined();

    const airpro = merged.ipos.find((i) => i.investorgainId === "1815");
    expect(airpro).toBeDefined();
    expect(airpro).toMatchObject({
      investorgainId: "1815",
      boardType: "SME",
      totalSubX: 0.8,
      niiSubX: 0.59,
      retailSubX: 1.0,
      qibSubX: null,
      sNiiSubX: null,
      bNiiSubX: null
    });
    expect(merged.stats.fieldCoverage.qibSubX).toBe(1);
    expect(merged.stats.fieldCoverage.sNiiSubX).toBe(1);
    expect(merged.stats.fieldCoverage.bNiiSubX).toBe(1);

    // Incremental patch via investorgainId 1810 where QIB/SHNI/BHNI cells become empty
    // MUST NOT overwrite existing known category values with undefined/0
    const sparseFollowUpHtml = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><div class="mono-num"><a href="/subscription/foodlink-fb-ipo/1810/" title="Foodlink Holdings Ltd">Foodlink Holdings Ltd</a><br><span class="badge bg-secondary">IPO</span></div></td>
            <td data-label="Total"><div class="mono-num"><b>1.62</b><br><small><b>30th Nov 11:30</b></small></div></td>
            <td data-label="QIB"><div class="mono-num"></div></td>
            <td data-label="SHNI"><div class="mono-num"></div></td>
            <td data-label="BHNI"><div class="mono-num"></div></td>
            <td data-label="NII"><div class="mono-num">0.88</div></td>
            <td data-label="RII"><div class="mono-num">4.30</div></td>
          </tr>
        </tbody>
      </table>
    `;
    const followUpSubs = filterValidSubscriptionRecords(
      parseInvestorGainSubscriptionHtmlWithDebug(
        sparseFollowUpHtml,
        "investorgain_subscription",
        NOV_30_2026_NOON_IST + 30 * 60_000
      ).records
    );
    expect(followUpSubs.rejectedCount).toBe(0);

    const patched = patchCatalogWithIncrementalUpdates(
      merged.ipos,
      followUpSubs.valid,
      NOV_30_2026_NOON_IST + 30 * 60_000
    );

    const patchedFoodlink = patched.ipos.find((i) => i.investorgainId === "1810");
    expect(patchedFoodlink).toBeDefined();
    expect(patchedFoodlink).toMatchObject({
      totalSubX: 1.62,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.88,
      retailSubX: 4.3
    });
    expect(hasLegacyGmpFields(patched.ipos)).toBe(false);
    expect(JSON.stringify(patched.ipos)).not.toMatch(/gmp/i);
  });
});

describe("Purge/dedupe on every run mode, NSE lotSize=0 guard, Matangi consistency, post-close freezing, and data-loss baseline", () => {
  it("merges the 3 canonical duplicate pairs into one each, keeping longer official name, richer id, non-zero fields, and unioned sources", () => {
    const monomarkFull = makeExistingItem({
      id: "monomark-engineering-india-sme",
      companyName: "Monomark Engineering (India) Limited",
      normalizedKey: "monomark engineering india",
      boardType: "SME",
      openDate: istDateOffset(1),
      closeDate: istDateOffset(3),
      allotmentDate: istDateOffset(4),
      listingDate: istDateOffset(6),
      priceLow: 0,
      priceHigh: 120,
      lotSize: 0, // NSE 0 must NOT override 1200 from the other record
      issueSizeCr: 42.5,
      sources: ["nse_current"]
    });
    const monomarkShort = makeExistingItem({
      id: "monomark-engineering-sme",
      companyName: "Monomark Engineering",
      normalizedKey: "monomark engineering",
      boardType: "SME",
      openDate: istDateOffset(1),
      closeDate: istDateOffset(3),
      allotmentDate: "",
      listingDate: "",
      priceLow: 114,
      priceHigh: 120,
      lotSize: 1200,
      issueSizeCr: 0,
      sources: ["ipowatch_upcoming"]
    });

    const tmcIndia = makeExistingItem({
      id: "tmc-transformers-india-mainboard",
      companyName: "Tmc Transformers (India)",
      normalizedKey: "tmc transformers india",
      boardType: "MAINBOARD",
      openDate: istDateOffset(2),
      closeDate: istDateOffset(4),
      priceLow: 200,
      priceHigh: 210,
      lotSize: 70,
      issueSizeCr: 300,
      sources: ["investorgain_catalog"]
    });
    const tmcShort = makeExistingItem({
      id: "tmc-transformers-mainboard",
      companyName: "Tmc Transformers",
      normalizedKey: "tmc transformers",
      boardType: "MAINBOARD",
      openDate: istDateOffset(2),
      closeDate: "",
      priceLow: 0,
      priceHigh: 210,
      lotSize: 0,
      issueSizeCr: 0,
      sources: ["ipowatch_upcoming"]
    });

    const gujaratSingular = makeExistingItem({
      id: "gujarat-victory-forging-sme",
      companyName: "Gujarat Victory Forging",
      normalizedKey: "gujarat victory forging",
      boardType: "SME",
      openDate: istDateOffset(0),
      closeDate: istDateOffset(2),
      priceLow: 85,
      priceHigh: 90,
      lotSize: 1600,
      issueSizeCr: 28,
      sources: ["investorgain_catalog"]
    });
    const gujaratPlural = makeExistingItem({
      id: "gujarat-victory-forgings-sme",
      companyName: "Gujarat Victory Forgings",
      normalizedKey: "gujarat victory forgings",
      boardType: "SME",
      openDate: istDateOffset(0),
      closeDate: istDateOffset(2),
      priceLow: 85,
      priceHigh: 90,
      lotSize: 0,
      issueSizeCr: 0,
      sources: ["nse_current"]
    });

    const { items, duplicatesMerged } = deduplicateBundleItemsWithStats(
      [monomarkFull, monomarkShort, tmcIndia, tmcShort, gujaratSingular, gujaratPlural],
      NOW_MS
    );

    expect(duplicatesMerged).toBe(3);
    expect(items).toHaveLength(3);
    expect(() => assertNoDuplicatesBeforeWrite(items)).not.toThrow();

    const mono = items.find((i) => i.companyName.includes("Monomark"))!;
    expect(mono.companyName).toBe("Monomark Engineering (India) Limited");
    expect(mono.priceLow).toBe(114);
    expect(mono.priceHigh).toBe(120);
    expect(mono.lotSize).toBe(1200);
    expect(mono.issueSizeCr).toBe(42.5);
    expect(mono.sources).toEqual(["ipowatch_upcoming", "nse_current"]);

    const tmc = items.find((i) => i.companyName.includes("Tmc"))!;
    expect(tmc.companyName).toBe("Tmc Transformers (India)");
    expect(tmc.id).toBe("tmc-transformers-india-mainboard");
    expect(tmc.lotSize).toBe(70);
    expect(tmc.sources).toEqual(["investorgain_catalog", "ipowatch_upcoming"]);

    const guj = items.find((i) => i.companyName.includes("Gujarat"))!;
    expect(guj.companyName).toBe("Gujarat Victory Forgings");
    expect(guj.id).toBe("gujarat-victory-forging-sme"); // richer record's id kept
    expect(guj.lotSize).toBe(1600);
    expect(guj.sources).toEqual(["investorgain_catalog", "nse_current"]);
  });

  it("purges only the 3 real junk-name records (not undated non-junk items) on EVERY run mode (catalog, subscription, all) and logs purgedJunkRecords with ids", async () => {
    const buildDirtyBase = (): IpoBundleItem[] => [
      makeExistingItem({
        id: "crystal-crop-junk-mainboard",
        companyName: "Crystal Crop Protection IPO[email protected] (2.21%)",
        normalizedKey: "crystal crop protection"
      }),
      makeExistingItem({
        id: "watrana-rentals-junk-sme",
        companyName: "Watrana Rentals NSE SME[email protected] (-0.82%)",
        normalizedKey: "watrana rentals",
        boardType: "SME"
      }),
      makeExistingItem({
        id: "johnsoncab-electricals-junk-sme",
        companyName: "Johnsoncab Electricals BSE SME[email protected] (19.25%)",
        normalizedKey: "johnsoncab electricals",
        boardType: "SME"
      }),
      makeExistingItem({
        id: "valid-alpha-industries-mainboard",
        companyName: "Valid Alpha Industries Limited",
        normalizedKey: "valid alpha industries",
        openDate: istDateOffset(-1),
        closeDate: istDateOffset(1),
        allotmentDate: istDateOffset(2),
        listingDate: istDateOffset(5)
      }),
      makeExistingItem({
        id: "valid-beta-logistics-mainboard",
        companyName: "Valid Beta Logistics Limited",
        normalizedKey: "valid beta logistics",
        openDate: istDateOffset(2),
        closeDate: istDateOffset(4),
        allotmentDate: istDateOffset(5),
        listingDate: istDateOffset(8)
      })
    ];

    for (const runMode of ["catalog", "subscription", "all"] as const) {
      const store = new InMemorySyncStore();
      store.bundle = {
        version: 1,
        updatedAt: "DIRTY",
        lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
        sourcesOk: ["investorgain_catalog"],
        sourcesFailed: [],
        ipos: buildDirtyBase()
      };
      const logs: string[] = [];

      const summary = await runSyncPipeline({
        store,
        runMode,
        nowMs: NOW_MS,
        log: (line) => logs.push(line),
        fetchSources: async () => [
          {
            sourceName: runMode === "subscription" ? "investorgain_subscription" : "investorgain_catalog",
            kind: runMode === "subscription" ? "subscription" : "catalog",
            ok: true,
            ipoRecords:
              runMode === "subscription"
                ? []
                : [
                    {
                      companyName: "Valid Alpha Industries Limited",
                      boardType: "MAINBOARD",
                      source: "investorgain_catalog",
                      openDate: istDateOffset(-1),
                      closeDate: istDateOffset(1),
                      allotmentDate: istDateOffset(2),
                      listingDate: istDateOffset(5),
                      priceLow: 275,
                      priceHigh: 289,
                      lotSize: 51,
                      issueSizeCr: 2900
                    },
                    {
                      companyName: "Valid Beta Logistics Limited",
                      boardType: "MAINBOARD",
                      source: "investorgain_catalog",
                      openDate: istDateOffset(2),
                      closeDate: istDateOffset(4),
                      allotmentDate: istDateOffset(5),
                      listingDate: istDateOffset(8),
                      priceLow: 275,
                      priceHigh: 289,
                      lotSize: 51,
                      issueSizeCr: 2900
                    }
                  ],
            subscriptionRecords:
              runMode === "catalog"
                ? []
                : [
                    {
                      companyName: "Valid Alpha Industries Limited",
                      boardType: "MAINBOARD",
                      source: "investorgain_subscription",
                      totalSubX: 8.5,
                      qibSubX: 11.0,
                      niiSubX: 12.0,
                      retailSubX: 4.5,
                      subUpdatedAtMs: NOW_MS
                    }
                  ]
          }
        ]
      });

      expect(summary.wroteBundle).toBe(true);
      expect(summary.abortedByDataLossGuard).toBe(false);
      expect(summary.junkPurged).toBe(3);
      expect(store.bundle?.ipos.map((i) => i.id).sort()).toEqual([
        "valid-alpha-industries-mainboard",
        "valid-beta-logistics-mainboard"
      ]);

      const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
      const purgeLog = parsedLogs.find((e) => e.event === "purgedJunkRecords");
      expect(purgeLog).toEqual({
        event: "purgedJunkRecords",
        count: 3,
        ids: [
          "crystal-crop-junk-mainboard",
          "watrana-rentals-junk-sme",
          "johnsoncab-electricals-junk-sme"
        ]
      });
      const summaryLog = parsedLogs.find((e) => e.event === "dedupe_and_purge_summary");
      expect(summaryLog).toEqual({
        event: "dedupe_and_purge_summary",
        duplicatesMerged: 0,
        junkPurged: 3
      });
    }
  });

  it("never lets an NSE lotSize of 0 override an existing or peer lotSize of 225", () => {
    const nsePayload = JSON.stringify([
      {
        companyName: "Precision Components Limited",
        symbol: "PRECOMP",
        series: "EQ",
        issueStartDate: istDateOffset(0),
        issueEndDate: istDateOffset(2),
        issuePrice: "62 - 66",
        marketLot: 0
      }
    ]);

    const parsedNse = parseNseIpoJson(nsePayload, "nse_current", NOW_MS);
    expect(parsedNse).toHaveLength(1);
    expect(parsedNse[0].lotSize).toBeUndefined();

    const validNse = filterValidIpoRecords(parsedNse).valid;
    expect(validNse).toHaveLength(1);

    const existing = makeExistingItem({
      id: "precision-components-mainboard",
      companyName: "Precision Components Limited",
      normalizedKey: "precision components",
      openDate: istDateOffset(0),
      closeDate: istDateOffset(2),
      priceLow: 62,
      priceHigh: 66,
      lotSize: 225,
      sources: ["ipowatch_upcoming"]
    });

    const merged = mergeIpoCatalogWithStats(
      [existing],
      [
        ...validNse,
        {
          companyName: "Precision Components",
          boardType: "MAINBOARD",
          source: "ipowatch_upcoming",
          openDate: istDateOffset(0),
          closeDate: istDateOffset(2),
          priceLow: 62,
          priceHigh: 66,
          lotSize: 225,
          issueSizeCr: 150
        }
      ],
      [],
      NOW_MS
    );

    expect(merged.ipos).toHaveLength(1);
    expect(merged.ipos[0].lotSize).toBe(225);
  });

  it("Mainboard keeps InvestorGain total (9.68 stays), stores NSE 6.66 ONLY in nseSubscription (scope: NSE_ONLY), leaves headline unknown if IG missing, and enforces single-source sanity & cumulative non-drop", async () => {
    const dec2RunMs = istDateToUtcMs(2026, 12, 2)! + 10 * 60 * 60 * 1000 + 30 * 60 * 1000;
    const igTs = parseOrdinalIstTimestampMs("2nd Dec 10:15", dec2RunMs)!;
    const nseTs = Date.UTC(2026, 11, 2, 4, 50, 11); // 02-Dec-2026 10:20:11 IST

    const baseMatangi = makeExistingItem({
      id: "matangi-rubber-mainboard",
      companyName: "Matangi Rubber Limited",
      normalizedKey: "matangi rubber",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      allotmentDate: "04 Dec 2026",
      listingDate: "08 Dec 2026",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87,
      qibSubX: 0,
      sNiiSubX: 0,
      bNiiSubX: 0,
      niiSubX: 0,
      retailSubX: 0,
      employeeSubX: 0,
      totalSubX: 0,
      subUpdatedAtMs: 0,
      nseSymbol: "MATANGI",
      sources: ["investorgain_catalog", "ipowatch_upcoming"]
    });

    const baseNoIgMainboard = makeExistingItem({
      id: "nse-only-mainboard",
      companyName: "NSE Only Mainboard Limited",
      normalizedKey: "nse only mainboard",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      allotmentDate: "04 Dec 2026",
      listingDate: "08 Dec 2026",
      qibSubX: 0,
      sNiiSubX: 0,
      bNiiSubX: 0,
      niiSubX: 0,
      retailSubX: 0,
      employeeSubX: 0,
      totalSubX: 0,
      subUpdatedAtMs: 0,
      nseSymbol: "NSEONLY",
      sources: ["nse_current"]
    });

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "INIT",
      lastSuccessAt: new Date(dec2RunMs - 600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [baseMatangi, baseNoIgMainboard]
    };

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: dec2RunMs,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Matangi Rubber",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 9.68,
              qibSubX: 10.52,
              sNiiSubX: 14.11,
              bNiiSubX: 10.07,
              niiSubX: 11.42,
              retailSubX: 8.47,
              subUpdatedAtMs: igTs,
              hasExplicitTimestamp: true
            }
          ]
        },
        {
          sourceName: "nse_bid_details",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Matangi Rubber Limited",
              boardType: "MAINBOARD",
              source: "nse_bid_details",
              isAuthoritative: true,
              nseSymbol: "MATANGI",
              qibSubX: 3.51,
              niiSubX: 9.76,
              bNiiSubX: 8.09,
              sNiiSubX: 13.09,
              retailSubX: 7.12,
              totalSubX: 6.66,
              subUpdatedAtMs: nseTs,
              hasExplicitTimestamp: true
            },
            {
              companyName: "NSE Only Mainboard Limited",
              boardType: "MAINBOARD",
              source: "nse_bid_details",
              isAuthoritative: true,
              nseSymbol: "NSEONLY",
              qibSubX: 2.1,
              niiSubX: 4.5,
              retailSubX: 3.2,
              totalSubX: 3.1,
              subUpdatedAtMs: nseTs,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const matangi = store.bundle!.ipos.find((i) => i.id === "matangi-rubber-mainboard")!;
    // Headline stays 9.68 from InvestorGain (never replaced by NSE 6.66)
    expect(matangi.totalSubX).toBe(9.68);
    expect(matangi.qibSubX).toBe(10.52);
    expect(matangi.sNiiSubX).toBe(14.11);
    expect(matangi.bNiiSubX).toBe(10.07);
    expect(matangi.niiSubX).toBe(11.42);
    expect(matangi.retailSubX).toBe(8.47);
    expect(matangi.subUpdatedAtMs).toBe(igTs);
    expect(matangi.subscriptionSource).toBe("investorgain");
    expect(matangi.subscriptionScope).toBe("COMBINED_NSE_BSE");
    // NSE goes ONLY into nseSubscription with scope "NSE_ONLY"
    expect(matangi.nseSubscription).toEqual({
      totalSubX: 6.66,
      qibSubX: 3.51,
      bNiiSubX: 8.09,
      sNiiSubX: 13.09,
      niiSubX: 9.76,
      retailSubX: 7.12,
      updatedAtMs: nseTs,
      scope: "NSE_ONLY"
    });

    // Mainboard with NO InvestorGain row: headline stays unknown (null), NSE stored ONLY in nseSubscription
    const nseOnlyMain = store.bundle!.ipos.find((i) => i.id === "nse-only-mainboard")!;
    expect(nseOnlyMain.totalSubX).toBeNull();
    expect(nseOnlyMain.qibSubX).toBeNull();
    expect(nseOnlyMain.subUpdatedAtMs).toBeNull();
    expect(nseOnlyMain.nseSubscription).toEqual({
      totalSubX: 3.1,
      qibSubX: 2.1,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: 4.5,
      retailSubX: 3.2,
      updatedAtMs: nseTs,
      scope: "NSE_ONLY"
    });

    // Informational merge_conflict logged, choosing IG 9.68 over NSE_ONLY 6.66
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const conflictLog = parsedLogs.find(
      (e) => e.event === "merge_conflict" && e.id === "matangi-rubber-mainboard"
    );
    expect(conflictLog).toMatchObject({
      event: "merge_conflict",
      field: "totalSubX",
      chosen: "9.68",
      chosenSource: "investorgain_subscription"
    });

    // Follow-up run: (a) IG sends internally inconsistent total 25.00 outside [8.47, 11.42] -> rejected & logged
    // (b) IG sends lower cumulative value 8.50 -> must NOT drop stored 9.68
    const sanityLogs: string[] = [];
    const laterMs = dec2RunMs + 30 * 60_000;
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: laterMs,
      log: (line) => sanityLogs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Matangi Rubber",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 25.0,
              qibSubX: 10.52,
              niiSubX: 11.42,
              retailSubX: 8.47,
              subUpdatedAtMs: laterMs,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });
    expect(store.bundle!.ipos.find((i) => i.id === "matangi-rubber-mainboard")!.totalSubX).toBe(9.68);
    expect(
      sanityLogs
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .some((e) => e.event === "subscriptionInconsistent" && e.rejectedTotalSubX === 25)
    ).toBe(true);

    // Cumulative non-drop check for same source (IG sends lower 8.50 -> stays 9.68)
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: laterMs + 60_000,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Matangi Rubber",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 8.5,
              qibSubX: 9.0,
              niiSubX: 10.0,
              retailSubX: 7.5,
              subUpdatedAtMs: laterMs + 60_000,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });
    const afterDropAttempt = store.bundle!.ipos.find((i) => i.id === "matangi-rubber-mainboard")!;
    expect(afterDropAttempt.totalSubX).toBe(9.68);
    expect(afterDropAttempt.qibSubX).toBe(10.52);
    expect(afterDropAttempt.retailSubX).toBe(8.47);
  });

  it("SME headline always comes from InvestorGain (never series SM ipo-bid-details even if newer), uses nse_subscription totalSubX only as fallback when IG has no row, and BSE SME uses IG only", () => {
    const dec2RunMs = istDateToUtcMs(2026, 12, 2)! + 11 * 60 * 60 * 1000;
    const igTs = Date.UTC(2026, 11, 2, 4, 30, 0); // 10:00 IST
    const newerNseTs = Date.UTC(2026, 11, 2, 4, 50, 11); // 10:20:11 IST (newer)

    const nseSmeItem = makeExistingItem({
      id: "ajpack-packaging-sme",
      companyName: "Ajpack Packaging Limited",
      normalizedKey: "ajpack packaging",
      boardType: "SME",
      smeExchange: "NSE_SME",
      status: "LIVE",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      listingDate: "08 Dec 2026",
      nseSymbol: "AJPACK",
      qibSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      totalSubX: null,
      subUpdatedAtMs: null
    });

    const bseSmeItem = makeExistingItem({
      id: "antala-industries-sme",
      companyName: "Antala Industries Limited",
      normalizedKey: "antala industries",
      boardType: "SME",
      smeExchange: "BSE_SME",
      status: "LIVE",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      listingDate: "08 Dec 2026",
      qibSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      totalSubX: null,
      subUpdatedAtMs: null
    });

    const noIgSmeItem = makeExistingItem({
      id: "fallback-sme-sme",
      companyName: "Fallback SME Limited",
      normalizedKey: "fallback sme",
      boardType: "SME",
      smeExchange: "NSE_SME",
      status: "LIVE",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      listingDate: "08 Dec 2026",
      nseSymbol: "FALLSME",
      qibSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      totalSubX: null,
      subUpdatedAtMs: null
    });

    // Case 1: NSE SME with newer nse_bid_details AND InvestorGain -> InvestorGain ALWAYS wins as headline!
    const res = patchCatalogWithIncrementalUpdates(
      [nseSmeItem, bseSmeItem, noIgSmeItem],
      [
        {
          companyName: "Ajpack Packaging",
          boardType: "SME",
          smeExchange: "NSE_SME",
          source: "investorgain_subscription",
          qibSubX: 1.5,
          niiSubX: 3.0,
          retailSubX: 4.5,
          employeeSubX: 0.9,
          totalSubX: 3.1,
          subUpdatedAtMs: igTs,
          hasExplicitTimestamp: true
        },
        {
          companyName: "Ajpack Packaging Limited",
          boardType: "SME",
          smeExchange: "NSE_SME",
          source: "nse_bid_details",
          nseSeries: "SM",
          isAuthoritative: true,
          nseSymbol: "AJPACK",
          qibSubX: 2.2,
          niiSubX: 4.8,
          retailSubX: 6.4,
          totalSubX: 5.1,
          subUpdatedAtMs: newerNseTs,
          hasExplicitTimestamp: true
        },
        // BSE SME: IG + newer NSE -> BSE SME must ignore NSE and keep IG only!
        {
          companyName: "Antala Industries",
          boardType: "SME",
          smeExchange: "BSE_SME",
          source: "investorgain_subscription",
          niiSubX: 2.1,
          retailSubX: 3.9,
          totalSubX: 3.0,
          subUpdatedAtMs: igTs,
          hasExplicitTimestamp: true
        },
        {
          companyName: "Antala Industries Limited",
          boardType: "SME",
          source: "nse_bid_details",
          isAuthoritative: true,
          niiSubX: 9.0,
          retailSubX: 9.5,
          totalSubX: 9.2,
          subUpdatedAtMs: newerNseTs,
          hasExplicitTimestamp: true
        },
        // Fallback SME: NO InvestorGain row -> uses nse_subscription (current-issue list) totalSubX ONLY
        {
          companyName: "Fallback SME Limited",
          boardType: "SME",
          smeExchange: "NSE_SME",
          source: "nse_subscription",
          isAuthoritative: true,
          nseSymbol: "FALLSME",
          totalSubX: 4.25,
          subUpdatedAtMs: newerNseTs,
          hasExplicitTimestamp: false
        }
      ],
      dec2RunMs
    );

    const ajpack = res.ipos.find((i) => i.id === "ajpack-packaging-sme")!;
    expect(ajpack).toMatchObject({
      totalSubX: 3.1,
      qibSubX: 1.5,
      niiSubX: 3.0,
      retailSubX: 4.5,
      employeeSubX: 0.9,
      subUpdatedAtMs: igTs,
      subTotalSource: "investorgain_subscription",
      subscriptionSource: "investorgain",
      subscriptionScope: "COMPLETE"
    });

    const antala = res.ipos.find((i) => i.id === "antala-industries-sme")!;
    expect(antala).toMatchObject({
      totalSubX: 3.0,
      niiSubX: 2.1,
      retailSubX: 3.9,
      subUpdatedAtMs: igTs,
      subTotalSource: "investorgain_subscription",
      subscriptionSource: "investorgain",
      subscriptionScope: "COMPLETE"
    });
    expect(antala.nseSubscription).toBeUndefined();

    const fallbackSme = res.ipos.find((i) => i.id === "fallback-sme-sme")!;
    expect(fallbackSme).toMatchObject({
      totalSubX: null,
      qibSubX: null,
      niiSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      subUpdatedAtMs: null
    });
    expect(fallbackSme.subscriptionSource).toBeUndefined();
    expect(fallbackSme.subscriptionScope).toBeUndefined();
    expect(
      res.subscriptionNseIgnored.some(
        (n) => n.id === "fallback-sme-sme" && n.source === "nse_subscription"
      )
    ).toBe(true);
  });

  it("refreshes a closed IPO once after 17:30 IST on closing day, once on next morning, then freezes subscription values against lower, blank, or missing rows", async () => {
    const closeDay = istDateToUtcMs(2026, 12, 3)!; // Thu 03 Dec 2026
    const closingEvening1815 = closeDay + 18 * 60 * 60 * 1000 + 15 * 60 * 1000;
    const nextMorning0830 = closeDay + DAY_MS + 8 * 60 * 60 * 1000 + 30 * 60 * 1000;
    const nextAfternoon1400 = closeDay + DAY_MS + 14 * 60 * 60 * 1000;
    const eveningIgTs = parseOrdinalIstTimestampMs("3rd Dec 18:05", closingEvening1815)!;
    const morningIgTs = parseOrdinalIstTimestampMs("4th Dec 08:15", nextMorning0830)!;

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "BEFORE_CLOSE",
      lastSuccessAt: new Date(closeDay + 16 * 60 * 60 * 1000).toISOString(),
      sourcesOk: ["investorgain_catalog", "investorgain_subscription"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "closing-hero-mainboard",
          companyName: "Closing Hero Limited",
          normalizedKey: "closing hero",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          allotmentDate: "04 Dec 2026",
          listingDate: "08 Dec 2026",
          qibSubX: 12.0,
          sNiiSubX: 9.0,
          bNiiSubX: 11.0,
          niiSubX: 10.3,
          retailSubX: 6.5,
          totalSubX: 9.8,
          subUpdatedAtMs: closeDay + 16 * 60 * 60 * 1000,
          subTotalSource: "investorgain_subscription",
          lastSeenAtMs: closeDay + 16 * 60 * 60 * 1000,
          sources: ["investorgain_catalog", "investorgain_subscription"]
        }),
        ...Array.from({ length: 8 }, (_, idx) =>
          makeExistingItem({
            id: `upcoming-peer-${idx}-mainboard`,
            companyName: `Upcoming Peer ${idx} Limited`,
            normalizedKey: `upcoming peer ${idx}`,
            status: "UPCOMING",
            openDate: "07 Dec 2026",
            closeDate: "09 Dec 2026",
            allotmentDate: "10 Dec 2026",
            listingDate: "14 Dec 2026",
            lastSeenAtMs: closeDay + 16 * 60 * 60 * 1000
          })
        )
      ]
    };
    store.meta = {
      updatedAt: "META",
      lastRunMode: "all",
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      lastCatalogRunAt: new Date(closingEvening1815 - 10 * 60 * 1000)
    };

    // 1. Closing day 18:15 IST (> 17:30 IST): triggers ONE evening post-close subscription refresh even in "all" mode
    const eveningSummary = await runSyncPipeline({
      store,
      runMode: "all",
      nowMs: closingEvening1815,
      log: () => {},
      fetchSources: async (phases) => {
        expect(phases.runSubscription).toBe(true);
        return [
          {
            sourceName: "investorgain_subscription",
            kind: "subscription",
            ok: true,
            ipoRecords: [],
            subscriptionRecords: [
              {
                companyName: "Closing Hero Limited",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                qibSubX: 14.5,
                sNiiSubX: 10.2,
                bNiiSubX: 12.8,
                niiSubX: 11.9,
                retailSubX: 7.4,
                totalSubX: 11.4,
                subUpdatedAtMs: eveningIgTs,
                hasExplicitTimestamp: true
              }
            ]
          }
        ];
      }
    });
    expect(eveningSummary.wroteBundle).toBe(true);
    expect(store.bundle!.ipos[0]).toMatchObject({
      totalSubX: 11.4,
      qibSubX: 14.5,
      retailSubX: 7.4,
      subPostCloseEveningRefreshed: true
    });
    expect(store.bundle!.ipos[0].subFrozen).toBeFalsy();

    // 2. Next morning 08:30 IST: triggers ONE next-morning final refresh and then FREEZES subscription
    store.meta = {
      ...store.meta,
      lastCatalogRunAt: new Date(nextMorning0830 - 10 * 60 * 1000)
    };
    const morningSummary = await runSyncPipeline({
      store,
      runMode: "all",
      nowMs: nextMorning0830,
      log: () => {},
      fetchSources: async (phases) => {
        expect(phases.runSubscription).toBe(true);
        return [
          {
            sourceName: "investorgain_subscription",
            kind: "subscription",
            ok: true,
            ipoRecords: [],
            subscriptionRecords: [
              {
                companyName: "Closing Hero Limited",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                qibSubX: 15.1,
                sNiiSubX: 10.6,
                bNiiSubX: 13.0,
                niiSubX: 12.2,
                retailSubX: 7.8,
                totalSubX: 11.9,
                subUpdatedAtMs: morningIgTs,
                hasExplicitTimestamp: true
              }
            ]
          }
        ];
      }
    });
    expect(morningSummary.wroteBundle).toBe(true);
    expect(store.bundle!.ipos[0]).toMatchObject({
      totalSubX: 11.9,
      qibSubX: 15.1,
      retailSubX: 7.8,
      subNextMorningRefreshed: true,
      subFrozen: true
    });

    // 3. Subsequent run (afternoon): InvestorGain drops the IPO or sends lower/blank values -> frozen values stay intact!
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: nextAfternoon1400,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Closing Hero Limited",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              qibSubX: 0,
              retailSubX: 1.0,
              totalSubX: 2.0,
              subUpdatedAtMs: nextAfternoon1400,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });
    expect(store.bundle!.ipos[0]).toMatchObject({
      totalSubX: 11.9,
      qibSubX: 15.1,
      sNiiSubX: 10.6,
      bNiiSubX: 13.0,
      niiSubX: 12.2,
      retailSubX: 7.8,
      subUpdatedAtMs: morningIgTs,
      subFrozen: true
    });
  });

  it("compares the 50% data-loss guard against the cleaned, deduplicated base count so purging junk & duplicates never aborts", async () => {
    const store = new InMemorySyncStore();
    // Raw stored list has 10 records: 4 valid + 3 junk + 3 duplicates -> cleaned base count is 4!
    // Without cleaning before the 50% guard, writing 4 items vs 10 (< 50%) would falsely abort.
    const validRecords = [
      { id: "delta-one-mainboard", name: "Delta One Limited", key: "delta one" },
      { id: "delta-two-mainboard", name: "Delta Two Limited", key: "delta two" },
      { id: "delta-three-mainboard", name: "Delta Three Limited", key: "delta three" },
      { id: "delta-four-mainboard", name: "Delta Four Limited", key: "delta four" }
    ];

    store.bundle = {
      version: 1,
      updatedAt: "DIRTY_10",
      lastSuccessAt: new Date(NOW_MS - 3_600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        ...validRecords.map((r, i) =>
          makeExistingItem({
            id: r.id,
            companyName: r.name,
            normalizedKey: r.key,
            openDate: istDateOffset(i),
            closeDate: istDateOffset(i + 2),
            allotmentDate: istDateOffset(i + 3),
            listingDate: istDateOffset(i + 6)
          })
        ),
        // 3 duplicates of valid records
        makeExistingItem({
          id: "delta-one-dup-mainboard",
          companyName: "Delta One (India)",
          normalizedKey: "delta one india",
          openDate: istDateOffset(0),
          closeDate: istDateOffset(2)
        }),
        makeExistingItem({
          id: "delta-two-dup-mainboard",
          companyName: "Delta Two",
          normalizedKey: "delta two",
          openDate: istDateOffset(1),
          closeDate: istDateOffset(3)
        }),
        makeExistingItem({
          id: "delta-three-dup-mainboard",
          companyName: "Delta Three",
          normalizedKey: "delta three",
          openDate: istDateOffset(2),
          closeDate: istDateOffset(4)
        }),
        // 3 junk records
        makeExistingItem({
          id: "junk-1-mainboard",
          companyName: "Crystal Crop Protection IPO[email protected] (2.21%)",
          normalizedKey: "crystal crop"
        }),
        makeExistingItem({
          id: "junk-2-sme",
          companyName: "Watrana Rentals NSE SME[email protected] (-0.82%)",
          normalizedKey: "watrana rentals",
          boardType: "SME"
        }),
        makeExistingItem({
          id: "junk-3-sme",
          companyName: "Johnsoncab Electricals BSE SME[email protected] (19.25%)",
          normalizedKey: "johnsoncab electricals",
          boardType: "SME"
        })
      ]
    };

    const cleanedPreview = cleanAndDedupeBaseList(store.bundle.ipos, NOW_MS);
    expect(cleanedPreview.junkPurged).toBe(3);
    expect(cleanedPreview.duplicatesMerged).toBe(3);
    expect(cleanedPreview.cleaned).toHaveLength(4);

    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: validRecords.map((r, i) => ({
            companyName: r.name,
            boardType: "MAINBOARD" as const,
            source: "investorgain_catalog",
            openDate: istDateOffset(i),
            closeDate: istDateOffset(i + 2),
            allotmentDate: istDateOffset(i + 3),
            listingDate: istDateOffset(i + 6),
            priceLow: 275,
            priceHigh: 289,
            lotSize: 51,
            issueSizeCr: 2900
          })),
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.abortedByDataLossGuard).toBe(false);
    expect(summary.wroteBundle).toBe(true);
    expect(summary.ipoCount).toBe(4);
    expect(summary.junkPurged).toBe(3);
    expect(summary.duplicatesMerged).toBe(3);
    expect(store.bundle?.ipos).toHaveLength(4);

    // Pre-write assertion throws if two items share an id or canonical name
    expect(() =>
      assertNoDuplicatesBeforeWrite([
        makeExistingItem({ id: "dup-id", companyName: "First Co Ltd" }),
        makeExistingItem({ id: "dup-id", companyName: "Second Co Ltd" })
      ])
    ).toThrow(/duplicate id/i);

    expect(() =>
      assertNoDuplicatesBeforeWrite([
        makeExistingItem({ id: "id-a", companyName: "Monomark Engineering (India) Limited" }),
        makeExistingItem({ id: "id-b", companyName: "Monomark Engineering" })
      ])
    ).toThrow(/duplicate canonical/i);
  });
});

describe("NSE set validity, Encube stale-combined rule, unknown-is-null, clean source names & ipowatch timeout", () => {
  it("AJPACK real case: rejects invalid NSE SM set (total 0, qib 0, nii 0, retail null) and keeps complete InvestorGain set while logging nseSetRejected", async () => {
    const dec2RunMs = istDateToUtcMs(2026, 12, 2)! + 11 * 60 * 60 * 1000;
    const igTs = Date.UTC(2026, 11, 2, 4, 30, 0); // 10:00 IST
    const newerNseTs = Date.UTC(2026, 11, 2, 4, 50, 0); // 10:20 IST (newer)

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(dec2RunMs - 30 * 60_000).toISOString(),
      lastSuccessAt: new Date(dec2RunMs - 30 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "ajpack-packaging-sme",
          companyName: "Ajpack Packaging Limited",
          normalizedKey: "ajpack packaging",
          boardType: "SME",
          smeExchange: "NSE_SME",
          status: "LIVE",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          listingDate: "08 Dec 2026",
          nseSymbol: "AJPACK",
          qibSubX: null,
          bNiiSubX: null,
          sNiiSubX: null,
          niiSubX: null,
          retailSubX: null,
          employeeSubX: null,
          totalSubX: null,
          subUpdatedAtMs: null,
          lastSeenAtMs: dec2RunMs - 30 * 60_000
        })
      ]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: dec2RunMs,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Ajpack Packaging",
              boardType: "SME",
              smeExchange: "NSE_SME",
              source: "investorgain_subscription",
              totalSubX: 9.33,
              qibSubX: 11.65,
              sNiiSubX: 6.31,
              bNiiSubX: 8.31,
              niiSubX: 7.64,
              retailSubX: 8.75,
              subUpdatedAtMs: igTs,
              hasExplicitTimestamp: true
            }
          ]
        },
        {
          sourceName: "nse_bid_details",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Ajpack Packaging Limited",
              boardType: "SME",
              smeExchange: "NSE_SME",
              source: "nse_bid_details",
              isAuthoritative: true,
              nseSymbol: "AJPACK",
              totalSubX: 0,
              qibSubX: 0,
              niiSubX: 0,
              retailSubX: undefined,
              subUpdatedAtMs: newerNseTs,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });

    const ajpack = store.bundle!.ipos.find((i) => i.id === "ajpack-packaging-sme")!;
    expect(ajpack).toMatchObject({
      totalSubX: 9.33,
      qibSubX: 11.65,
      sNiiSubX: 6.31,
      bNiiSubX: 8.31,
      niiSubX: 7.64,
      retailSubX: 8.75,
      employeeSubX: null,
      subUpdatedAtMs: igTs,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMPLETE"
    });

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const rejectedLog = parsedLogs.find((e) => e.event === "nseSetRejected");
    expect(rejectedLog).toBeDefined();
    expect(rejectedLog).toMatchObject({
      event: "nseSetRejected",
      id: "ajpack-packaging-sme"
    });
    expect(typeof rejectedLog!.reason).toBe("string");
    expect(String(rejectedLog!.reason).length).toBeGreaterThan(0);

    // Also verify other invalid NSE shapes are rejected:
    // (a) total > 0 while all categories are 0 or null
    const allZeroCats = patchCatalogWithIncrementalUpdates(
      [
        makeExistingItem({
          id: "zero-cats-sme",
          companyName: "Zero Cats SME",
          normalizedKey: "zero cats",
          boardType: "SME",
          smeExchange: "NSE_SME",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          qibSubX: null,
          bNiiSubX: null,
          sNiiSubX: null,
          niiSubX: null,
          retailSubX: null,
          employeeSubX: null,
          totalSubX: null,
          subUpdatedAtMs: null
        })
      ],
      [
        {
          companyName: "Zero Cats SME",
          boardType: "SME",
          smeExchange: "NSE_SME",
          source: "investorgain_subscription",
          totalSubX: 4.0,
          qibSubX: 3.0,
          niiSubX: 4.5,
          retailSubX: 5.0,
          subUpdatedAtMs: igTs,
          hasExplicitTimestamp: true
        },
        {
          companyName: "Zero Cats SME",
          boardType: "SME",
          smeExchange: "NSE_SME",
          source: "nse_bid_details",
          totalSubX: 6.0,
          qibSubX: 0,
          niiSubX: 0,
          retailSubX: 0,
          subUpdatedAtMs: newerNseTs,
          hasExplicitTimestamp: true
        }
      ],
      dec2RunMs
    );
    expect(allZeroCats.ipos[0].totalSubX).toBe(4.0);
    expect(allZeroCats.ipos[0].subscriptionSource).toBe("investorgain");
    expect(allZeroCats.nseSetsRejected).toHaveLength(1);
    expect(allZeroCats.nseSetsRejected[0].reason).toMatch(/all_categories_zero_or_null/);

    // (b) totalSubX outside [min, max] of non-null categories beyond 5% tolerance
    const outOfBounds = patchCatalogWithIncrementalUpdates(
      [
        makeExistingItem({
          id: "oob-sme",
          companyName: "Out Of Bounds SME",
          normalizedKey: "out of bounds",
          boardType: "SME",
          smeExchange: "NSE_SME",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          qibSubX: null,
          bNiiSubX: null,
          sNiiSubX: null,
          niiSubX: null,
          retailSubX: null,
          employeeSubX: null,
          totalSubX: null,
          subUpdatedAtMs: null
        })
      ],
      [
        {
          companyName: "Out Of Bounds SME",
          boardType: "SME",
          smeExchange: "NSE_SME",
          source: "investorgain_subscription",
          totalSubX: 3.5,
          qibSubX: 2.0,
          niiSubX: 4.0,
          retailSubX: 4.5,
          subUpdatedAtMs: igTs,
          hasExplicitTimestamp: true
        },
        {
          companyName: "Out Of Bounds SME",
          boardType: "SME",
          smeExchange: "NSE_SME",
          source: "nse_bid_details",
          totalSubX: 12.0,
          qibSubX: 2.5,
          niiSubX: 3.5,
          retailSubX: 4.5,
          subUpdatedAtMs: newerNseTs,
          hasExplicitTimestamp: true
        }
      ],
      dec2RunMs
    );
    expect(outOfBounds.ipos[0].totalSubX).toBe(3.5);
    expect(outOfBounds.ipos[0].subscriptionSource).toBe("investorgain");
    expect(outOfBounds.nseSetsRejected).toHaveLength(1);
    expect(outOfBounds.nseSetsRejected[0].reason).toMatch(/total_outside_category_bounds/);
  });

  it("Encube NSE-never-headline rule: keeps Mainboard headline on InvestorGain COMBINED_NSE_BSE even when NSE is higher/newer, storing NSE only in nseSubscription", async () => {
    const dec2RunMs = istDateToUtcMs(2026, 12, 2)! + 11 * 60 * 60 * 1000;
    const igOldTs = Date.UTC(2026, 11, 2, 4, 30, 0); // 10:00 IST
    const nseNewerTs = Date.UTC(2026, 11, 2, 4, 50, 0); // 10:20 IST
    const igNewestTs = Date.UTC(2026, 11, 2, 5, 10, 0); // 10:40 IST

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(dec2RunMs - 30 * 60_000).toISOString(),
      lastSuccessAt: new Date(dec2RunMs - 30 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "encube-ethicals-mainboard",
          companyName: "Encube Ethicals Limited",
          normalizedKey: "encube ethicals",
          boardType: "MAINBOARD",
          status: "LIVE",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          listingDate: "08 Dec 2026",
          nseSymbol: "ENCUBE",
          qibSubX: null,
          bNiiSubX: null,
          sNiiSubX: null,
          niiSubX: null,
          retailSubX: null,
          employeeSubX: null,
          totalSubX: null,
          subUpdatedAtMs: null,
          lastSeenAtMs: dec2RunMs - 30 * 60_000
        })
      ]
    };

    const run1Logs: string[] = [];
    // Run 1: IG has 0.02 (10:00), NSE has valid 0.05 (10:20) -> headline stays IG with COMBINED_NSE_BSE; NSE goes to nseSubscription
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: dec2RunMs,
      log: (line) => run1Logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Encube Ethicals",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 0.02,
              qibSubX: 0.0,
              niiSubX: 0.01,
              retailSubX: 0.04,
              subUpdatedAtMs: igOldTs,
              hasExplicitTimestamp: true
            }
          ]
        },
        {
          sourceName: "nse_bid_details",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Encube Ethicals Limited",
              boardType: "MAINBOARD",
              source: "nse_bid_details",
              isAuthoritative: true,
              nseSymbol: "ENCUBE",
              totalSubX: 0.05,
              qibSubX: 0.01,
              niiSubX: 0.04,
              retailSubX: 0.09,
              subUpdatedAtMs: nseNewerTs,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });

    const afterRun1 = store.bundle!.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(afterRun1).toMatchObject({
      totalSubX: 0.02,
      qibSubX: 0.0,
      niiSubX: 0.01,
      retailSubX: 0.04,
      subUpdatedAtMs: igOldTs,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE"
    });
    expect(afterRun1.nseSubscription).toMatchObject({
      totalSubX: 0.05,
      updatedAtMs: nseNewerTs,
      scope: "NSE_ONLY"
    });
    const ignoredLog = run1Logs
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "subscriptionNseIgnored");
    expect(ignoredLog).toMatchObject({
      event: "subscriptionNseIgnored",
      id: "encube-ethicals-mainboard",
      source: "nse_bid_details",
      values: { totalSubX: 0.05, qibSubX: 0.01, niiSubX: 0.04, retailSubX: 0.09 }
    });

    // Run 2: InvestorGain updates at 10:40 with combined 0.12 -> headline updates cleanly to 0.12 + COMBINED_NSE_BSE
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: dec2RunMs + 25 * 60_000,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Encube Ethicals",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 0.12,
              qibSubX: 0.03,
              niiSubX: 0.09,
              retailSubX: 0.21,
              subUpdatedAtMs: igNewestTs,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });

    const afterRun2 = store.bundle!.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(afterRun2).toMatchObject({
      totalSubX: 0.12,
      qibSubX: 0.03,
      niiSubX: 0.09,
      retailSubX: 0.21,
      subUpdatedAtMs: igNewestTs,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE"
    });
  });

  it("writes unknown subscription values and subUpdatedAtMs as null, keeps literal 0.00 as 0, and never overwrites known values with an older snapshot", () => {
    const nov30Noon = istDateToUtcMs(2026, 11, 30)! + 12 * 60 * 60 * 1000;
    const tNew = Date.UTC(2026, 10, 30, 5, 30, 0);
    const tOld = Date.UTC(2026, 10, 30, 4, 0, 0);

    // 1. Never-fetched catalog IPO & closed-before-tracking IPO -> all subscription fields and subUpdatedAtMs are null
    const catalogOnly = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Never Fetched Corp",
          boardType: "MAINBOARD",
          source: "investorgain_catalog",
          openDate: "30 Nov 2026",
          closeDate: "02 Dec 2026",
          priceLow: 100,
          priceHigh: 110,
          lotSize: 100
        },
        {
          companyName: "Closed Untracked Corp",
          boardType: "MAINBOARD",
          source: "investorgain_catalog",
          openDate: "20 Nov 2026",
          closeDate: "22 Nov 2026",
          allotmentDate: "25 Nov 2026",
          listingDate: "02 Dec 2026",
          priceLow: 100,
          priceHigh: 110,
          lotSize: 100
        }
      ],
      [],
      nov30Noon
    );
    for (const item of catalogOnly.ipos) {
      expect(item.totalSubX).toBeNull();
      expect(item.qibSubX).toBeNull();
      expect(item.bNiiSubX).toBeNull();
      expect(item.sNiiSubX).toBeNull();
      expect(item.niiSubX).toBeNull();
      expect(item.retailSubX).toBeNull();
      expect(item.employeeSubX).toBeNull();
      expect(item.subUpdatedAtMs).toBeNull();
    }

    // 2. Literal "0.00" stays 0 while blank cells stay null
    const subHtml = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><div class="mono-num"><a href="/subscription/never-fetched/1901/" title="Never Fetched Corp">Never Fetched Corp</a><br><span class="badge bg-secondary">IPO</span></div></td>
            <td data-label="Total"><div class="mono-num"><b>0.00</b><br><small><b>30th Nov 11:00</b></small></div></td>
            <td data-label="QIB"><div class="mono-num">0.00</div></td>
            <td data-label="SHNI"><div class="mono-num"></div></td>
            <td data-label="BHNI"><div class="mono-num">-</div></td>
            <td data-label="NII"><div class="mono-num">0.00</div></td>
            <td data-label="RII"><div class="mono-num">0.00</div></td>
          </tr>
        </tbody>
      </table>
    `;
    const parsed = parseInvestorGainSubscriptionHtmlWithDebug(
      subHtml,
      "investorgain_subscription",
      nov30Noon
    );
    const afterZeroFetch = patchCatalogWithIncrementalUpdates(
      catalogOnly.ipos,
      parsed.records,
      nov30Noon
    );
    const nf = afterZeroFetch.ipos.find((i) => i.companyName === "Never Fetched Corp")!;
    expect(nf.totalSubX).toBe(0);
    expect(nf.qibSubX).toBe(0);
    expect(nf.niiSubX).toBe(0);
    expect(nf.retailSubX).toBe(0);
    expect(nf.sNiiSubX).toBeNull();
    expect(nf.bNiiSubX).toBeNull();
    expect(nf.employeeSubX).toBeNull();
    expect(nf.subUpdatedAtMs).toBe(tNew);

    // 3. Known value (3.25 at tNew) must NOT be overwritten by an older explicit snapshot (1.10 at tOld)
    const afterKnown = patchCatalogWithIncrementalUpdates(
      afterZeroFetch.ipos,
      [
        {
          companyName: "Never Fetched Corp",
          boardType: "MAINBOARD",
          source: "investorgain_subscription",
          totalSubX: 3.25,
          qibSubX: 2.0,
          niiSubX: 3.5,
          retailSubX: 4.0,
          subUpdatedAtMs: tNew,
          hasExplicitTimestamp: true
        }
      ],
      nov30Noon
    );
    const afterOlder = patchCatalogWithIncrementalUpdates(
      afterKnown.ipos,
      [
        {
          companyName: "Never Fetched Corp",
          boardType: "MAINBOARD",
          source: "investorgain_subscription",
          totalSubX: 1.1,
          qibSubX: 0.5,
          niiSubX: 1.0,
          retailSubX: 1.5,
          subUpdatedAtMs: tOld,
          hasExplicitTimestamp: true
        }
      ],
      nov30Noon + 60_000
    );
    const preserved = afterOlder.ipos.find((i) => i.companyName === "Never Fetched Corp")!;
    expect(preserved.totalSubX).toBe(3.25);
    expect(preserved.qibSubX).toBe(2.0);
    expect(preserved.niiSubX).toBe(3.5);
    expect(preserved.retailSubX).toBe(4.0);
    expect(preserved.subUpdatedAtMs).toBe(tNew);
  });

  it("ensures no source ID contains 'gmp' in disabled lists, fetched sources, logs, or stored items, and renames legacy gmp source names", async () => {
    expect(DISABLED_SOURCES.some((s) => /gmp/i.test(s))).toBe(false);

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV",
      lastSuccessAt: new Date(NOW_MS - 600_000).toISOString(),
      sourcesOk: ["investorgain_gmp_html", "ipowatch_gmp"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          sources: ["investorgain_gmp_html", "ipowatch_gmp"],
          subscriptionSource: "investorgain",
          subscriptionScope: "COMBINED_NSE_BSE"
        })
      ]
    };

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_gmp_html",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Acme Solar Ltd",
              boardType: "MAINBOARD",
              source: "investorgain_gmp_html",
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              allotmentDate: "28 Nov 2026",
              listingDate: "02 Dec 2026",
              priceLow: 275,
              priceHigh: 289,
              lotSize: 51,
              issueSizeCr: 2900
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    expect(summary.sourcesOk.some((s) => /gmp/i.test(s))).toBe(false);
    expect(summary.sourcesOk).toContain("investorgain_catalog_html");
    expect(store.bundle!.sourcesOk.some((s) => /gmp/i.test(s))).toBe(false);

    const item = store.bundle!.ipos[0];
    expect(item.sources.some((s) => /gmp/i.test(s))).toBe(false);
    expect(item.sources).toContain("investorgain_catalog_html");
    expect(item.sources).toContain("ipowatch_dates");

    for (const line of logs) {
      expect(line).not.toMatch(/gmp/i);
    }
  });

  it("fetches ipowatch_upcoming with a 15 second timeout and 1 retry, and emits zero gmp source IDs", async () => {
    const fetchCalls: Array<{ url: string; options?: { timeoutMs?: number; maxRetries?: number } }> = [];
    const stubClient = {
      fetchText: async (url: string, options?: { timeoutMs?: number; maxRetries?: number }) => {
        fetchCalls.push({ url, options });
        return { ok: false, status: 404, body: "", contentType: "", error: "HTTP 404" };
      },
      fetchNseJson: async () => ({
        ok: false,
        status: 403,
        body: "",
        contentType: "",
        error: "HTTP 403"
      })
    } as unknown as PoliteHttpClient;

    const results = await fetchAllEnabledSources(
      stubClient,
      new GeminiFallbackExtractor(undefined),
      { runCatalog: true, runSubscription: true },
      NOW_MS,
      () => {}
    );

    expect(results.some((r) => /gmp/i.test(r.sourceName))).toBe(false);
    const ipowatchCall = fetchCalls.find((c) => c.url.includes("ipowatch.in/upcoming-ipo-list"));
    expect(ipowatchCall).toBeDefined();
    expect(IPOWATCH_UPCOMING_TIMEOUT_MS).toBe(15_000);
    expect(IPOWATCH_UPCOMING_MAX_RETRIES).toBe(1);
    expect(ipowatchCall!.options).toMatchObject({
      timeoutMs: 15_000,
      maxRetries: 1
    });
  });

  it("exact real A J Packaging NSE SM payload + InvestorGain row: rejects bids-with-zero-multiples NSE set, keeps IG headline (9.33 / 11.65 / 6.31 / 8.31 / 7.64 / 8.75), and stores NSE_BIDS_ONLY informational bid counts", async () => {
    const dec3RunMs = istDateToUtcMs(2026, 12, 3)! + 19 * 60 * 60 * 1000 + 5 * 60 * 1000;
    const igTs = Date.UTC(2026, 11, 3, 12, 30, 0); // 18:00 IST (older than NSE 19:00:48)
    const expectedNseTs = Date.UTC(2026, 11, 3, 13, 30, 48); // 03-Dec-2026 19:00:48 IST

    const ajPackagingSmJson = JSON.stringify({
      data: [
        {
          category: "Category",
          noOfSharesOffered: "No. of Shares Offered",
          noOfTime: "No. of times",
          noOfsharesBid: "No. of Shares Bid",
          srNo: "Sr. No."
        },
        {
          category: "Qualified Institutional Buyers(QIBs)",
          noOfSharesOffered: "0",
          noOfTime: "0.00",
          noOfsharesBid: "11980800",
          srNo: "1"
        },
        { category: "DFI", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "400000", srNo: "1(a)" },
        { category: "MF", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "5000000", srNo: "1(b)" },
        { category: "FII", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "6000000", srNo: "1(c)" },
        { category: "Others", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "580800", srNo: "1(d)" },
        {
          category: "Non Institutional Investors",
          noOfSharesOffered: "0",
          noOfTime: "0.00",
          noOfsharesBid: "17536800",
          srNo: "2"
        },
        {
          category: "b) Non Institutional Investors (Bid amount of more than Ten Lakh Rupees)",
          noOfSharesOffered: "0",
          noOfTime: "0.00",
          noOfsharesBid: "13536800",
          srNo: "2.1"
        },
        { category: "Corporates", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "8000000", srNo: "2.1(a)" },
        { category: "Individuals", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "5000000", srNo: "2.1(b)" },
        { category: "Others", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "536800", srNo: "2.1(c)" },
        {
          category: "a) Non Institutional Investors (Bid amount of more than Two Lakh Rupees and upto Ten Lakh Rupees)",
          noOfSharesOffered: "0",
          noOfTime: "0.00",
          noOfsharesBid: "4000000",
          srNo: "2.2"
        },
        { category: "Corporates", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "1500000", srNo: "2.2(a)" },
        { category: "Individuals", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "2000000", srNo: "2.2(b)" },
        { category: "Others", noOfSharesOffered: "", noOfTime: "", noOfsharesBid: "500000", srNo: "2.2(c)" },
        {
          category: "Total",
          noOfSharesOffered: "0.0",
          noOfTime: "0.00",
          noOfsharesBid: "2.95176E7",
          srNo: null
        }
      ],
      updateTime: "Updated as on 03-Dec-2026 19:00:48 hrs"
    });

    const parsedNse = parseNseBidDetailsPayload(
      ajPackagingSmJson,
      {
        symbol: "AJPACK",
        companyName: "A J Packaging Limited",
        boardType: "SME",
        smeExchange: "NSE_SME",
        series: "SM"
      },
      "nse_bid_details",
      dec3RunMs
    );
    expect(parsedNse).not.toBeNull();
    expect(parsedNse!.multiples).toEqual({
      qibSubX: null,
      niiSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      totalSubX: null
    });
    expect(parsedNse!.bids.totalBid).toBe(29517600);

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(dec3RunMs - 30 * 60_000).toISOString(),
      lastSuccessAt: new Date(dec3RunMs - 30 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "a-j-packaging-sme",
          companyName: "A J Packaging Limited",
          normalizedKey: "a j packaging",
          boardType: "SME",
          smeExchange: "NSE_SME",
          status: "LIVE",
          openDate: "01 Dec 2026",
          closeDate: "03 Dec 2026",
          listingDate: "08 Dec 2026",
          nseSymbol: "AJPACK",
          qibSubX: null,
          bNiiSubX: null,
          sNiiSubX: null,
          niiSubX: null,
          retailSubX: null,
          employeeSubX: null,
          totalSubX: null,
          subUpdatedAtMs: null,
          lastSeenAtMs: dec3RunMs - 30 * 60_000
        })
      ]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: dec3RunMs,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "A J Packaging",
              boardType: "SME",
              smeExchange: "NSE_SME",
              source: "investorgain_subscription",
              totalSubX: 9.33,
              qibSubX: 11.65,
              sNiiSubX: 6.31,
              bNiiSubX: 8.31,
              niiSubX: 7.64,
              retailSubX: 8.75,
              subUpdatedAtMs: igTs,
              hasExplicitTimestamp: true
            }
          ]
        },
        {
          sourceName: "nse_bid_details",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [parsedNse!.record]
        }
      ]
    });

    const aj = store.bundle!.ipos.find((i) => i.id === "a-j-packaging-sme")!;
    // Headline comes 100% from InvestorGain page A
    expect(aj).toMatchObject({
      totalSubX: 9.33,
      qibSubX: 11.65,
      sNiiSubX: 6.31,
      bNiiSubX: 8.31,
      niiSubX: 7.64,
      retailSubX: 8.75,
      employeeSubX: null,
      subUpdatedAtMs: igTs,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMPLETE"
    });
    // Raw SME bid counts kept inside nseSubscription with scope NSE_BIDS_ONLY and all multiples null
    expect(aj.nseSubscription).toEqual({
      totalSubX: null,
      qibSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: null,
      retailSubX: null,
      qibBid: 11980800,
      niiBid: 17536800,
      bNiiBid: 13536800,
      sNiiBid: 4000000,
      totalBid: 29517600,
      updatedAtMs: expectedNseTs,
      scope: "NSE_BIDS_ONLY"
    });

    // NSE set validity rejection logged with reason
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const rejectedLog = parsedLogs.find(
      (e) => e.event === "nseSetRejected" && e.id === "a-j-packaging-sme"
    );
    expect(rejectedLog).toBeDefined();
    expect(rejectedLog!.reason).toBe("bids_positive_but_multiple_zero_or_unknown");
  });
});






