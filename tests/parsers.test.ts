import { describe, expect, it } from "vitest";
import {
  istDateToUtcMs,
  parseDateRange,
  parseNseUpdateTimeIstMs,
  parseOrdinalIstTimestampMs,
  splitConcatenatedSubTotalAndTimestamp
} from "../src/dates.js";
import { GeminiFallbackExtractor } from "../src/geminiFallback.js";
import {
  decodeCfEmail,
  hasUncleanNameArtifacts,
  parseInvestorGainNameBadge
} from "../src/normalize.js";
import { parsePriceBand } from "../src/parsers/helpers.js";
import {
  extractTrimmedTablesText,
  hasHtmlTable,
  normalizeSubscriptionHeader,
  parseHtmlCatalogTables,
  parseHtmlSubscriptionTables,
  parseInvestorGainCatalogHtml,
  parseInvestorGainSubscriptionHtml,
  parseInvestorGainSubscriptionHtmlWithDebug,
  parseIpoWatchUpcomingHtml
} from "../src/parsers/htmlTables.js";
import {
  parseInvestorGainJson,
  parseInvestorGainSubscriptionJson
} from "../src/parsers/investorgain.js";
import {
  extractNseBidDetailCategories,
  extractNseBidDetailsLayout,
  parseNseBidDetailsJson,
  parseNseBidDetailsPayload,
  parseNseIpoJson,
  parseNseNumericString,
  parseNseSubscriptionJson
} from "../src/parsers/nse.js";
import type { PoliteHttpClient } from "../src/http.js";
import { fetchNseBidDetailsForLiveIpos, resetRememberedNseSmeSeries } from "../src/sources.js";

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

    const rows = parseInvestorGainJson(fixture, "investorgain_catalog", REF_MS);
    expect(rows).toHaveLength(3);

    expect(rows[0]).toMatchObject({
      companyName: "Acme Solar Holdings Ltd",
      boardType: "MAINBOARD",
      priceLow: 275,
      priceHigh: 289,
      lotSize: 51,
      issueSizeCr: 2900,
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      allotmentDate: "28 Nov 2026",
      listingDate: "02 Dec 2026",
      registrarName: "KFin Technologies Ltd"
    });
    expect("gmpRupees" in rows[0]).toBe(false);
    expect("gmpUpdatedAtMs" in rows[0]).toBe(false);

    // "Cosmetics" contains "sme" substring but MUST be MAINBOARD
    expect(rows[1].companyName).toBe("Sree Cosmetics Ltd");
    expect(rows[1].boardType).toBe("MAINBOARD");
    expect("gmpRupees" in rows[1]).toBe(false);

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
      smeExchange: "NSE_SME",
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

describe("C) InvestorGain page 331 catalog HTML layout parser (GMP column ignored)", () => {
  it("strips IPOU/SME badges, infers yearless Open/Close/BoA/Listing dates, and ignores GMP column completely", () => {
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

    const { ipoRecords, subscriptionRecords } = parseInvestorGainCatalogHtml(
      html,
      "investorgain_catalog",
      REF_MS
    );

    expect(ipoRecords).toHaveLength(2);
    expect(ipoRecords[0]).toMatchObject({
      companyName: "Integris Medtech",
      boardType: "MAINBOARD",
      priceHigh: 180,
      issueSizeCr: 450.5,
      lotSize: 83,
      openDate: "29 Nov 2026",
      closeDate: "02 Dec 2026",
      allotmentDate: "03 Dec 2026",
      listingDate: "05 Dec 2026"
    });
    for (const rec of ipoRecords) {
      expect(Object.keys(rec).some((k) => /gmp/i.test(k))).toBe(false);
    }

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

    // Page B ignores GMP, Rating, and Sub columns completely
    expect(subscriptionRecords).toEqual([]);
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

    const { ipoRecords } = parseInvestorGainCatalogHtml(html, "investorgain_catalog", decRefMs);
    expect(ipoRecords).toHaveLength(1);
    expect(ipoRecords[0]).toMatchObject({
      companyName: "Year Rollover Energy",
      boardType: "MAINBOARD",
      openDate: "30 Dec 2026",
      closeDate: "02 Jan 2027",
      allotmentDate: "03 Jan 2027",
      listingDate: "06 Jan 2027"
    });
    expect(Object.keys(ipoRecords[0]).some((k) => /gmp/i.test(k))).toBe(false);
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

    const rows = parseHtmlCatalogTables(html, "generic_catalog", "MAINBOARD", REF_MS);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyName: "Acme Solar Holdings Ltd",
      boardType: "MAINBOARD",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      priceLow: 275,
      priceHigh: 289,
      lotSize: 51,
      issueSizeCr: 2900,
      registrarName: "KFin Technologies",
      registrarUrl: "https://ris.kfintech.com/"
    });
    expect(Object.keys(rows[0]).some((k) => /gmp/i.test(k))).toBe(false);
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
    expect(parseInvestorGainNameBadge("Airpro TechnologyNSE SMEGM")).toMatchObject({
      companyName: "Airpro Technology",
      boardType: "SME",
      statusLetter: "GM"
    });
    expect(parseInvestorGainNameBadge("Foodlink F&B HoldingsIPOGM")).toMatchObject({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      statusLetter: "GM"
    });
    expect(parseInvestorGainNameBadge("Kiran ForgeBSE SMEGM")).toMatchObject({
      companyName: "Kiran Forge",
      boardType: "SME",
      statusLetter: "GM"
    });
    expect(parseInvestorGainNameBadge("Alpha TechSMEGM")).toMatchObject({
      companyName: "Alpha Tech",
      boardType: "SME",
      statusLetter: "GM"
    });
    expect(parseInvestorGainNameBadge("Foodlink F&B Holdings IPO GM")).toMatchObject({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      statusLetter: "GM"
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
      "investorgain_catalog",
      REF_MS
    );
    expect(igRows).toHaveLength(1);
    expect(igRows[0].priceHigh).toBe(172);
    expect(igRows[0].priceLow).toBeUndefined();
  });

  it("cleans all real InvestorGain Name strings including badges, status codes, [email protected], trailing gain %, and Cloudflare data-cfemail hex", () => {
    // Cloudflare XOR hex decode: key 0x2a XOR "L@134" => "2a666a1b191e"
    expect(decodeCfEmail("2a666a1b191e")).toBe("L@134");
    expect(decodeCfEmail("invalid")).toBeNull();

    expect(parseInvestorGainNameBadge("Foodlink F&B Holdings IPOCT")).toMatchObject({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      statusLetter: "CT"
    });
    expect(parseInvestorGainNameBadge("Foodlink F&B HoldingsIPOGM")).toMatchObject({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      statusLetter: "GM"
    });
    expect(parseInvestorGainNameBadge("Airpro TechnologyNSE SMEGM")).toMatchObject({
      companyName: "Airpro Technology",
      boardType: "SME",
      statusLetter: "GM"
    });
    expect(
      parseInvestorGainNameBadge("Mahanadi Coalfields IPO[email protected] (-1.47%)")
    ).toMatchObject({
      companyName: "Mahanadi Coalfields",
      boardType: "MAINBOARD"
    });
    expect(
      parseInvestorGainNameBadge("Watrana Rentals NSE SME[email protected] (-0.82%)")
    ).toMatchObject({
      companyName: "Watrana Rentals",
      boardType: "SME"
    });
    expect(
      parseInvestorGainNameBadge("Antala Industries BSE SME[email protected] (-20%)")
    ).toMatchObject({
      companyName: "Antala Industries",
      boardType: "SME"
    });

    // Decoded L@134 recovers listingPrice and cleans to pure company name
    expect(
      parseInvestorGainNameBadge("Mahanadi Coalfields IPOL@134 (-1.47%)")
    ).toMatchObject({
      companyName: "Mahanadi Coalfields",
      boardType: "MAINBOARD",
      listingPrice: 134
    });

    // Full HTML table with <a class="__cf_email__" data-cfemail="..."> element + dirty row drop
    const logs: string[] = [];
    const gmpHtml = `
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>GMP</th>
            <th>Price (₹)</th>
            <th>Open</th>
            <th>Close</th>
            <th>Listing</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Mahanadi Coalfields IPO<a class="__cf_email__" data-cfemail="2a666a1b191e">[email protected]</a> (-1.47%)</td>
            <td>₹5</td>
            <td>136</td>
            <td>18 Nov</td>
            <td>20 Nov</td>
            <td>25 Nov</td>
          </tr>
          <tr>
            <td>Watrana Rentals NSE SME[email protected] (-0.82%)</td>
            <td>₹0</td>
            <td>122</td>
            <td>19 Nov</td>
            <td>21 Nov</td>
            <td>26 Nov</td>
          </tr>
          <tr>
            <td>Corrupt @Email Protected 50% Row</td>
            <td>₹10</td>
            <td>100</td>
            <td>25 Nov</td>
            <td>27 Nov</td>
            <td>02 Dec</td>
          </tr>
        </tbody>
      </table>
    `;

    const parsed = parseInvestorGainCatalogHtml(
      gmpHtml,
      "investorgain_catalog",
      NOV_29_2026_NOON_IST,
      (line) => logs.push(line)
    );

    expect(parsed.ipoRecords).toHaveLength(2);
    expect(parsed.ipoRecords[0]).toMatchObject({
      companyName: "Mahanadi Coalfields",
      boardType: "MAINBOARD",
      listingPrice: 134
    });
    expect(parsed.ipoRecords[1]).toMatchObject({
      companyName: "Watrana Rentals",
      boardType: "SME"
    });
    for (const rec of parsed.ipoRecords) {
      expect(Object.keys(rec).some((k) => /gmp/i.test(k))).toBe(false);
    }

    // Dirty name dropped and logged as nameCleanupFailed with rawName
    expect(hasUncleanNameArtifacts("Corrupt @Email Protected 50% Row")).toBe(true);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toMatchObject({
      event: "nameCleanupFailed",
      source: "investorgain_catalog",
      rawName: "Corrupt @Email Protected 50% Row"
    });
  });

  it("normalizes subscription headers by stripping non-alphanumerics and matching startsWith, reads nested text nodes, and returns debug info", () => {
    expect(normalizeSubscriptionHeader("IPO Size (Cr) ▲")).toBe("IPOSIZECR");
    expect(normalizeSubscriptionHeader("P/E Ratio")).toBe("PERATIO");
    expect(normalizeSubscriptionHeader("S-HNI (<10L) ↕")).toBe("SHNI10L");
    expect(normalizeSubscriptionHeader("Closing Date ▼")).toBe("CLOSINGDATE");

    const logs: string[] = [];
    const html = `
      <table>
        <thead>
          <tr>
            <th><span>Name</span> ▲▼</th>
            <th>Total (x) ↕</th>
            <th>QIB (x)</th>
            <th>S-HNI (&lt;10L)</th>
            <th>B-HNI (&gt;10L)</th>
            <th>NII Total</th>
            <th>RII (Retail)</th>
            <th>IPO Size (Cr)</th>
            <th>IPO Price (₹)</th>
            <th>Closing Date ↕</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><a><span>Foodlink F&amp;B Holdings</span></a><span class="badge">IPO</span><span>CT</span></td>
            <td><b>1.49</b><small>27th Nov 17:55</small></td>
            <td><span>1.00</span></td>
            <td><div><span>1.00</span></div></td>
            <td><span>0.61</span></td>
            <td><span>0.74</span></td>
            <td><span>4.09</span></td>
            <td>Rs 360.76 Cr</td>
            <td>191</td>
            <td>30-11-2026</td>
          </tr>
          <tr>
            <td>Broken IPO Name With % Artifact</td>
            <td>2.00<small>27th Nov 17:55</small></td>
            <td>1.0</td>
            <td>1.0</td>
            <td>1.0</td>
            <td>1.0</td>
            <td>1.0</td>
            <td>Rs 100 Cr</td>
            <td>100</td>
            <td>30-11-2026</td>
          </tr>
        </tbody>
      </table>
    `;

    const { records, debug } = parseInvestorGainSubscriptionHtmlWithDebug(
      html,
      "investorgain_subscription",
      NOV_29_2026_NOON_IST,
      (line) => logs.push(line)
    );

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      totalSubX: 1.49,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09,
      issueSizeCr: 360.76,
      priceHigh: 191,
      closeDate: "30 Nov 2026"
    });

    expect(debug).toBeDefined();
    expect(debug!.normalizedHeaders).toEqual([
      "NAME",
      "TOTALX",
      "QIBX",
      "SHNI10L",
      "BHNI10L",
      "NIITOTAL",
      "RIIRETAIL",
      "IPOSIZECR",
      "IPOPRICE",
      "CLOSINGDATE"
    ]);
    // Anchor and P/E were intentionally omitted -> reported under missingHeaders
    expect(debug!.missingHeaders).toEqual(["ANCHOR", "PE"]);
    expect(debug!.rows).toHaveLength(1);
    expect(debug!.rows[0].parsed).toMatchObject({
      totalSubX: 1.49,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09
    });

    // Broken row dropped with nameCleanupFailed log
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toMatchObject({
      event: "nameCleanupFailed",
      source: "investorgain_subscription",
      rawName: "Broken IPO Name With % Artifact"
    });
  });
});

describe("InvestorGain data-label parsers (Page A subscription 333 & Page B catalog 331)", () => {
  const NOV_30_2026_NOON_IST = istDateToUtcMs(2026, 11, 30)! + 12 * 60 * 60 * 1000;

  it("maps Page A columns BY data-label, parses Foodlink & Airpro accurately, preserves 0.00 vs empty, and never parses/logs GMP", () => {
    const html = `
      <table>
        <thead>
          <tr>
            <th>Col 1</th><th>Col 2</th><th>Col 3</th><th>Col 4</th>
            <th>Col 5</th><th>Col 6</th><th>Col 7</th><th>Col 8</th>
            <th>Col 9</th><th>Col 10</th><th>Col 11</th><th>Col 12</th>
          </tr>
        </thead>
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
            <td data-label="Name"><div class="mono-num"><a href="/subscription/airpro-technology-ipo/1815/" title="Airpro Technology">Airpro Technology</a><br><span class="badge bg-secondary">NSE SME</span><small>GMP:&#8377;<b>12</b> (12.12%)</small><span class="badge bg-success">O</span></div></td>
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
            <td data-label="Name"><div class="mono-num"><a href="/subscription/zero-sub-tech-ipo/1820/" title="Zero Sub Tech">Zero Sub Tech</a><br><span class="badge bg-secondary">BSE SME</span><span class="badge bg-success">O</span></div></td>
            <td data-label="Total"><div class="mono-num"><b>0.00</b><br><small><b>30th Nov 11:05</b></small></div></td>
            <td data-label="QIB"><div class="mono-num">0.00</div></td>
            <td data-label="SHNI"><div class="mono-num"></div></td>
            <td data-label="BHNI"><div class="mono-num">0.00</div></td>
            <td data-label="NII"><div class="mono-num">0.00</div></td>
            <td data-label="RII"><div class="mono-num">0.00</div></td>
            <td data-label="Anchor"><span></span></td>
            <td data-label="IPO Size"><div class="mono-num">&#8377;25.00 Cr</div></td>
            <td data-label="IPO Price"><div class="mono-num">80</div></td>
            <td data-label="P/E"><div class="mono-num">11.00</div></td>
            <td data-label="Closing Date"><div class="mono-num">02-12-2026</div></td>
          </tr>
        </tbody>
      </table>
    `;

    const logs: string[] = [];
    const { records, debug } = parseInvestorGainSubscriptionHtmlWithDebug(
      html,
      "investorgain_subscription",
      NOV_30_2026_NOON_IST,
      (line) => logs.push(line)
    );

    expect(debug?.mappingMode).toBe("data-label");
    expect(records).toHaveLength(3);

    // Foodlink (Mainboard)
    expect(records[0]).toMatchObject({
      investorgainId: "1810",
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      totalSubX: 1.49,
      qibSubX: 1.0,
      sNiiSubX: 1.0,
      bNiiSubX: 0.61,
      niiSubX: 0.74,
      retailSubX: 4.09,
      issueSizeCr: 360.76,
      priceHigh: 191,
      closeDate: "30 Nov 2026"
    });
    expect("priceLow" in records[0]).toBe(false);
    // 30th Nov 10:10 IST -> UTC 04:40 on 2026-11-30 (NOT run time NOV_30_2026_NOON_IST)
    expect(records[0].subUpdatedAtMs).toBe(Date.UTC(2026, 10, 30, 4, 40, 0));
    expect(records[0].subUpdatedAtMs).not.toBe(NOV_30_2026_NOON_IST);

    // Airpro (SME): empty QIB/SHNI/BHNI cells MUST be undefined (never 0)
    expect(records[1]).toMatchObject({
      investorgainId: "1815",
      companyName: "Airpro Technology",
      boardType: "SME",
      totalSubX: 0.8,
      niiSubX: 0.59,
      retailSubX: 1.0,
      issueSizeCr: 35.64,
      priceHigh: 99,
      closeDate: "01 Dec 2026"
    });
    expect(records[1].qibSubX).toBeUndefined();
    expect(records[1].sNiiSubX).toBeUndefined();
    expect(records[1].bNiiSubX).toBeUndefined();
    // 27th Nov 17:55 IST -> UTC 12:25 on 2026-11-27
    expect(records[1].subUpdatedAtMs).toBe(Date.UTC(2026, 10, 27, 12, 25, 0));

    // Zero Sub Tech: literal "0.00" is real 0 while empty SHNI is undefined
    expect(records[2]).toMatchObject({
      investorgainId: "1820",
      companyName: "Zero Sub Tech",
      boardType: "SME",
      totalSubX: 0,
      qibSubX: 0,
      bNiiSubX: 0,
      niiSubX: 0,
      retailSubX: 0
    });
    expect(records[2].sNiiSubX).toBeUndefined();

    // GMP text must never appear in parsed records, debug output, or logs
    expect(JSON.stringify(records)).not.toMatch(/gmp/i);
    expect(JSON.stringify(debug)).not.toMatch(/gmp/i);
    expect(logs.join("\n")).not.toMatch(/gmp/i);
  });

  it("maps Page B catalog columns BY data-label, decodes listing price from data-cfemail, and completely ignores GMP/Rating/Sub", () => {
    const html = `
      <table>
        <tbody>
          <tr>
            <td data-label="Name"><a href="/gmp/mahanadi-coalfields-ipo/2401/" title="Mahanadi Coalfields">Mahanadi Coalfields</a> <span class="badge bg-secondary">IPO</span><span class="text-danger"><small><b><a class="__cf_email__" data-cfemail="93dfd3a2a0a7bda3a3">[email&#160;protected]</a> (-1.47%)</b></small></span></td>
            <td data-label="GMP">&#8377;-2 (-1.47%)</td>
            <td data-label="Rating">3/5</td>
            <td data-label="Sub">12.40x</td>
            <td data-label="Price (&#8377;)">136</td>
            <td data-label="IPO Size">&#8377;8981.12 Cr</td>
            <td data-label="Lot">110</td>
            <td data-label="Open">19-Nov<br><small>Thu</small></td>
            <td data-label="Close">23-Nov<br><small>Mon</small></td>
            <td data-label="BoA Dt">24-Nov<br><small>Tue</small></td>
            <td data-label="Listing">26-Nov<br><small>Thu</small></td>
            <td data-label="Updated-On">26-Nov 10:00</td>
          </tr>
          <tr>
            <td data-label="Name"><a href="/gmp/foodlink-fb-ipo/1810/" title="Foodlink F&B Holdings">Foodlink F&B Holdings</a> <span class="badge bg-secondary">IPO</span> <span class="badge bg-danger">CT</span><small>GMP:&#8377;<b>3</b> (1.57%)</small></td>
            <td data-label="GMP">&#8377;3 (1.57%)</td>
            <td data-label="Rating">4/5</td>
            <td data-label="Sub">1.49x</td>
            <td data-label="Price (&#8377;)">191</td>
            <td data-label="IPO Size">&#8377;360.76 Cr</td>
            <td data-label="Lot">78</td>
            <td data-label="Open">26-Nov<br><small>Thu</small></td>
            <td data-label="Close">30-Nov<br><small>Mon</small></td>
            <td data-label="BoA Dt">01-Dec<br><small>Tue</small></td>
            <td data-label="Listing">03-Dec<br><small>Thu</small></td>
            <td data-label="Updated-On">30-Nov 10:15</td>
          </tr>
        </tbody>
      </table>
    `;

    const logs: string[] = [];
    const { ipoRecords, subscriptionRecords } = parseInvestorGainCatalogHtml(
      html,
      "investorgain_catalog",
      NOV_30_2026_NOON_IST,
      (line) => logs.push(line)
    );

    // Sub column on Page B is completely ignored
    expect(subscriptionRecords).toEqual([]);
    expect(ipoRecords).toHaveLength(2);

    expect(ipoRecords[0]).toMatchObject({
      investorgainId: "2401",
      companyName: "Mahanadi Coalfields",
      boardType: "MAINBOARD",
      listingPrice: 134,
      priceHigh: 136,
      issueSizeCr: 8981.12,
      lotSize: 110,
      openDate: "19 Nov 2026",
      closeDate: "23 Nov 2026",
      allotmentDate: "24 Nov 2026",
      listingDate: "26 Nov 2026"
    });
    expect(ipoRecords[0].priceLow).toBeUndefined();

    expect(ipoRecords[1]).toMatchObject({
      investorgainId: "1810",
      companyName: "Foodlink F&B Holdings",
      boardType: "MAINBOARD",
      statusHint: "LIVE",
      priceHigh: 191,
      issueSizeCr: 360.76,
      lotSize: 78,
      openDate: "26 Nov 2026",
      closeDate: "30 Nov 2026",
      allotmentDate: "01 Dec 2026",
      listingDate: "03 Dec 2026"
    });
    expect(ipoRecords[1].listingPrice).toBeUndefined();

    // No GMP keys or text anywhere
    expect(JSON.stringify(ipoRecords)).not.toMatch(/gmp/i);
    expect(logs.join("\n")).not.toMatch(/gmp/i);
  });

  it("falls back to header-text column matching when a subscription table has no data-label attributes", () => {
    const html = `
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Total (x)</th>
            <th>QIB (x)</th>
            <th>SHNI (&lt;10L)</th>
            <th>BHNI (&gt;10L)</th>
            <th>NII (Total)</th>
            <th>RII (Retail)</th>
            <th>IPO Size (Cr)</th>
            <th>IPO Price</th>
            <th>Closing Date</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><a href="/subscription/fallback-corp-ipo/1905/" title="Fallback Corp">Fallback Corp</a> <span class="badge bg-secondary">IPO</span></td>
            <td><b>2.35</b><br><small><b>30th Nov 12:30</b></small></td>
            <td>1.80</td>
            <td>2.10</td>
            <td>3.25</td>
            <td>2.88</td>
            <td>1.95</td>
            <td>&#8377;510.50 Cr</td>
            <td>240</td>
            <td>30-11-2026</td>
          </tr>
        </tbody>
      </table>
    `;

    const { records, debug } = parseInvestorGainSubscriptionHtmlWithDebug(
      html,
      "investorgain_subscription",
      NOV_30_2026_NOON_IST
    );

    expect(debug?.mappingMode).toBe("header-text");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      investorgainId: "1905",
      companyName: "Fallback Corp",
      boardType: "MAINBOARD",
      totalSubX: 2.35,
      qibSubX: 1.8,
      sNiiSubX: 2.1,
      bNiiSubX: 3.25,
      niiSubX: 2.88,
      retailSubX: 1.95,
      issueSizeCr: 510.5,
      priceHigh: 240,
      closeDate: "30 Nov 2026"
    });
    expect(records[0].subUpdatedAtMs).toBe(Date.UTC(2026, 10, 30, 7, 0, 0));
  });
});

describe("NSE /api/ipo-bid-details JSON parser (Matangi fixture, header skip, scientific notation)", () => {
  const MATANGI_FIXTURE = {
    data: [
      {
        category: "Category",
        noOfSharesOffered: "No. of Shares Offered",
        noOfTime: "No. of Times",
        noOfsharesBid: "No. of Shares Bid",
        srNo: "Sr. No."
      },
      {
        category: "Qualified Institutional Buyers(QIBs)",
        noOfSharesOffered: "1455397.0",
        noOfTime: "3.5090040848017203",
        noOfsharesBid: "5107000.0",
        srNo: "1"
      },
      {
        category: "Foreign Institutional Investors(FIIs)",
        noOfSharesOffered: "",
        noOfTime: "",
        noOfsharesBid: "1200000.0",
        srNo: "1(a)"
      },
      {
        category: "Non Institutional Investors",
        noOfSharesOffered: "1091548.0",
        noOfTime: "9.758697265356602",
        noOfsharesBid: "10652087.0",
        srNo: "2"
      },
      {
        category: "Bid amount of more than Rs. 10 Lakhs",
        noOfSharesOffered: "727699.0",
        noOfTime: "8.09206403737804",
        noOfsharesBid: "5888587.0",
        srNo: "2.1"
      },
      {
        category: "Corporates",
        noOfSharesOffered: "",
        noOfTime: "",
        noOfsharesBid: "3000000.0",
        srNo: "2.1(a)"
      },
      {
        category: "Bid amount of Rs. 2 Lakhs to Rs. 10 Lakhs",
        noOfSharesOffered: "363849.0",
        noOfTime: "13.091963721313729",
        noOfsharesBid: "4763500.0",
        srNo: "2.2"
      },
      {
        category: "Retail Individual Investors(RIIs)",
        noOfSharesOffered: "2546946.0",
        noOfTime: "7.123493784320516",
        noOfsharesBid: "18143160.0",
        srNo: "3"
      },
      {
        category: "Cut Off",
        noOfSharesOffered: "",
        noOfTime: "",
        noOfsharesBid: "15000000.0",
        srNo: "3(a)"
      },
      {
        category: "Total",
        noOfSharesOffered: "5093891.0",
        noOfTime: "6.65547162277324",
        noOfsharesBid: "3.3902247E7",
        srNo: null
      }
    ],
    updateTime: "Updated as on 02-Dec-2026 10:20:11 hrs"
  };

  it("parses Matangi fixture accurately, skips header row data[0], parses 3.3902247E7 via Number(), ignores empty sub-rows, and parses IST updateTime", () => {
    const expectedIstMs = Date.UTC(2026, 11, 2, 4, 50, 11); // 02-Dec-2026 10:20:11 IST
    expect(parseNseUpdateTimeIstMs("Updated as on 02-Dec-2026 10:20:11 hrs", REF_MS)).toBe(
      expectedIstMs
    );
    expect(parseNseNumericString("3.3902247E7")).toBe(33902247);
    expect(parseNseNumericString("")).toBeUndefined();

    const matangiTarget = {
      symbol: "MATANGI",
      companyName: "Matangi Rubber Limited",
      boardType: "MAINBOARD" as const
    };
    const parsed = parseNseBidDetailsPayload(
      JSON.stringify(MATANGI_FIXTURE),
      matangiTarget,
      "nse_bid_details",
      REF_MS
    );
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      totalSharesOffered: 5093891,
      totalSharesBid: 33902247,
      updateTimeRaw: "Updated as on 02-Dec-2026 10:20:11 hrs"
    });
    expect(parsed!.record).toMatchObject({
      companyName: "Matangi Rubber Limited",
      boardType: "MAINBOARD",
      nseSymbol: "MATANGI",
      source: "nse_bid_details",
      isAuthoritative: true,
      qibSubX: 3.51,
      niiSubX: 9.76,
      bNiiSubX: 8.09,
      sNiiSubX: 13.09,
      retailSubX: 7.12,
      totalSubX: 6.66,
      subUpdatedAtMs: expectedIstMs,
      hasExplicitTimestamp: true
    });

    const record = parseNseBidDetailsJson(
      JSON.stringify(MATANGI_FIXTURE),
      matangiTarget,
      "nse_bid_details",
      REF_MS
    );
    expect(record).toEqual(parsed!.record);
  });

  it("unconditionally skips data[0] header row even if it looks parseable, and computes totalSubX from scientific-notation bid/offered when noOfTime is blank", () => {
    const payload = {
      data: [
        // data[0] MUST be skipped even though srNo="1" and noOfTime="99.99"
        {
          category: "Qualified Institutional Buyers(QIBs)",
          noOfSharesOffered: "1000",
          noOfTime: "99.99",
          noOfsharesBid: "99990",
          srNo: "1"
        },
        {
          category: "Qualified Institutional Buyers(QIBs)",
          noOfSharesOffered: "1455397.0",
          noOfTime: "3.509",
          noOfsharesBid: "5107000.0",
          srNo: "1"
        },
        {
          category: "Total",
          noOfSharesOffered: "5093891.0",
          noOfTime: "",
          noOfsharesBid: "3.3902247E7",
          srNo: null
        }
      ],
      updateTime: "Updated as on 02-Dec-2026 10:20:11 hrs"
    };

    const parsed = parseNseBidDetailsPayload(
      JSON.stringify(payload),
      { symbol: "MATANGI", companyName: "Matangi Rubber Limited", boardType: "MAINBOARD" },
      "nse_bid_details",
      REF_MS
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.record.qibSubX).toBe(3.51);
    expect(parsed!.totalSharesBid).toBe(33902247);
    expect(parsed!.totalSharesOffered).toBe(5093891);
    expect(parsed!.record.totalSubX).toBe(6.66);
  });

  it("extracts smeExchange NSE_SME vs BSE_SME from InvestorGain badges", () => {
    expect(parseInvestorGainNameBadge("Airpro Technology NSE SME GM")).toMatchObject({
      companyName: "Airpro Technology",
      boardType: "SME",
      smeExchange: "NSE_SME"
    });
    expect(parseInvestorGainNameBadge("Antala Industries BSE SME")).toMatchObject({
      companyName: "Antala Industries",
      boardType: "SME",
      smeExchange: "BSE_SME"
    });
    expect(parseInvestorGainNameBadge("Foodlink F&B Holdings IPO CT").smeExchange).toBeUndefined();
  });

  it("matches NSE bid details by category text first (SM and EQ layouts) and srNo second, leaving unparsed categories undefined", () => {
    const smPayload = {
      data: [
        {
          category: "Category",
          noOfSharesOffered: "Shares Offered",
          noOfTime: "No. of times",
          noOfsharesBid: "Shares Bid",
          srNo: "Sr. No."
        },
        // SM layout puts Market Maker at srNo="1" and shifts QIB/NII/Retail down
        {
          category: "Market Maker",
          noOfSharesOffered: "100000",
          noOfTime: "1.00",
          noOfsharesBid: "100000",
          srNo: "1"
        },
        {
          category: "Qualified Institutional Buyers(QIBs)",
          noOfSharesOffered: "500000",
          noOfTime: "11.65",
          noOfsharesBid: "5825000",
          srNo: "2"
        },
        {
          category: "Non Institutional Investors",
          noOfSharesOffered: "400000",
          noOfTime: "7.64",
          noOfsharesBid: "3056000",
          srNo: "3"
        },
        {
          category: "b) Non Institutional Investors (Bid amount of more than Ten Lakh Rupees)",
          noOfSharesOffered: "260000",
          noOfTime: "8.31",
          noOfsharesBid: "2160600",
          srNo: "3.1"
        },
        {
          category: "a) Non Institutional Investors (Bid amount of more than Two Lakh Rupees and upto Ten Lakh Rupees)",
          noOfSharesOffered: "140000",
          noOfTime: "6.31",
          noOfsharesBid: "883400",
          srNo: "3.2"
        },
        {
          category: "Retail Individual Investors (RIIs)",
          noOfSharesOffered: "900000",
          noOfTime: "8.75",
          noOfsharesBid: "7875000",
          srNo: "4"
        },
        {
          category: "Employees",
          noOfSharesOffered: "50000",
          noOfTime: "",
          noOfsharesBid: "",
          srNo: "5"
        },
        {
          category: "Total",
          noOfSharesOffered: "1950000",
          noOfTime: "9.33",
          noOfsharesBid: "18193500",
          srNo: null
        }
      ],
      updateTime: "Updated as on 02-Dec-2026 10:20:11 hrs"
    };

    const layout = extractNseBidDetailsLayout(JSON.stringify(smPayload));
    expect(layout).toHaveLength(9);
    expect(layout[1]).toEqual({ srNo: "1", category: "Market Maker" });
    expect(layout[2]).toEqual({ srNo: "2", category: "Qualified Institutional Buyers(QIBs)" });
    // Ensure layout objects contain ONLY srNo and category (no numeric values)
    for (const row of layout) {
      expect(Object.keys(row).sort()).toEqual(["category", "srNo"]);
    }

    const parsed = parseNseBidDetailsPayload(
      JSON.stringify(smPayload),
      { symbol: "AJPACK", companyName: "Ajpack Packaging Limited", boardType: "SME" },
      "nse_bid_details",
      REF_MS
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.record).toMatchObject({
      qibSubX: 11.65,
      niiSubX: 7.64,
      bNiiSubX: 8.31,
      sNiiSubX: 6.31,
      retailSubX: 8.75,
      totalSubX: 9.33
    });
    // Blank Employees noOfTime stays undefined (never 0)
    expect(parsed!.record.employeeSubX).toBeUndefined();

    // Fallback to srNo when category text is generic/unrecognized (with noOfSharesOffered > 0)
    const srNoFallbackPayload = {
      data: [
        { category: "Header", noOfSharesOffered: "Offered", noOfTime: "Times", srNo: "Sr" },
        { category: "Bucket A", noOfSharesOffered: "100000", noOfTime: "2.50", srNo: "1" },
        { category: "Bucket B", noOfSharesOffered: "100000", noOfTime: "3.50", srNo: "2" },
        { category: "Bucket B1", noOfSharesOffered: "60000", noOfTime: "4.00", srNo: "2.1" },
        { category: "Bucket B2", noOfSharesOffered: "40000", noOfTime: "2.75", srNo: "2.2" },
        { category: "Bucket C", noOfSharesOffered: "200000", noOfTime: "5.25", srNo: "3" },
        { category: "Total", noOfSharesOffered: "400000", noOfTime: "4.10", srNo: null }
      ],
      updateTime: "Updated as on 02-Dec-2026 10:20:11 hrs"
    };
    const fallbackParsed = parseNseBidDetailsPayload(
      JSON.stringify(srNoFallbackPayload),
      { symbol: "FALLBACK", companyName: "Fallback Corp", boardType: "MAINBOARD" },
      "nse_bid_details",
      REF_MS
    );
    expect(fallbackParsed!.record).toMatchObject({
      qibSubX: 2.5,
      niiSubX: 3.5,
      bNiiSubX: 4.0,
      sNiiSubX: 2.75,
      retailSubX: 5.25,
      totalSubX: 4.1
    });
  });

  it("logs nse_bid_details_sm_layout once per run for one SM symbol with only srNo and category (no values)", async () => {
    resetRememberedNseSmeSeries();
    const smBody = JSON.stringify({
      data: [
        { category: "Category", noOfSharesOffered: "Offered", noOfTime: "Times", noOfsharesBid: "Bid", srNo: "Sr. No." },
        { category: "Market Maker", noOfSharesOffered: "100000", noOfTime: "1.00", noOfsharesBid: "100000", srNo: "1" },
        { category: "Qualified Institutional Buyers(QIBs)", noOfSharesOffered: "500000", noOfTime: "9.50", noOfsharesBid: "4750000", srNo: "2" },
        { category: "Retail Individual Investors (RIIs)", noOfSharesOffered: "500000", noOfTime: "6.25", noOfsharesBid: "3125000", srNo: "3" },
        { category: "Total", noOfSharesOffered: "1100000", noOfTime: "7.25", noOfsharesBid: "7975000", srNo: null }
      ],
      updateTime: "Updated as on 02-Dec-2026 10:20:11 hrs"
    });

    const stubClient = {
      fetchNseJson: async (url: string) => {
        if (url.includes("series=SM")) {
          return { ok: true, status: 200, body: smBody, contentType: "application/json" };
        }
        return { ok: false, status: 404, body: "", contentType: "text/html", error: "HTTP 404" };
      }
    } as unknown as PoliteHttpClient;

    const logs: string[] = [];
    await fetchNseBidDetailsForLiveIpos(
      stubClient,
      [
        { symbol: "AJPACK", companyName: "Ajpack Packaging Limited", boardType: "SME" },
        { symbol: "SECOND", companyName: "Second SME Limited", boardType: "SME" }
      ],
      (line) => logs.push(line),
      REF_MS
    );

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const layoutLogs = parsedLogs.filter((e) => e.event === "nse_bid_details_sm_layout");
    expect(layoutLogs).toHaveLength(1);
    expect(layoutLogs[0]).toMatchObject({
      event: "nse_bid_details_sm_layout",
      symbol: "AJPACK",
      series: "SM"
    });
    const rows = layoutLogs[0].rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(["category", "srNo"]);
    }
    expect(JSON.stringify(layoutLogs[0])).not.toContain("9.50");
    expect(JSON.stringify(layoutLogs[0])).not.toContain("4750000");
  });

  it("parses exact A J Packaging NSE SME (series SM) payload: all multiples null, retail null, '2.95176E7' parsed as 29517600, while Matangi EQ still parses", () => {
    const AJ_PACKAGING_SM_FIXTURE = {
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
        {
          category: "Domestic Financial Institutions(Banks/ Financial Institutions(FIs)/ Insurance Companies)",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "400000",
          srNo: "1(a)"
        },
        {
          category: "Mutual Funds",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "5000000",
          srNo: "1(b)"
        },
        {
          category: "Foreign Institutional Investors(FIIs)",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "6000000",
          srNo: "1(c)"
        },
        {
          category: "Others",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "580800",
          srNo: "1(d)"
        },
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
        {
          category: "Corporates",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "8000000",
          srNo: "2.1(a)"
        },
        {
          category: "Individuals(Other than RIIs)",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "5000000",
          srNo: "2.1(b)"
        },
        {
          category: "Others",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "536800",
          srNo: "2.1(c)"
        },
        {
          category: "a) Non Institutional Investors (Bid amount of more than Two Lakh Rupees and upto Ten Lakh Rupees)",
          noOfSharesOffered: "0",
          noOfTime: "0.00",
          noOfsharesBid: "4000000",
          srNo: "2.2"
        },
        {
          category: "Corporates",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "1500000",
          srNo: "2.2(a)"
        },
        {
          category: "Individuals(Other than RIIs)",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "2000000",
          srNo: "2.2(b)"
        },
        {
          category: "Others",
          noOfSharesOffered: "",
          noOfTime: "",
          noOfsharesBid: "500000",
          srNo: "2.2(c)"
        },
        {
          category: "Total",
          noOfSharesOffered: "0.0",
          noOfTime: "0.00",
          noOfsharesBid: "2.95176E7",
          srNo: null
        }
      ],
      updateTime: "Updated as on 03-Dec-2026 19:00:48 hrs"
    };

    const parsedSm = parseNseBidDetailsPayload(
      JSON.stringify(AJ_PACKAGING_SM_FIXTURE),
      {
        symbol: "AJPACK",
        companyName: "A J Packaging Limited",
        boardType: "SME",
        smeExchange: "NSE_SME",
        series: "SM"
      },
      "nse_bid_details",
      REF_MS
    );

    expect(parsedSm).not.toBeNull();
    // Rule 1 & Rule 2: noOfSharesOffered is 0/0.0 and Retail row is absent -> ALL multiples are null (never 0)
    expect(parsedSm!.multiples).toEqual({
      qibSubX: null,
      niiSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      totalSubX: null
    });
    expect(parsedSm!.record.qibSubX).toBeUndefined();
    expect(parsedSm!.record.niiSubX).toBeUndefined();
    expect(parsedSm!.record.bNiiSubX).toBeUndefined();
    expect(parsedSm!.record.sNiiSubX).toBeUndefined();
    expect(parsedSm!.record.retailSubX).toBeUndefined();
    expect(parsedSm!.record.employeeSubX).toBeUndefined();
    expect(parsedSm!.record.totalSubX).toBeUndefined();

    // Scientific notation "2.95176E7" parsed as 29517600 + all raw bid counts captured
    expect(parsedSm!.totalSharesBid).toBe(29517600);
    expect(parsedSm!.totalSharesOffered).toBe(0);
    expect(parsedSm!.bids).toEqual({
      qibBid: 11980800,
      niiBid: 17536800,
      bNiiBid: 13536800,
      sNiiBid: 4000000,
      totalBid: 29517600
    });
    expect(parsedSm!.record).toMatchObject({
      nseSeries: "SM",
      qibBid: 11980800,
      niiBid: 17536800,
      bNiiBid: 13536800,
      sNiiBid: 4000000,
      totalBid: 29517600,
      hasExplicitTimestamp: true
    });
    expect(parsedSm!.record.subUpdatedAtMs).toBe(Date.UTC(2026, 11, 3, 13, 30, 48));

    // Rule 6: Mainboard (series EQ) fixture (Matangi) with noOfSharesOffered > 0 still parses as before
    const MATANGI_EQ_FIXTURE = {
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
          noOfSharesOffered: "1455397.0",
          noOfTime: "3.51",
          noOfsharesBid: "5107000.0",
          srNo: "1"
        },
        {
          category: "Non Institutional Investors",
          noOfSharesOffered: "1091548.0",
          noOfTime: "9.76",
          noOfsharesBid: "10653500.0",
          srNo: "2"
        },
        {
          category: "b) Non Institutional Investors (Bid amount of more than Ten Lakh Rupees)",
          noOfSharesOffered: "727699.0",
          noOfTime: "8.09",
          noOfsharesBid: "5887000.0",
          srNo: "2.1"
        },
        {
          category: "a) Non Institutional Investors (Bid amount of more than Two Lakh Rupees and upto Ten Lakh Rupees)",
          noOfSharesOffered: "363849.0",
          noOfTime: "13.09",
          noOfsharesBid: "4762500.0",
          srNo: "2.2"
        },
        {
          category: "Retail Individual Investors(RIIs)",
          noOfSharesOffered: "2546946.0",
          noOfTime: "7.12",
          noOfsharesBid: "18141747.0",
          srNo: "3"
        },
        {
          category: "Total",
          noOfSharesOffered: "5093891.0",
          noOfTime: "6.66",
          noOfsharesBid: "3.3902247E7",
          srNo: null
        }
      ],
      updateTime: "Updated as on 02-Dec-2026 10:20:11 hrs"
    };

    const parsedEq = parseNseBidDetailsPayload(
      JSON.stringify(MATANGI_EQ_FIXTURE),
      { symbol: "MATANGI", companyName: "Matangi Rubber Limited", boardType: "MAINBOARD", series: "EQ" },
      "nse_bid_details",
      REF_MS
    );
    expect(parsedEq).not.toBeNull();
    expect(parsedEq!.multiples).toEqual({
      totalSubX: 6.66,
      qibSubX: 3.51,
      niiSubX: 9.76,
      bNiiSubX: 8.09,
      sNiiSubX: 13.09,
      retailSubX: 7.12,
      employeeSubX: null
    });
    expect(parsedEq!.totalSharesBid).toBe(33902247);
  });
});





