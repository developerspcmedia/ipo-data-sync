import { describe, expect, it } from "vitest";
import {
  istDateToUtcMs,
  parseDateRange,
  parseOrdinalIstTimestampMs,
  splitConcatenatedSubTotalAndTimestamp
} from "../src/dates.js";
import { GeminiFallbackExtractor } from "../src/geminiFallback.js";
import { parseInvestorGainNameBadge } from "../src/normalize.js";
import { parseGmpRupees, parsePriceBand } from "../src/parsers/helpers.js";
import {
  extractTrimmedTablesText,
  hasHtmlTable,
  parseHtmlGmpTables,
  parseHtmlSubscriptionTables,
  parseInvestorGainGmpHtml,
  parseInvestorGainSubscriptionHtml,
  parseIpoWatchGmpPageHtml,
  parseIpoWatchUpcomingHtml
} from "../src/parsers/htmlTables.js";
import {
  parseInvestorGainJson,
  parseInvestorGainSubscriptionJson
} from "../src/parsers/investorgain.js";
import {
  extractNseBidDetailCategories,
  parseNseIpoJson,
  parseNseSubscriptionJson
} from "../src/parsers/nse.js";

const REF_MS = istDateToUtcMs(2026, 11, 27)! + 12 * 60 * 60 * 1000;

describe("InvestorGain JSON parsers", () => {
  it("parses InvestorGain GMP JSON with HTML badges, negative GMP, and dates", () => {
    const fixture = JSON.stringify({
      reportTableData: [
        {
          "~ipo_name": "<a href='/ipo/acme'>Acme Solar Holdings Ltd IPO</a>",
          "~IPO_Category": "IPO",
          Price: "₹275 to ₹289",
          Lot: "51",
          "IPO Size": "₹2,900.00 Cr",
          "~gmp": "<b>₹42</b> (14.5%)",
          "GMP Updated": "27-Nov-2026 11:30",
          Open: "25-Nov-2026",
          Close: "27-Nov-2026",
          "BoA Dt": "28-Nov-2026",
          Listing: "02-Dec-2026",
          Registrar: "KFin Technologies Ltd",
          Status: "Open"
        },
        {
          "~ipo_name": "Sree Cosmetics Ltd",
          "~IPO_Category": "Mainboard",
          Price: "100 - 110",
          Lot: "135",
          "~gmp": "₹-15 (-13.6%)",
          Open: "26 Nov 2026",
          Close: "28 Nov 2026"
        },
        {
          "~ipo_name": "Apex Precision Components (NSE SME)",
          "~IPO_Category": "SME",
          Price: "80",
          Lot: "1600",
          "~gmp": "₹25",
          Open: "25 Nov 2026",
          Close: "27 Nov 2026"
        }
      ]
    });

    const rows = parseInvestorGainJson(fixture, "investorgain_gmp", REF_MS);
    expect(rows).toHaveLength(3);

    expect(rows[0]).toMatchObject({
      companyName: "Acme Solar Holdings Ltd",
      boardType: "MAINBOARD",
      priceLow: 275,
      priceHigh: 289,
      lotSize: 51,
      issueSizeCr: 2900,
      gmpRupees: 42,
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      allotmentDate: "28 Nov 2026",
      listingDate: "02 Dec 2026",
      registrarName: "KFin Technologies Ltd"
    });

    // "Cosmetics" contains "sme" substring but MUST be MAINBOARD
    expect(rows[1].companyName).toBe("Sree Cosmetics Ltd");
    expect(rows[1].boardType).toBe("MAINBOARD");
    expect(rows[1].gmpRupees).toBe(-15);

    expect(rows[2].boardType).toBe("SME");
    expect(rows[2].lotSize).toBe(1600);
  });

  it("parses InvestorGain Subscription JSON including B-HNI and S-HNI", () => {
    const fixture = JSON.stringify({
      reportTableData: [
        {
          Name: "Acme Solar Holdings Ltd IPO",
          "~IPO_Category": "IPO",
          QIB: "12.45x",
          BNII: "18.20",
          SNII: "9.55",
          RII: "4.10x",
          Emp: "1.25",
          Total: "8.92x",
          Updated: "27-Nov-2026 15:10"
        }
      ]
    });

    const rows = parseInvestorGainSubscriptionJson(
      fixture,
      "investorgain_subscription",
      REF_MS
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyName: "Acme Solar Holdings Ltd",
      boardType: "MAINBOARD",
      qibSubX: 12.45,
      bNiiSubX: 18.2,
      sNiiSubX: 9.55,
      retailSubX: 4.1,
      employeeSubX: 1.25,
      totalSubX: 8.92
    });
  });
});

describe("NSE JSON parsers", () => {
  it("parses NSE current issue JSON with authoritative flag and subscription numbers", () => {
    const fixture = JSON.stringify([
      {
        companyName: "Acme Solar Holdings Limited",
        series: "EQ",
        issueStartDate: "25-Nov-2026",
        issueEndDate: "27-Nov-2026",
        priceRange: "Rs.275 to Rs.289",
        minBidQuantity: "51",
        issueSizeCr: "2900",
        status: "Active",
        noOfTime: "9.15",
        qib: "13.02",
        nii: "15.40",
        retail: "4.35"
      },
      {
        companyName: "Micro Fab Engineers Limited",
        series: "SME",
        issueStartDate: "26-Nov-2026",
        issueEndDate: "28-Nov-2026",
        issuePrice: "95",
        lotSize: "1200",
        status: "Active"
      }
    ]);

    const ipos = parseNseIpoJson(fixture, "nse_current", REF_MS);
    expect(ipos).toHaveLength(2);
    expect(ipos[0]).toMatchObject({
      companyName: "Acme Solar Holdings Limited",
      boardType: "MAINBOARD",
      isAuthoritative: true,
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      priceLow: 275,
      priceHigh: 289,
      lotSize: 51
    });
    expect(ipos[1].boardType).toBe("SME");

    const subs = parseNseSubscriptionJson(fixture, "nse_subscription", REF_MS);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      companyName: "Acme Solar Holdings Limited",
      isAuthoritative: true,
      qibSubX: 13.02,
      bNiiSubX: 15.4,
      retailSubX: 4.35,
      totalSubX: 9.15
    });
  });
});

describe("Date range splitting, year inference, GMP null parsing, and badge stripping", () => {
  it("splits date ranges with en dash, hyphen, or 'to', with and without year, handling Dec -> Jan rollover", () => {
    // Explicit year with en dash U+2013
    expect(parseDateRange("1 Dec 2026 – 3 Dec 2026", REF_MS)).toEqual({
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026"
    });

    // Without year with hyphen
    expect(parseDateRange("25 Nov - 27 Nov", REF_MS)).toEqual({
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026"
    });

    // Without year with en dash and no spaces
    expect(parseDateRange("25 Nov–27 Nov", REF_MS)).toEqual({
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026"
    });

    // Dec -> Jan rollover when reference date is late December
    const decRefMs = istDateToUtcMs(2026, 12, 28)! + 10 * 60 * 60 * 1000;
    expect(parseDateRange("30 Dec – 2 Jan", decRefMs)).toEqual({
      openDate: "30 Dec 2026",
      closeDate: "02 Jan 2027"
    });

    // Dec -> Jan rollover when reference date is early January
    const janRefMs = istDateToUtcMs(2027, 1, 3)! + 10 * 60 * 60 * 1000;
    expect(parseDateRange("30 Dec – 2 Jan", janRefMs)).toEqual({
      openDate: "30 Dec 2026",
      closeDate: "02 Jan 2027"
    });

    // Placeholder dashes mean no date
    expect(parseDateRange("-", REF_MS)).toEqual({});
    expect(parseDateRange("—", REF_MS)).toEqual({});
  });

  it("parses signed GMP rupees and returns undefined (null/unknown) for '-', '--', '—', and '₹--'", () => {
    expect(parseGmpRupees("+₹1")).toBe(1);
    expect(parseGmpRupees("-₹5")).toBe(-5);
    expect(parseGmpRupees("₹0")).toBe(0);
    expect(parseGmpRupees("₹12 (6.7%) ↑ 20")).toBe(12);
    expect(parseGmpRupees("₹-8 (-3.2%) ↓")).toBe(-8);

    // Unknown/placeholder GMP MUST be undefined (never 0)
    expect(parseGmpRupees("-")).toBeUndefined();
    expect(parseGmpRupees("--")).toBeUndefined();
    expect(parseGmpRupees("—")).toBeUndefined();
    expect(parseGmpRupees("")).toBeUndefined();
    expect(parseGmpRupees("₹--")).toBeUndefined();
    expect(parseGmpRupees("₹-- (0%)")).toBeUndefined();
    expect(parseGmpRupees("₹-")).toBeUndefined();
  });

  it("strips InvestorGain trailing IPO/SME + status letter badges and determines boardType", () => {
    expect(parseInvestorGainNameBadge("Integris Medtech IPOU")).toEqual({
      companyName: "Integris Medtech",
      boardType: "MAINBOARD",
      statusLetter: "U"
    });
    expect(parseInvestorGainNameBadge("Acme Solar Holdings Ltd IPOC")).toEqual({
      companyName: "Acme Solar Holdings Ltd",
      boardType: "MAINBOARD",
      statusLetter: "C"
    });
    expect(parseInvestorGainNameBadge("Apex Precision NSE SMEO")).toEqual({
      companyName: "Apex Precision",
      boardType: "SME",
      statusLetter: "O"
    });
    expect(parseInvestorGainNameBadge("Shree Tech SMEU")).toEqual({
      companyName: "Shree Tech",
      boardType: "SME",
      statusLetter: "U"
    });
    expect(parseInvestorGainNameBadge("Sree Cosmetics Ltd IPOU")).toEqual({
      companyName: "Sree Cosmetics Ltd",
      boardType: "MAINBOARD",
      statusLetter: "U"
    });
  });
});

describe("A) IPOWatch Upcoming exact layout parser", () => {
  it("parses Mainboard & SME tables, en-dash date ranges, lot=1/'—' as unknown, heading boardType, and lot*price>50k fallback", () => {
    const html = `
      <html><body>
        <h2>Upcoming Mainboard IPOs</h2>
        <div class="wp-block-table">
          <table>
            <thead>
              <tr>
                <th>Company</th>
                <th>Dates</th>
                <th>Price Band</th>
                <th>Min Lot</th>
                <th>Subscription</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Matangi Rubber</td>
                <td>1 Dec 2026 – 3 Dec 2026</td>
                <td>₹163.00 - ₹172.00</td>
                <td>87</td>
                <td>—</td>
                <td>Upcoming</td>
                <td>—</td>
              </tr>
              <tr>
                <td>Nova Pharma Ltd</td>
                <td>25 Nov – 27 Nov</td>
                <td>₹200 - ₹210</td>
                <td>1</td>
                <td>4.25x</td>
                <td>Open</td>
                <td>Apply</td>
              </tr>
            </tbody>
          </table>
        </div>

        <h2>Upcoming SME IPOs</h2>
        <table>
          <thead>
            <tr>
              <th>Company</th>
              <th>Dates</th>
              <th>Price Band</th>
              <th>Min Lot</th>
              <th>Subscription</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Kiran Forge Works</td>
              <td>2 Dec – 4 Dec</td>
              <td>₹95 - ₹100</td>
              <td>1200</td>
              <td>—</td>
              <td>Upcoming</td>
              <td>—</td>
            </tr>
            <tr>
              <td>Unknown Lot SME</td>
              <td>5 Dec – 7 Dec</td>
              <td>₹80 - ₹85</td>
              <td>—</td>
              <td>—</td>
              <td>Upcoming</td>
              <td>—</td>
            </tr>
          </tbody>
        </table>
      </body></html>
    `;

    const { ipoRecords, subscriptionRecords } = parseIpoWatchUpcomingHtml(
      html,
      "ipowatch_upcoming",
      REF_MS
    );

    expect(ipoRecords).toHaveLength(4);

    // Exact example row: Matangi Rubber
    expect(ipoRecords[0]).toMatchObject({
      companyName: "Matangi Rubber",
      boardType: "MAINBOARD",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87
    });

    // Min Lot = 1 -> unknown (undefined); yearless en-dash date inferred
    expect(ipoRecords[1]).toMatchObject({
      companyName: "Nova Pharma Ltd",
      boardType: "MAINBOARD",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      priceLow: 200,
      priceHigh: 210
    });
    expect(ipoRecords[1].lotSize).toBeUndefined();

    // Table 1 under "Upcoming SME IPOs" heading -> SME
    expect(ipoRecords[2]).toMatchObject({
      companyName: "Kiran Forge Works",
      boardType: "SME",
      openDate: "02 Dec 2026",
      closeDate: "04 Dec 2026",
      priceLow: 95,
      priceHigh: 100,
      lotSize: 1200
    });
    expect(ipoRecords[3].boardType).toBe("SME");
    expect(ipoRecords[3].lotSize).toBeUndefined();

    // Subscription "—" is unknown (omitted), only Nova Pharma's 4.25x is emitted
    expect(subscriptionRecords).toHaveLength(1);
    expect(subscriptionRecords[0]).toMatchObject({
      companyName: "Nova Pharma Ltd",
      boardType: "MAINBOARD",
      totalSubX: 4.25
    });
  });

  it("never uses page headings for boardType and lets check (c) min application override weak table-position hint (d)", () => {
    const html = `
      <html><body>
        <h1>Upcoming IPO List 2026 - Mainboard and SME IPOs</h1>
        <table>
          <thead>
            <tr><th>Company</th><th>Dates</th><th>Price Band</th><th>Min Lot</th><th>Subscription</th><th>Status</th><th>Action</th></tr>
          </thead>
          <tbody>
            <tr>
              <td>A J Packaging</td>
              <td>1 Dec 2026 – 3 Dec 2026</td>
              <td>₹170 - ₹180</td>
              <td>800</td>
              <td>—</td>
              <td>Upcoming</td>
              <td>—</td>
            </tr>
            <tr>
              <td>Unknown Lot Table0 Ltd</td>
              <td>1 Dec 2026 – 3 Dec 2026</td>
              <td>₹100 - ₹110</td>
              <td>1</td>
              <td>—</td>
              <td>Upcoming</td>
              <td>—</td>
            </tr>
          </tbody>
        </table>
        <table>
          <thead>
            <tr><th>Company</th><th>Dates</th><th>Price Band</th><th>Min Lot</th><th>Subscription</th><th>Status</th><th>Action</th></tr>
          </thead>
          <tbody>
            <tr>
              <td>Matangi Rubber</td>
              <td>1 Dec 2026 – 3 Dec 2026</td>
              <td>₹163.00 - ₹172.00</td>
              <td>87</td>
              <td>—</td>
              <td>Upcoming</td>
              <td>—</td>
            </tr>
            <tr>
              <td>Monomark Engineering</td>
              <td>2 Dec 2026 – 4 Dec 2026</td>
              <td>₹60 - ₹65</td>
              <td>225</td>
              <td>—</td>
              <td>Upcoming</td>
              <td>—</td>
            </tr>
            <tr>
              <td>Unknown Lot Table1 Ltd</td>
              <td>3 Dec 2026 – 5 Dec 2026</td>
              <td>₹80 - ₹85</td>
              <td>—</td>
              <td>—</td>
              <td>Upcoming</td>
              <td>—</td>
            </tr>
          </tbody>
        </table>
      </body></html>
    `;

    const { ipoRecords } = parseIpoWatchUpcomingHtml(html, "ipowatch_upcoming", REF_MS);
    expect(ipoRecords).toHaveLength(5);

    // Table 0 (weak hint MAINBOARD), but A J Packaging: 800 * 180 = 144,000 >= 80,000 -> SME!
    expect(ipoRecords[0]).toMatchObject({
      companyName: "A J Packaging",
      boardType: "SME",
      boardTypeConfidence: "min_app"
    });
    // Table 0 with lot = 1 -> skip check (c) -> weak hint MAINBOARD (heading with "SME" is IGNORED)
    expect(ipoRecords[1]).toMatchObject({
      companyName: "Unknown Lot Table0 Ltd",
      boardType: "MAINBOARD",
      boardTypeConfidence: "weak_hint"
    });
    expect(ipoRecords[1].lotSize).toBeUndefined();

    // Table 1 (weak hint SME), but Matangi Rubber: 87 * 172 = 14,964 <= 20,000 -> MAINBOARD!
    expect(ipoRecords[2]).toMatchObject({
      companyName: "Matangi Rubber",
      boardType: "MAINBOARD",
      boardTypeConfidence: "min_app",
      priceLow: 163,
      priceHigh: 172,
      lotSize: 87
    });
    // Table 1 (weak hint SME), but Monomark Engineering: 225 * 65 = 14,625 <= 20,000 -> MAINBOARD!
    expect(ipoRecords[3]).toMatchObject({
      companyName: "Monomark Engineering",
      boardType: "MAINBOARD",
      boardTypeConfidence: "min_app"
    });
    // Table 1 with lot = "—" -> skip check (c) -> weak hint SME
    expect(ipoRecords[4]).toMatchObject({
      companyName: "Unknown Lot Table1 Ltd",
      boardType: "SME",
      boardTypeConfidence: "weak_hint"
    });
  });
});

describe("B) IPOWatch GMP page (Table 0 GMP + Table 1 14-day Recent Listings)", () => {
  it("parses Table 0 GMP rows (+₹1, -₹5, ₹0, '-' as null, yearless dates, NSE Emerge/BSE SME/Mainboard) and filters Table 1 listings to last 14 days", () => {
    const html = `
      <html><body>
        <table>
          <thead>
            <tr>
              <th>IPO NAME</th>
              <th>IPO GMP</th>
              <th>TREND</th>
              <th>PRICE BAND</th>
              <th>DATE</th>
              <th>TYPE</th>
              <th>STATUS</th>
              <th>LAST UPDATED</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Shree Siddhivinayak Greentec</td>
              <td>+₹1</td>
              <td>↑</td>
              <td>₹130 - ₹142</td>
              <td>25 Nov - 27 Nov</td>
              <td>NSE Emerge</td>
              <td>Closed</td>
              <td>28 Nov 2026</td>
            </tr>
            <tr>
              <td>Beta Negative GMP</td>
              <td>-₹5</td>
              <td>↓</td>
              <td>₹90 - ₹100</td>
              <td>-</td>
              <td>BSE SME</td>
              <td>Upcoming</td>
              <td>27 Nov 2026</td>
            </tr>
            <tr>
              <td>Zero Flat GMP</td>
              <td>₹0</td>
              <td>→</td>
              <td>₹250 - ₹260</td>
              <td>1 Dec - 3 Dec</td>
              <td>Mainboard</td>
              <td>Upcoming</td>
              <td>27 Nov 2026</td>
            </tr>
            <tr>
              <td>Unknown Dash GMP</td>
              <td>-</td>
              <td>-</td>
              <td>₹400 - ₹420</td>
              <td>2 Dec - 4 Dec</td>
              <td>Mainboard</td>
              <td>Upcoming</td>
              <td>27 Nov 2026</td>
            </tr>
          </tbody>
        </table>

        <table>
          <thead>
            <tr>
              <th>Company</th>
              <th>List Date</th>
              <th>Issue Price</th>
              <th>List Price</th>
              <th>List Gain</th>
              <th>Returns</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Recent Winner Ltd</td>
              <td>20 Nov 2026</td>
              <td>₹180</td>
              <td>₹215</td>
              <td>+19.4%</td>
              <td>+22%</td>
            </tr>
            <tr>
              <td>Boundary 14D Ltd</td>
              <td>13 Nov 2026</td>
              <td>₹240</td>
              <td>₹260</td>
              <td>+8.3%</td>
              <td>+10%</td>
            </tr>
            <tr>
              <td>Too Old 15D Ltd</td>
              <td>12 Nov 2026</td>
              <td>₹300</td>
              <td>₹310</td>
              <td>+3.3%</td>
              <td>+5%</td>
            </tr>
          </tbody>
        </table>
      </body></html>
    `;

    const { gmpRecords, recentListings } = parseIpoWatchGmpPageHtml(
      html,
      "ipowatch_gmp",
      "ipowatch_listed",
      REF_MS
    );

    expect(gmpRecords).toHaveLength(4);
    expect(gmpRecords[0]).toMatchObject({
      companyName: "Shree Siddhivinayak Greentec",
      gmpRupees: 1,
      priceLow: 130,
      priceHigh: 142,
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      boardType: "SME",
      statusHint: "CLOSED"
    });

    expect(gmpRecords[1]).toMatchObject({
      companyName: "Beta Negative GMP",
      gmpRupees: -5,
      boardType: "SME"
    });
    expect(gmpRecords[1].openDate).toBeUndefined();
    expect(gmpRecords[1].closeDate).toBeUndefined();

    expect(gmpRecords[2]).toMatchObject({
      companyName: "Zero Flat GMP",
      gmpRupees: 0,
      boardType: "MAINBOARD",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026"
    });

    // "-" GMP MUST be undefined (null/unknown), NEVER 0
    expect(gmpRecords[3].companyName).toBe("Unknown Dash GMP");
    expect(gmpRecords[3].gmpRupees).toBeUndefined();
    expect(gmpRecords[3].gmpUpdatedAtMs).toBeUndefined();

    // Table 1: 14-day recent listings filter (REF_MS = 27 Nov 2026 -> 13 Nov is 14d kept, 12 Nov is 15d dropped)
    expect(recentListings).toHaveLength(2);
    expect(recentListings[0]).toMatchObject({
      companyName: "Recent Winner Ltd",
      source: "ipowatch_listed",
      listingDate: "20 Nov 2026",
      priceHigh: 180
    });
    expect(recentListings[1]).toMatchObject({
      companyName: "Boundary 14D Ltd",
      source: "ipowatch_listed",
      listingDate: "13 Nov 2026",
      priceHigh: 240
    });
    expect(recentListings.some((r) => r.companyName === "Too Old 15D Ltd")).toBe(false);
  });
});

describe("C) InvestorGain GMP HTML exact layout parser", () => {
  it("strips IPOU/SME badges, infers yearless Open/Close/BoA/Listing dates, parses GMP with arrow noise and treats ₹-- as null", () => {
    const html = `
      <html><body>
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>GMP</th>
              <th>Rating</th>
              <th>Sub</th>
              <th>Price (₹)</th>
              <th>IPO Size</th>
              <th>Lot</th>
              <th>Open</th>
              <th>Close</th>
              <th>BoA Dt</th>
              <th>Listing</th>
              <th>Updated-On</th>
              <th>Anchor</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><a href="/gmp/integris">Integris Medtech IPO</a><span>U</span></td>
              <td>₹12 (6.7%) ↑ 15</td>
              <td>4/5</td>
              <td>3.85x</td>
              <td>₹180</td>
              <td>₹450.50 Cr</td>
              <td>83</td>
              <td>29-Nov</td>
              <td>02-Dec</td>
              <td>03-Dec</td>
              <td>05-Dec</td>
              <td>27-Nov 11:45</td>
              <td>Yes</td>
            </tr>
            <tr>
              <td>Shree Tech NSE SMEO</td>
              <td>₹-- (0%)</td>
              <td>3/5</td>
              <td>--</td>
              <td>₹95</td>
              <td>₹32.40 Cr</td>
              <td>1200</td>
              <td>25-Nov</td>
              <td>27-Nov</td>
              <td>28-Nov</td>
              <td>02-Dec</td>
              <td>27-Nov 12:00</td>
              <td>No</td>
            </tr>
          </tbody>
        </table>
      </body></html>
    `;

    const { ipoRecords, subscriptionRecords } = parseInvestorGainGmpHtml(
      html,
      "investorgain_gmp_html",
      REF_MS
    );

    expect(ipoRecords).toHaveLength(2);
    expect(ipoRecords[0]).toMatchObject({
      companyName: "Integris Medtech",
      boardType: "MAINBOARD",
      gmpRupees: 12,
      priceHigh: 180,
      issueSizeCr: 450.5,
      lotSize: 83,
      openDate: "29 Nov 2026",
      closeDate: "02 Dec 2026",
      allotmentDate: "03 Dec 2026",
      listingDate: "05 Dec 2026"
    });

    expect(ipoRecords[1]).toMatchObject({
      companyName: "Shree Tech",
      boardType: "SME",
      priceHigh: 95,
      issueSizeCr: 32.4,
      lotSize: 1200,
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      allotmentDate: "28 Nov 2026",
      listingDate: "02 Dec 2026"
    });
    // Single-price column on InvestorGain MUST leave priceLow undefined (never copy priceHigh into priceLow)
    expect(ipoRecords[0].priceLow).toBeUndefined();
    expect(ipoRecords[1].priceLow).toBeUndefined();
    // "₹--" MUST be undefined (null/unknown), NEVER 0
    expect(ipoRecords[1].gmpRupees).toBeUndefined();
    expect(ipoRecords[1].gmpUpdatedAtMs).toBeUndefined();

    // Only Integris Medtech has a valid Sub ("--"" is omitted)
    expect(subscriptionRecords).toHaveLength(1);
    expect(subscriptionRecords[0]).toMatchObject({
      companyName: "Integris Medtech",
      boardType: "MAINBOARD",
      totalSubX: 3.85
    });
  });

  it("handles Dec -> Jan year rollover on yearless InvestorGain Open/Close/BoA/Listing columns", () => {
    const decRefMs = istDateToUtcMs(2026, 12, 28)! + 10 * 60 * 60 * 1000;
    const html = `
      <table>
        <thead>
          <tr><th>Name</th><th>GMP</th><th>Rating</th><th>Sub</th><th>Price (₹)</th><th>IPO Size</th><th>Lot</th><th>Open</th><th>Close</th><th>BoA Dt</th><th>Listing</th><th>Updated-On</th><th>Anchor</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>Year Rollover Energy IPOU</td>
            <td>₹25 (10%)</td>
            <td>4/5</td>
            <td>--</td>
            <td>₹250</td>
            <td>₹600 Cr</td>
            <td>60</td>
            <td>30-Dec</td>
            <td>02-Jan</td>
            <td>03-Jan</td>
            <td>06-Jan</td>
            <td>28-Dec 10:00</td>
            <td>Yes</td>
          </tr>
        </tbody>
      </table>
    `;

    const { ipoRecords } = parseInvestorGainGmpHtml(html, "investorgain_gmp_html", decRefMs);
    expect(ipoRecords).toHaveLength(1);
    expect(ipoRecords[0]).toMatchObject({
      companyName: "Year Rollover Energy",
      boardType: "MAINBOARD",
      openDate: "30 Dec 2026",
      closeDate: "02 Jan 2027",
      allotmentDate: "03 Jan 2027",
      listingDate: "06 Jan 2027"
    });
  });
});

describe("D) Zero-table HTML guard & generic HTML table parsers", () => {
  it("never calls Gemini for a Next.js / static HTML page with zero <table> elements", async () => {
    const chittorgarhNextJsShell = `
      <html>
        <body>
          <div id="__next">
            <h1>IPO in India 2026 Mainboard and SME</h1>
            <p>Loading dynamic Next.js table data...</p>
          </div>
          <script id="__NEXT_DATA__" type="application/json">{"props":{}}</script>
        </body>
      </html>
    `;

    expect(hasHtmlTable(chittorgarhNextJsShell)).toBe(false);
    expect(extractTrimmedTablesText(chittorgarhNextJsShell)).toBe("");

    const gemini = new GeminiFallbackExtractor({ apiKey: "dummy-test-key" });
    const ipos = await gemini.extractIpoRecordsFromHtml(
      chittorgarhNextJsShell,
      "chittorgarh_list",
      "MAINBOARD",
      REF_MS
    );
    const subs = await gemini.extractSubscriptionsFromHtml(
      chittorgarhNextJsShell,
      "chittorgarh_sub_mainboard",
      "MAINBOARD",
      REF_MS
    );
    expect(ipos).toEqual([]);
    expect(subs).toEqual([]);
    expect(gemini.getCallsUsed()).toBe(0);
  });

  it("parses generic HTML GMP and catalog tables including date ranges and registrar links", () => {
    const html = `
      <html><body>
        <table>
          <thead>
            <tr>
              <th>Company Name</th>
              <th>IPO Dates</th>
              <th>Price Band</th>
              <th>Lot Size</th>
              <th>IPO GMP</th>
              <th>Issue Size</th>
              <th>Registrar</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><a href="/ipo/acme">Acme Solar Holdings Ltd</a></td>
              <td>25-27 Nov 2026</td>
              <td>₹275 - ₹289</td>
              <td>51</td>
              <td>₹48 (16.6%)</td>
              <td>₹2,900 Cr</td>
              <td><a href="https://ris.kfintech.com/">KFin Technologies</a></td>
            </tr>
            <tr>
              <td>Total</td>
              <td>--</td>
              <td>--</td>
              <td>--</td>
              <td>--</td>
              <td>--</td>
              <td>--</td>
            </tr>
          </tbody>
        </table>
      </body></html>
    `;

    const rows = parseHtmlGmpTables(html, "ipowatch_gmp", "MAINBOARD", REF_MS);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyName: "Acme Solar Holdings Ltd",
      boardType: "MAINBOARD",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      priceLow: 275,
      priceHigh: 289,
      lotSize: 51,
      gmpRupees: 48,
      issueSizeCr: 2900,
      registrarName: "KFin Technologies",
      registrarUrl: "https://ris.kfintech.com/"
    });
  });

  it("parses HTML subscription tables with QIB, B-HNI, S-HNI, Retail, Employee, Total", () => {
    const html = `
      <table>
        <thead>
          <tr>
            <th>Company Name</th>
            <th>QIB</th>
            <th>bNII (&gt;10L)</th>
            <th>sNII (&lt;10L)</th>
            <th>Retail</th>
            <th>Employee</th>
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Acme Solar Holdings Ltd IPO</td>
            <td>14.20x</td>
            <td>21.50x</td>
            <td>11.10x</td>
            <td>5.05x</td>
            <td>1.80x</td>
            <td>10.44x</td>
          </tr>
        </tbody>
      </table>
    `;

    const subs = parseHtmlSubscriptionTables(
      html,
      "ipowatch_subscription",
      "MAINBOARD",
      REF_MS
    );
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      companyName: "Acme Solar Holdings Ltd",
      boardType: "MAINBOARD",
      qibSubX: 14.2,
      bNiiSubX: 21.5,
      sNiiSubX: 11.1,
      retailSubX: 5.05,
      employeeSubX: 1.8,
      totalSubX: 10.44
    });
  });

  it("trims extracted HTML table text to the configured char limit for Gemini fallback", () => {
    const bigRows = Array.from(
      { length: 400 },
      (_, i) => `<tr><td>Company ${i} Limited</td><td>₹100</td><td>25 Nov 2026</td></tr>`
    ).join("");
    const html = `<html><body><script>secret()</script><table><tr><th>Name</th><th>Price</th><th>Date</th></tr>${bigRows}</table></body></html>`;

    expect(hasHtmlTable(html)).toBe(true);
    const text = extractTrimmedTablesText(html, 500);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text).not.toContain("secret()");
    expect(text).toContain("Company 0 Limited");
  });
});

describe("InvestorGain live subscription HTML parser (report 333)", () => {
  const NOV_29_2026_NOON_IST = istDateToUtcMs(2026, 11, 29)! + 12 * 60 * 60 * 1000;
  const EXPECTED_27_NOV_1755_IST =
    istDateToUtcMs(2026, 11, 27)! + (17 * 60 + 55) * 60 * 1000;

  it("strips concatenated NSE SMEGM, BSE SMEGM, SMEGM, and IPOGM badges and sets boardType", () => {
    expect(parseInvestorGainNameBadge("Airpro TechnologyNSE SMEGM")).toEqual({
      companyName: "Airpro Technology",
      boardType: "SME"
    });
    expect(parseInvestorGainNameBadge("Foodlink F&B HoldingsIPOGM")).toEqual({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD"
    });
    expect(parseInvestorGainNameBadge("Kiran ForgeBSE SMEGM")).toEqual({
      companyName: "Kiran Forge",
      boardType: "SME"
    });
    expect(parseInvestorGainNameBadge("Alpha TechSMEGM")).toEqual({
      companyName: "Alpha Tech",
      boardType: "SME"
    });
    expect(parseInvestorGainNameBadge("Foodlink F&B Holdings IPO GM")).toEqual({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD"
    });
  });

  it("splits concatenated Total value and timestamp choosing the split within 4 days of IST today", () => {
    // On 29 Nov 2026, "27th Nov 17:55" is 2 days ago (within 4 days) whereas "7th Nov" is 22 days ago
    const s1 = splitConcatenatedSubTotalAndTimestamp("1.4927th Nov 17:55", NOV_29_2026_NOON_IST);
    expect(s1.valueText).toBe("1.49");
    expect(s1.timestampText).toBe("27th Nov 17:55");
    expect(s1.subUpdatedAtMs).toBe(EXPECTED_27_NOV_1755_IST);

    const s2 = splitConcatenatedSubTotalAndTimestamp("0.827th Nov 17:55", NOV_29_2026_NOON_IST);
    expect(s2.valueText).toBe("0.8");
    expect(s2.timestampText).toBe("27th Nov 17:55");
    expect(s2.subUpdatedAtMs).toBe(EXPECTED_27_NOV_1755_IST);

    // On 1 Dec 2026, "1st Dec 14:20" is 0 days away (whereas "31st Dec" is 30 days away and "12." is invalid)
    const dec1Ms = istDateToUtcMs(2026, 12, 1)! + 15 * 60 * 60 * 1000;
    const s3 = splitConcatenatedSubTotalAndTimestamp("12.31st Dec 14:20", dec1Ms);
    expect(s3.valueText).toBe("12.3");
    expect(s3.timestampText).toBe("1st Dec 14:20");
    expect(s3.subUpdatedAtMs).toBe(istDateToUtcMs(2026, 12, 1)! + (14 * 60 + 20) * 60 * 1000);

    // Year inference across Dec -> Jan boundary
    const jan2Ms = istDateToUtcMs(2027, 1, 2)! + 10 * 60 * 60 * 1000;
    expect(parseOrdinalIstTimestampMs("31st Dec 17:55", jan2Ms)).toBe(
      istDateToUtcMs(2026, 12, 31)! + (17 * 60 + 55) * 60 * 1000
    );
  });

  it("maps columns strictly by header name (stripping sort arrows), handles real Foodlink & Airpro rows, rowShapeMismatch, and blank vs 0.00 cells", () => {
    const logs: string[] = [];

    // Reordered headers + sort arrow glyphs to prove mapping is by header name, never position.
    // Row 1: real Foodlink F&B Holdings row (12 cells matching header)
    // Row 2: real Airpro Technology row with 11 cells (no colspan -> shape mismatch -> log rowShapeMismatch, set ONLY totalSubX)
    // Row 3: literal 0.00 vs blank/"-" distinction
    const html = `
      <html><body>
        <table>
          <thead>
            <tr>
              <th>Name ▲▼</th>
              <th>Total ↕</th>
              <th>QIB ↑</th>
              <th>SHNI ↓</th>
              <th>BHNI ▲</th>
              <th>NII ▼</th>
              <th>RII ⇅</th>
              <th>Anchor</th>
              <th>IPO Size ↑</th>
              <th>IPO Price ↓</th>
              <th>P/E</th>
              <th>Closing Date ▲▼</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Foodlink F&amp;B HoldingsIPOGM</td>
              <td>1.4927th Nov 17:55</td>
              <td>1.00</td>
              <td>1.00</td>
              <td>0.61</td>
              <td>0.74</td>
              <td>4.09</td>
              <td>tick</td>
              <td>Rs 360.76 Cr</td>
              <td>191</td>
              <td>34.29</td>
              <td>30-11-2026</td>
            </tr>
            <tr>
              <td>Airpro TechnologyNSE SMEGM</td>
              <td>0.827th Nov 17:55</td>
              <td></td>
              <td></td>
              <td>0.59</td>
              <td>1.00</td>
              <td>X</td>
              <td>Rs 35.64 Cr</td>
              <td>99</td>
              <td>15.59</td>
              <td>1-12-2026</td>
            </tr>
            <tr>
              <td>Zero Bid MainboardIPOGM</td>
              <td>0.00<small>27th Nov 17:55</small></td>
              <td>0.00</td>
              <td>-</td>
              <td></td>
              <td>0.00</td>
              <td>-</td>
              <td>tick</td>
              <td>Rs 120.00 Cr</td>
              <td>150</td>
              <td>20.00</td>
              <td>2-12-2026</td>
            </tr>
          </tbody>
        </table>
      </body></html>
    `;

    const rows = parseInvestorGainSubscriptionHtml(
      html,
      "investorgain_subscription",
      NOV_29_2026_NOON_IST,
      (line) => logs.push(line)
    );

    expect(rows).toHaveLength(3);

    // 1. Foodlink F&B Holdings (12 cells, full category mapping)
    expect(rows[0]).toMatchObject({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      source: "investorgain_subscription",
      totalSubX: 1.49,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09,
      issueSizeCr: 360.76,
      priceHigh: 191,
      closeDate: "30 Nov 2026",
      subUpdatedAtMs: EXPECTED_27_NOV_1755_IST
    });

    // 2. Airpro Technology (11 cells vs 12 headers -> shape mismatch -> ONLY totalSubX + subUpdatedAtMs set!)
    expect(rows[1]).toMatchObject({
      companyName: "Airpro Technology",
      boardType: "SME",
      totalSubX: 0.8,
      subUpdatedAtMs: EXPECTED_27_NOV_1755_IST
    });
    expect(rows[1].qibSubX).toBeUndefined();
    expect(rows[1].sNiiSubX).toBeUndefined();
    expect(rows[1].bNiiSubX).toBeUndefined();
    expect(rows[1].niiSubX).toBeUndefined();
    expect(rows[1].retailSubX).toBeUndefined();
    expect(rows[1].issueSizeCr).toBeUndefined();
    expect(rows[1].priceHigh).toBeUndefined();
    expect(rows[1].closeDate).toBeUndefined();

    // rowShapeMismatch logged with sanitized cell texts
    expect(logs).toHaveLength(1);
    const mismatchLog = JSON.parse(logs[0]);
    expect(mismatchLog).toMatchObject({
      event: "rowShapeMismatch",
      companyName: "Airpro Technology",
      expectedCols: 12,
      actualCols: 11
    });
    expect(mismatchLog.cells).toHaveLength(11);
    expect(mismatchLog.cells[0]).toBe("Airpro TechnologyNSE SMEGM");

    // 3. Zero Bid Mainboard: DOM child <small> split + literal "0.00" is 0, while "-" and blank are undefined
    expect(rows[2]).toMatchObject({
      companyName: "Zero Bid Mainboard",
      boardType: "MAINBOARD",
      totalSubX: 0,
      qibSubX: 0,
      niiSubX: 0,
      issueSizeCr: 120,
      priceHigh: 150,
      closeDate: "02 Dec 2026",
      subUpdatedAtMs: EXPECTED_27_NOV_1755_IST
    });
    expect(rows[2].sNiiSubX).toBeUndefined();
    expect(rows[2].bNiiSubX).toBeUndefined();
    expect(rows[2].retailSubX).toBeUndefined();
  });

  it("expands colspan and rowspan cleanly so SME rows with colspan align to header names without mismatch", () => {
    const logs: string[] = [];

    // Reordered columns (Closing Date moved earlier, QIB/SHNI/BHNI/NII/RII in custom order)
    // plus colspan="2" on blank SHNI+BHNI cell for Airpro SME row AND DOM separated Total cell.
    const html = `
      <table>
        <thead>
          <tr>
            <th>Name ▲</th>
            <th>Closing Date ▼</th>
            <th>Total ↕</th>
            <th>QIB</th>
            <th>SHNI</th>
            <th>BHNI</th>
            <th>NII</th>
            <th>RII</th>
            <th>Anchor</th>
            <th>IPO Size</th>
            <th>IPO Price</th>
            <th>P/E</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Airpro Technology<span>NSE SME</span><span>GM</span></td>
            <td>1-12-2026</td>
            <td>0.8<span>27th Nov 17:55</span></td>
            <td></td>
            <td colspan="2"></td>
            <td>0.59</td>
            <td>1.00</td>
            <td>X</td>
            <td>Rs 35.64 Cr</td>
            <td>99</td>
            <td>15.59</td>
          </tr>
        </tbody>
      </table>
    `;

    const rows = parseInvestorGainSubscriptionHtml(
      html,
      "investorgain_subscription",
      NOV_29_2026_NOON_IST,
      (line) => logs.push(line)
    );

    expect(logs).toHaveLength(0); // No rowShapeMismatch after colspan expansion!
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyName: "Airpro Technology",
      boardType: "SME",
      totalSubX: 0.8,
      niiSubX: 0.59,
      retailSubX: 1.0,
      issueSizeCr: 35.64,
      priceHigh: 99,
      closeDate: "01 Dec 2026",
      subUpdatedAtMs: EXPECTED_27_NOV_1755_IST
    });
    expect(rows[0].qibSubX).toBeUndefined();
    expect(rows[0].sNiiSubX).toBeUndefined();
    expect(rows[0].bNiiSubX).toBeUndefined();
  });

  it("extracts category names from NSE ipo-bid-details JSON payload", () => {
    const sampleNseBidDetails = JSON.stringify({
      dataList: [
        { srNo: "1", category: "Qualified Institutional Buyers (QIBs)", noOfTime: "2.45" },
        { srNo: "2", category: "Non Institutional Investors", noOfTime: "1.80" },
        { srNo: "3", category: "Retail Individual Investors (RIIs)", noOfTime: "4.10" }
      ]
    });

    expect(extractNseBidDetailCategories(sampleNseBidDetails)).toEqual([
      "Qualified Institutional Buyers (QIBs)",
      "Non Institutional Investors",
      "Retail Individual Investors (RIIs)"
    ]);
  });

  it("single-price source fills priceHigh only and leaves priceLow undefined", () => {
    expect(parsePriceBand("₹172")).toEqual({ priceHigh: 172 });
    expect(parsePriceBand("172")).toEqual({ priceHigh: 172 });
    expect(parsePriceBand(172)).toEqual({ priceHigh: 172 });
    expect(parsePriceBand("₹163.00 - ₹172.00")).toEqual({ priceLow: 163, priceHigh: 172 });
    expect(parsePriceBand("₹172 - ₹172")).toEqual({ priceHigh: 172 });
    expect(parsePriceBand("—")).toEqual({});

    // InvestorGain JSON single price ("80") also leaves priceLow undefined
    const igRows = parseInvestorGainJson(
      JSON.stringify({
        reportTableData: [
          {
            "~ipo_name": "Matangi Rubber IPO",
            "~IPO_Category": "IPO",
            Price: "172",
            Lot: "87",
            Open: "01-Dec-2026",
            Close: "03-Dec-2026"
          }
        ]
      }),
      "investorgain_gmp",
      REF_MS
    );
    expect(igRows).toHaveLength(1);
    expect(igRows[0].priceHigh).toBe(172);
    expect(igRows[0].priceLow).toBeUndefined();
  });
});

