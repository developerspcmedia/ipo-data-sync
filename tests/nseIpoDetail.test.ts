import { afterEach, describe, expect, it, vi } from "vitest";
import { PoliteHttpClient } from "../src/http.js";
import {
  applyNseIpoDetailsToBundle,
  applyRegistrarOverridesWithStats,
  DEFAULT_MAX_IPOS_ACTIVE,
  DEFAULT_MAX_IPOS_LISTED,
  selectRelevantIpos
} from "../src/merge.js";
import { parseNseBrlms, parseNseIpoDetailJson, parseNseIssueSizeSplit } from "../src/parsers/nse.js";
import { parseRegistrarOverrides } from "../src/registrars.js";
import {
  buildNseIpoDetailReferer,
  buildNseIpoDetailUrl,
  fetchAllEnabledSources,
  fetchNseIpoDetailsForActiveIpos,
  MAX_NSE_IPO_DETAIL_CALLS_PER_RUN
} from "../src/sources.js";
import { GeminiFallbackExtractor } from "../src/geminiFallback.js";
import type { IpoBundleItem, IpoOverrideRecord } from "../src/types.js";

const NOW_MS = Date.parse("2026-12-22T06:00:00Z"); // 11:30 IST

function makeActiveItem(
  overrides: Partial<IpoBundleItem> & { id: string; companyName: string }
): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "SME",
    status: "LIVE",
    openDate: "21 Dec 2026",
    closeDate: "23 Dec 2026",
    allotmentDate: "24 Dec 2026",
    listingDate: "28 Dec 2026",
    priceLow: 95,
    priceHigh: 100,
    lastRealPriceLow: 95,
    lastRealPriceHigh: 100,
    lotSize: 1200,
    issueSizeCr: 70,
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
    lastSeenAtMs: NOW_MS,
    ...overrides
  };
}

function makeResponse(
  status: number,
  body: string,
  headersObj: Record<string, string> = { "content-type": "application/json" }
): Response {
  return new Response(body, { status, headers: headersObj });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parseNseIpoDetailJson", () => {
  it("parses Harit (HARITIND, SME) fixture accurately without exposing RHP archive URL", () => {
    const haritJson = JSON.stringify({
      issueInfo: {
        dataList: [
          { title: "  Face Value ", value: "Rs.10 per Equity Share" },
          {
            title: "Issue Size",
            value: "Fresh Issue of Equity Shares aggregating upto Rs. 6999.84 Lakhs"
          },
          {
            title: "Book Running Lead Managers",
            value: "Indorient Financial Services Limited"
          },
          {
            title: "Name of the Registrar",
            value: "Bigshare Services Private Limited"
          },
          {
            title: "IPO Market Timings",
            value:
              "Bidding Timings on Issue Days 10:00 A.M. to 5:00 P.M. | Bidding Timings on Issue Closure upto 4:00 P.M."
          },
          {
            title: "Cut-off time for UPI Mandate Confirmation",
            value: "5:00 PM on Issue Closing Date"
          },
          {
            title: "Red Herring Prospectus",
            value: "https://nsearchives.nseindia.com/corporate/ixbrl/HARITIND_RHP.pdf"
          }
        ]
      }
    });

    const parsed = parseNseIpoDetailJson(haritJson, {
      symbol: "HARITIND",
      series: "SM",
      companyName: "Harit Industries Limited",
      boardType: "SME"
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.symbol).toBe("HARITIND");
    expect(parsed!.series).toBe("SM");
    expect(parsed!.faceValue).toBe(10);
    expect(parsed!.issueSizeParsed).toBe(true);
    expect(parsed!.freshIssueCr).toBeCloseTo(69.9984, 4);
    expect(parsed!.ofsCr).toBe(0);
    expect(parsed!.brlms).toEqual(["Indorient Financial Services Limited"]);
    expect(parsed!.detectedRegistrarName).toBe("Bigshare Services");
    expect(parsed!.bidCloseTimeIst).toBe("16:00");
    expect(parsed!.upiCutoffTimeIst).toBe("17:00");
    expect(parsed!.rhpArchiveFound).toBe(true);
    expect(parsed!.rhpArchiveHost).toBe("nsearchives.nseindia.com");
    expect(JSON.stringify(parsed)).not.toContain("HARITIND_RHP.pdf");
  });

  it("parses Offer for Sale and Crore units and splits multiple BRLMs", () => {
    const json = JSON.stringify({
      issueInfo: {
        dataList: [
          { title: "face value", value: "₹2 per Equity Share" },
          {
            title: "issue size",
            value:
              "Fresh Issue of 10,00,000 Equity Shares aggregating up to Rs. 250.50 Crore and Offer for Sale of 5,00,000 Equity Shares aggregating up to Rs. 120.25 Cr"
          },
          {
            title: "book running lead managers",
            value: "ICICI Securities Limited, Axis Capital Limited; JM Financial Limited and Kotak Mahindra Capital Company Limited"
          },
          {
            title: "red herring prospectus",
            value: "https://evil.example.com/fake-rhp.pdf"
          }
        ]
      }
    });

    const parsed = parseNseIpoDetailJson(json, {
      symbol: "TESTMAIN",
      series: "EQ",
      companyName: "Test Mainboard Limited",
      boardType: "MAINBOARD"
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.faceValue).toBe(2);
    expect(parsed!.freshIssueCr).toBe(250.5);
    expect(parsed!.ofsCr).toBe(120.25);
    expect(parsed!.brlms).toEqual([
      "ICICI Securities Limited",
      "Axis Capital Limited",
      "JM Financial Limited",
      "Kotak Mahindra Capital Company Limited"
    ]);
    expect(parsed!.rhpArchiveFound).toBe(false);
    expect(parsed!.rhpArchiveHost).toBe("evil.example.com");

    const ofsOnly = parseNseIssueSizeSplit(
      "Offer for Sale of Equity Shares aggregating up to Rs. 1,450.25 Crores"
    );
    expect(ofsOnly).toEqual({
      freshIssueCr: 0,
      ofsCr: 1450.25,
      parsed: true
    });

    const unparseable = parseNseIssueSizeSplit("Up to 15,00,000 Equity Shares");
    expect(unparseable).toEqual({
      freshIssueCr: null,
      ofsCr: null,
      parsed: false
    });
  });

  it("handles missing titles and null values without crashing", () => {
    const partialJson = JSON.stringify({
      issueInfo: {
        dataList: [
          { title: null, value: "ignored" },
          { title: "Face Value", value: null },
          { title: "Issue Size", value: undefined },
          null,
          { title: "Unknown Title", value: "Something" }
        ]
      }
    });
    expect(
      parseNseIpoDetailJson(partialJson, {
        symbol: "EMPTYCO",
        series: "EQ",
        companyName: "Empty Co"
      })
    ).toBeNull();

    expect(
      parseNseIpoDetailJson("{}", {
        symbol: "EMPTYCO",
        series: "EQ",
        companyName: "Empty Co"
      })
    ).toBeNull();

    expect(
      parseNseIpoDetailJson("not-json", {
        symbol: "EMPTYCO",
        series: "EQ",
        companyName: "Empty Co"
      })
    ).toBeNull();
  });
});

describe("applyNseIpoDetailsToBundle", () => {
  it("gives NSE official offer facts precedence over aggregator values and logs offerFactsFromNse, while never writing RHP URL", () => {
    const item = makeActiveItem({
      id: "harit-industries-sme",
      companyName: "Harit Industries Limited",
      nseSymbol: "HARITIND",
      issueSizeCr: 70,
      faceValue: 5,
      freshIssueCr: 65,
      ofsCr: 5
    });

    const logs: string[] = [];
    const res = applyNseIpoDetailsToBundle(
      [item],
      [
        {
          symbol: "HARITIND",
          series: "SM",
          companyName: "Harit Industries Limited",
          boardType: "SME",
          faceValue: 10,
          issueSizeParsed: true,
          freshIssueCr: 69.9984,
          ofsCr: null,
          brlms: ["Indorient Financial Services Limited"],
          bidCloseTimeIst: "16:00",
          upiCutoffTimeIst: "17:00",
          rhpArchiveFound: true,
          rhpArchiveHost: "nsearchives.nseindia.com"
        }
      ],
      [],
      undefined,
      NOW_MS,
      (line) => logs.push(line)
    );

    const updated = res.items[0];
    expect(updated.faceValue).toBe(10);
    expect(updated.freshIssueCr).toBe(69.9984);
    expect(updated.ofsCr).toBeNull();
    expect(updated.brlms).toEqual(["Indorient Financial Services Limited"]);
    expect(updated.bidCloseTimeIst).toBe("16:00");
    expect(updated.upiCutoffTimeIst).toBe("17:00");
    expect(updated.rhpUrl).toBeUndefined();
    expect(res.appliedIds).toEqual(["harit-industries-sme"]);

    const events = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const offerEvents = events.filter((e) => e.event === "offerFactsFromNse");
    expect(offerEvents).toHaveLength(1);
    expect(offerEvents[0]).toEqual({
      event: "offerFactsFromNse",
      id: "harit-industries-sme",
      symbol: "HARITIND",
      faceValue: 10,
      freshIssueCr: 69.9984,
      ofsCr: null,
      brlmsCount: 1,
      bidCloseTimeIst: "16:00",
      upiCutoffTimeIst: "17:00"
    });
  });

  it("enforces ±1% issueSizeCr sanity check and sets both freshIssueCr and ofsCr to null on mismatch", () => {
    const item = makeActiveItem({
      id: "mismatch-co-mainboard",
      companyName: "Mismatch Co",
      boardType: "MAINBOARD",
      nseSymbol: "MISMATCH",
      issueSizeCr: 100,
      freshIssueCr: 80,
      ofsCr: 20
    });

    const logs: string[] = [];
    const res = applyNseIpoDetailsToBundle(
      [item],
      [
        {
          symbol: "MISMATCH",
          series: "EQ",
          companyName: "Mismatch Co",
          boardType: "MAINBOARD",
          issueSizeParsed: true,
          freshIssueCr: 50,
          ofsCr: 10, // sum 60 != 100 (±1%)
          rhpArchiveFound: false
        }
      ],
      [],
      undefined,
      NOW_MS,
      (line) => logs.push(line)
    );

    expect(res.items[0].freshIssueCr).toBeNull();
    expect(res.items[0].ofsCr).toBeNull();
    const events = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.some((e) => e.event === "nse_ipo_detail_issue_size_mismatch")).toBe(true);
  });

  it("keeps registrar override intact when NSE registrar differs and logs registrarMismatch", () => {
    const baseItem = makeActiveItem({
      id: "harit-industries-sme",
      companyName: "Harit Industries Limited",
      nseSymbol: "HARITIND",
      registrarName: "KFin Technologies",
      registrarUrl: "https://ipostatus.kfintech.com/"
    });

    const fileOverrides = parseRegistrarOverrides({
      "Harit Industries Limited": "KFin Technologies"
    });
    const firestoreOverrides: IpoOverrideRecord[] = [];
    const afterReg = applyRegistrarOverridesWithStats(
      [baseItem],
      firestoreOverrides,
      fileOverrides,
      NOW_MS
    ).items;

    const logs: string[] = [];
    const res = applyNseIpoDetailsToBundle(
      afterReg,
      [
        {
          symbol: "HARITIND",
          series: "SM",
          companyName: "Harit Industries Limited",
          boardType: "SME",
          issueSizeParsed: false,
          freshIssueCr: null,
          ofsCr: null,
          registrarRaw: "Bigshare Services Private Limited",
          detectedRegistrarName: "Bigshare Services",
          rhpArchiveFound: false
        }
      ],
      firestoreOverrides,
      fileOverrides,
      NOW_MS,
      (line) => logs.push(line)
    );

    expect(res.items[0].registrarName).toBe("KFin Technologies");
    expect(res.items[0].registrarUrl).toBe("https://ipostatus.kfintech.com/");
    expect(res.registrarMismatchCount).toBe(1);

    const events = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "registrarMismatch",
        id: "harit-industries-sme",
        nseRegistrar: "Bigshare Services",
        currentRegistrar: "KFin Technologies",
        isOverride: true
      })
    );
  });
});

describe("fetchNseIpoDetailsForActiveIpos & catalog-only wiring", () => {
  it("caps HTTP calls at 15, logs single nse_ipo_detail summary, skips BSE_SME-only, and never leaks cookies on failure", async () => {
    const calledUrls: string[] = [];
    const logs: string[] = [];

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      calledUrls.push(url);
      if (
        url === "https://www.nseindia.in/" ||
        url === "https://www.nseindia.in/market-data/all-upcoming-issues-ipo"
      ) {
        return makeResponse(200, "<html>ok</html>", {
          "content-type": "text/html",
          "set-cookie": "nsit=SUPER_SECRET_COOKIE; Path=/"
        });
      }
      if (url.includes("symbol=FAIL1")) {
        return makeResponse(500, "server error detail body for FAIL1");
      }
      return makeResponse(
        200,
        JSON.stringify({
          issueInfo: {
            dataList: [
              { title: "Face Value", value: "Rs.10 per Equity Share" },
              { title: "Book Running Lead Managers", value: "Axis Capital Limited" }
            ]
          }
        })
      );
    });
    vi.stubGlobal("fetch", mockFetch);

    const client = new PoliteHttpClient({
      minHostDelayMs: 0,
      nseBaseUrl: "https://www.nseindia.in",
      log: (line) => logs.push(line)
    });

    const targets = [
      { symbol: "BSESME", companyName: "BSE Only SME", boardType: "SME" as const, smeExchange: "BSE_SME" as const },
      { symbol: "FAIL1", companyName: "Fail One", boardType: "MAINBOARD" as const },
      ...Array.from({ length: 18 }, (_, i) => ({
        symbol: `SYM${i + 1}`,
        companyName: `Company ${i + 1}`,
        boardType: "MAINBOARD" as const
      }))
    ];

    const records = await fetchNseIpoDetailsForActiveIpos(
      client,
      targets,
      (line) => logs.push(line),
      null,
      MAX_NSE_IPO_DETAIL_CALLS_PER_RUN
    );

    const detailCalls = calledUrls.filter((u) => u.includes("/api/ipo-detail"));
    expect(detailCalls).toHaveLength(15);
    expect(detailCalls.some((u) => u.includes("BSESME"))).toBe(false);
    expect(records).toHaveLength(14); // 1 failed + 14 succeeded = 15 calls

    expect(buildNseIpoDetailUrl("HARITIND", "SM", "https://www.nseindia.in")).toBe(
      "https://www.nseindia.in/api/ipo-detail?symbol=HARITIND&series=SM"
    );
    expect(buildNseIpoDetailReferer("HARITIND", "SM", "https://www.nseindia.in")).toBe(
      "https://www.nseindia.in/market-data/issue-information?symbol=HARITIND&series=SM&type=Active"
    );

    const events = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const summaryEvents = events.filter((e) => e.event === "nse_ipo_detail");
    expect(summaryEvents).toHaveLength(1);
    expect(summaryEvents[0]).toEqual({
      event: "nse_ipo_detail",
      attempted: 15,
      ok: 14,
      failed: 1,
      fieldCoverage: {
        faceValue: 14,
        issueSize: 0,
        brlm: 14,
        registrar: 0,
        timings: 0,
        rhp: 0
      }
    });
    expect(logs.join("\n")).not.toContain("SUPER_SECRET_COOKIE");
  });

  it("does NOT call /api/ipo-detail on subscription-only runs", async () => {
    const calledUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      calledUrls.push(url);
      if (
        url === "https://www.nseindia.in/" ||
        url === "https://www.nseindia.in/market-data/all-upcoming-issues-ipo"
      ) {
        return makeResponse(200, "<html>ok</html>", { "content-type": "text/html" });
      }
      return makeResponse(200, "[]");
    });
    vi.stubGlobal("fetch", mockFetch);

    const client = new PoliteHttpClient({
      minHostDelayMs: 0,
      nseBaseUrl: "https://www.nseindia.in",
      log: () => {}
    });
    const gemini = new GeminiFallbackExtractor({ apiKey: "" });

    await fetchAllEnabledSources(
      client,
      gemini,
      { runCatalog: false, runSubscription: true },
      NOW_MS,
      () => {},
      [{ symbol: "HARITIND", companyName: "Harit Industries Limited", boardType: "SME" }],
      "SM",
      [],
      [
        makeActiveItem({
          id: "harit-industries-sme",
          companyName: "Harit Industries Limited",
          nseSymbol: "HARITIND"
        })
      ]
    );

    expect(calledUrls.some((u) => u.includes("/api/ipo-detail"))).toBe(false);
  });
});

describe("BRLM quotes, million/mn issue size, unparsed log, and active cap 30", () => {
  it("strips surrounding quote characters and extra spaces from BRLM list", () => {
    const raw =
      '"JM Financial Limited, IIFL Capital Services Limited, Kotak Mahindra Capital Company Limited, UBS Securities India Private Limited"';
    expect(parseNseBrlms(raw)).toEqual([
      "JM Financial Limited",
      "IIFL Capital Services Limited",
      "Kotak Mahindra Capital Company Limited",
      "UBS Securities India Private Limited"
    ]);

    expect(parseNseBrlms("“Alpha Capital”, 'Beta Securities', \"Gamma Ltd.\"")).toEqual([
      "Alpha Capital",
      "Beta Securities",
      "Gamma Ltd"
    ]);
  });

  it("parses million/mn units (Million / 10 = Cr) and logs nse_issue_size_unparsed without guessing when markers missing", () => {
    expect(
      parseNseIssueSizeSplit(
        "Fresh Issue aggregating up to Rs. 500 Million and Offer for Sale aggregating up to Rs. 125.5 mn"
      )
    ).toEqual({
      freshIssueCr: 50,
      ofsCr: 12.55,
      parsed: true
    });

    const longUnparsed = `Up to 10,00,000 Equity Shares of face value Rs. 10 each ${"x".repeat(320)}`;
    const logs: string[] = [];
    const parsed = parseNseIpoDetailJson(
      JSON.stringify({
        issueInfo: {
          dataList: [{ title: "Issue Size", value: longUnparsed }]
        }
      }),
      {
        symbol: "NOGUESS",
        series: "EQ",
        companyName: "No Guess Limited"
      },
      (line) => logs.push(line)
    );

    expect(parsed).not.toBeNull();
    expect(parsed!.issueSizeParsed).toBe(false);
    expect(parsed!.freshIssueCr).toBeNull();
    expect(parsed!.ofsCr).toBeNull();

    const events = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toEqual([
      {
        event: "nse_issue_size_unparsed",
        symbol: "NOGUESS",
        series: "EQ",
        raw: longUnparsed.slice(0, 300)
      }
    ]);
  });

  it("keeps 30 of 31 active IPOs (DEFAULT_MAX_IPOS_ACTIVE=30, listed=30) and never drops LIVE or CLOSED-not-listed", () => {
    expect(DEFAULT_MAX_IPOS_ACTIVE).toBe(30);
    expect(DEFAULT_MAX_IPOS_LISTED).toBe(30);

    // 10 LIVE + 5 CLOSED-not-listed + 16 UPCOMING = 31 active
    const liveItems = Array.from({ length: 10 }, (_, idx) =>
      makeActiveItem({
        id: `live-${idx + 1}-mainboard`,
        companyName: `Live Corp ${idx + 1}`,
        boardType: "MAINBOARD",
        status: "LIVE",
        openDate: "21 Dec 2026",
        closeDate: "23 Dec 2026",
        allotmentDate: "24 Dec 2026",
        listingDate: "28 Dec 2026"
      })
    );
    const closedItems = Array.from({ length: 5 }, (_, idx) =>
      makeActiveItem({
        id: `closed-${idx + 1}-mainboard`,
        companyName: `Closed Corp ${idx + 1}`,
        boardType: "MAINBOARD",
        status: "CLOSED",
        openDate: "16 Dec 2026",
        closeDate: "18 Dec 2026",
        allotmentDate: "21 Dec 2026",
        listingDate: "23 Dec 2026"
      })
    );
    const upcomingItems = Array.from({ length: 16 }, (_, idx) => {
      const openDay = 24 + Math.min(idx, 10);
      const isJan = openDay > 31;
      const openDate = isJan ? `0${openDay - 31} Jan 2027` : `${openDay} Dec 2026`;
      const closeDate = isJan ? `0${openDay - 29} Jan 2027` : `${Math.min(31, openDay + 2)} Dec 2026`;
      return makeActiveItem({
        id: `upcoming-${String(idx + 1).padStart(2, "0")}-mainboard`,
        companyName: `Upcoming Corp ${idx + 1}`,
        boardType: "MAINBOARD",
        status: "UPCOMING",
        openDate,
        closeDate,
        allotmentDate: "",
        listingDate: ""
      });
    });

    const result = selectRelevantIpos([...liveItems, ...closedItems, ...upcomingItems], NOW_MS);
    expect(result.stats.maxIposActive).toBe(30);
    expect(result.stats.activeCount).toBe(30);
    expect(result.stats.droppedByReason.overActiveCap).toBe(1);
    expect(result.activeDroppedByCap).toHaveLength(1);
    expect(result.activeDroppedByCap[0].id).toMatch(/^upcoming-/);

    for (const live of liveItems) {
      expect(result.ipos.some((i) => i.id === live.id)).toBe(true);
    }
    for (const closed of closedItems) {
      expect(result.ipos.some((i) => i.id === closed.id)).toBe(true);
    }

    // Even when LIVE count alone exceeds 30, zero LIVE IPOs are dropped; only UPCOMING is dropped.
    const thirtyOneLive = Array.from({ length: 31 }, (_, idx) =>
      makeActiveItem({
        id: `overflow-live-${idx + 1}-mainboard`,
        companyName: `Overflow Live ${idx + 1}`,
        boardType: "MAINBOARD",
        status: "LIVE",
        openDate: "21 Dec 2026",
        closeDate: "23 Dec 2026",
        allotmentDate: "24 Dec 2026",
        listingDate: "28 Dec 2026"
      })
    );
    const extraUpcoming = makeActiveItem({
      id: "extra-upcoming-mainboard",
      companyName: "Extra Upcoming Corp",
      boardType: "MAINBOARD",
      status: "UPCOMING",
      openDate: "29 Dec 2026",
      closeDate: "31 Dec 2026",
      allotmentDate: "",
      listingDate: ""
    });
    const overflowRes = selectRelevantIpos([...thirtyOneLive, extraUpcoming], NOW_MS);
    expect(overflowRes.stats.activeCount).toBe(31);
    expect(overflowRes.activeDroppedByCap).toEqual([
      { id: "extra-upcoming-mainboard", companyName: "Extra Upcoming Corp" }
    ]);
    for (const live of thirtyOneLive) {
      expect(overflowRes.ipos.some((i) => i.id === live.id)).toBe(true);
    }
  });
});

describe("Fresh/OFS conversion from Equity Shares using priceHigh & 2% sanity", () => {
  it("parses Eco Fuel (60,02,400 x 108 = 64.826, OFS 0)", () => {
    const res = parseNseIssueSizeSplit(
      "Fresh Issue of up to 60,02,400 Equity Shares",
      108
    );
    expect(res.parsed).toBe(true);
    expect(res.freshIssueCr).toBeCloseTo(64.826, 3);
    expect(res.ofsCr).toBe(0);
  });

  it("parses Krishna (90,00,000 and 9,00,000 x 136 = 122.4 + 12.24) ignoring bracket anchor shares", () => {
    const res = parseNseIssueSizeSplit(
      "Fresh Issue of up to 90,00,000 Equity Shares and offer for sale of up to 9,00,000 Equity Shares (including Anchor Allocation portion of 29,70,000 Equity Shares)",
      136
    );
    expect(res).toEqual({
      freshIssueCr: 122.4,
      ofsCr: 12.24,
      parsed: true
    });
  });

  it("parses APPL (western commas in both Fresh and OFS)", () => {
    const res = parseNseIssueSizeSplit(
      "Fresh Issue aggregating up to 1,200,000 Equity Shares and Offer for Sale of up to 300,000 Equity Shares",
      250
    );
    expect(res).toEqual({
      freshIssueCr: 30,
      ofsCr: 7.5,
      parsed: true
    });
  });

  it("parses Carlsberg (OFS only -> fresh 0, ofs 3672.80)", () => {
    const res = parseNseIssueSizeSplit(
      "Offer for Sale of up to 4,59,10,000 Equity Shares (including Anchor Allocation portion of 1,37,73,000 Equity Shares)",
      800
    );
    expect(res).toEqual({
      freshIssueCr: 0,
      ofsCr: 3672.8,
      parsed: true
    });
  });

  it("parses Ujin (mixed ₹ amount on one marker and shares on the other)", () => {
    const res = parseNseIssueSizeSplit(
      "Fresh Issue aggregating up to Rs. 45 Crore and Offer for Sale of up to 5,00,000 Equity Shares",
      100
    );
    expect(res).toEqual({
      freshIssueCr: 45,
      ofsCr: 5,
      parsed: true
    });
  });

  it("never counts anchor shares inside brackets and skips conversion when priceHigh <= 0", () => {
    const onlyBracketShares = parseNseIssueSizeSplit(
      "Fresh Issue of Equity Shares (including Anchor Allocation portion of 15,00,000 Equity Shares)",
      120
    );
    expect(onlyBracketShares).toEqual({
      freshIssueCr: null,
      ofsCr: null,
      parsed: false
    });

    const missingPrice = parseNseIssueSizeSplit(
      "Fresh Issue of up to 60,02,400 Equity Shares",
      0
    );
    expect(missingPrice).toEqual({
      freshIssueCr: null,
      ofsCr: null,
      parsed: false
    });

    const mixedWithoutPrice = parseNseIssueSizeSplit(
      "Fresh Issue aggregating up to Rs. 45 Crore and Offer for Sale of up to 5,00,000 Equity Shares",
      undefined
    );
    expect(mixedWithoutPrice).toEqual({
      freshIssueCr: 45,
      ofsCr: null,
      parsed: true
    });
  });

  it("resolves share-based issueSizeRaw via item.priceHigh in applyNseIpoDetailsToBundle and enforces ±2% sanity", () => {
    const ecoFuel = makeActiveItem({
      id: "eco-fuel-sme",
      companyName: "Eco Fuel Systems (India) Limited",
      nseSymbol: "ECOFUEL",
      priceLow: 102,
      priceHigh: 108,
      issueSizeCr: 64.83
    });

    const withinTwoPct = makeActiveItem({
      id: "within-2pct-mainboard",
      companyName: "Within Two Pct Ltd",
      boardType: "MAINBOARD",
      nseSymbol: "WITHIN2",
      priceLow: 95,
      priceHigh: 100,
      issueSizeCr: 100
    });

    const outsideTwoPct = makeActiveItem({
      id: "outside-2pct-mainboard",
      companyName: "Outside Two Pct Ltd",
      boardType: "MAINBOARD",
      nseSymbol: "OUT2",
      priceLow: 95,
      priceHigh: 100,
      issueSizeCr: 100,
      freshIssueCr: 80,
      ofsCr: 20
    });

    const logs: string[] = [];
    const res = applyNseIpoDetailsToBundle(
      [ecoFuel, withinTwoPct, outsideTwoPct],
      [
        {
          symbol: "ECOFUEL",
          series: "SM",
          companyName: "Eco Fuel Systems (India) Limited",
          boardType: "SME",
          issueSizeRaw: "Fresh Issue of up to 60,02,400 Equity Shares",
          issueSizeParsed: false,
          freshIssueCr: null,
          ofsCr: null,
          rhpArchiveFound: false
        },
        {
          symbol: "WITHIN2",
          series: "EQ",
          companyName: "Within Two Pct Ltd",
          boardType: "MAINBOARD",
          issueSizeRaw: "Fresh Issue aggregating up to Rs. 101.5 Crore",
          issueSizeParsed: true,
          freshIssueCr: 101.5,
          ofsCr: 0,
          rhpArchiveFound: false
        },
        {
          symbol: "OUT2",
          series: "EQ",
          companyName: "Outside Two Pct Ltd",
          boardType: "MAINBOARD",
          issueSizeRaw: "Fresh Issue aggregating up to Rs. 103 Crore",
          issueSizeParsed: true,
          freshIssueCr: 103,
          ofsCr: 0,
          rhpArchiveFound: false
        }
      ],
      [],
      undefined,
      NOW_MS,
      (line) => logs.push(line)
    );

    const updatedEco = res.items.find((i) => i.id === "eco-fuel-sme")!;
    expect(updatedEco.freshIssueCr).toBeCloseTo(64.826, 3);
    expect(updatedEco.ofsCr).toBe(0);

    const updatedWithin = res.items.find((i) => i.id === "within-2pct-mainboard")!;
    expect(updatedWithin.freshIssueCr).toBe(101.5);
    expect(updatedWithin.ofsCr).toBe(0);

    const updatedOutside = res.items.find((i) => i.id === "outside-2pct-mainboard")!;
    expect(updatedOutside.freshIssueCr).toBeNull();
    expect(updatedOutside.ofsCr).toBeNull();
  });
});

