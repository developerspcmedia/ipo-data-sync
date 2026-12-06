import { describe, expect, it } from "vitest";
import { computeIposHash, mergeDailySubscriptions } from "../src/merge.js";
import {
  extractInvestorGainSubscriptionPathFromHref,
  parseInvestorGainDetailDailySubscriptionHtml,
  parseInvestorGainSubscriptionHtmlWithDebug
} from "../src/parsers/htmlTables.js";
import type { DailySubscriptionEntry, IpoBundleItem } from "../src/types.js";

describe("Day-Wise Subscription pipeline", () => {
  it("extracts only safe /subscription/<slug>/<id>/ paths and rejects /gmp/ or foreign hosts", () => {
    expect(
      extractInvestorGainSubscriptionPathFromHref("/subscription/acme-tech-ipo/1652/")
    ).toBe("/subscription/acme-tech-ipo/1652/");
    expect(
      extractInvestorGainSubscriptionPathFromHref(
        "https://www.investorgain.com/subscription/acme-tech-ipo/1652?ref=live"
      )
    ).toBe("/subscription/acme-tech-ipo/1652/");
    expect(
      extractInvestorGainSubscriptionPathFromHref("/gmp/acme-tech-ipo/1652/")
    ).toBeUndefined();
    expect(
      extractInvestorGainSubscriptionPathFromHref("https://evil.example.com/subscription/foo/12/")
    ).toBeUndefined();
  });

  it("extracts subscriptionPagePath from InvestorGain Page A subscription table links", () => {
    const html = `
      <table>
        <thead>
          <tr>
            <th>IPO</th>
            <th>QIB</th>
            <th>bNII</th>
            <th>sNII</th>
            <th>RII</th>
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td data-label="Name">
              <a href="/subscription/acme-systems-ipo/1742/">Acme Systems IPO</a>
            </td>
            <td data-label="QIB">10.52</td>
            <td data-label="BHNI">10.07</td>
            <td data-label="SHNI">14.08</td>
            <td data-label="RII">8.42</td>
            <td data-label="Total">9.66</td>
          </tr>
        </tbody>
      </table>
    `;
    const { records } = parseInvestorGainSubscriptionHtmlWithDebug(
      html,
      "investorgain_subscription",
      Date.UTC(2026, 11, 1, 11, 30)
    );
    expect(records).toHaveLength(1);
    expect(records[0].investorgainId).toBe("1742");
    expect(records[0].subscriptionPagePath).toBe("/subscription/acme-systems-ipo/1742/");
  });

  it("parses Day 1 / Day 2 / Day 3 rows from detail HTML while ignoring any GMP column", () => {
    const html = `
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>QIB</th>
            <th>NII</th>
            <th>bNII</th>
            <th>sNII</th>
            <th>Retail</th>
            <th>Total</th>
            <th>GMP</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Day 1 (01 Dec 2026 05:00 PM)</td>
            <td>10.52x</td>
            <td>11.41x</td>
            <td>10.07x</td>
            <td>14.08x</td>
            <td>8.42x</td>
            <td>9.66x</td>
            <td>₹95 (32%)</td>
          </tr>
          <tr>
            <td>Day 2 (02 Dec 2026 05:00 PM)</td>
            <td>10.61x</td>
            <td>60.42x</td>
            <td>57.58x</td>
            <td>66.08x</td>
            <td>30.69x</td>
            <td>31.32x</td>
            <td>₹110 (37%)</td>
          </tr>
          <tr>
            <td>Day 3 (03 Dec 2026 05:00 PM)</td>
            <td>166.19x</td>
            <td>527.15x</td>
            <td>597.39x</td>
            <td>386.69x</td>
            <td>115.63x</td>
            <td>218.26x</td>
            <td>₹140 (45%)</td>
          </tr>
        </tbody>
      </table>
    `;
    const rows = parseInvestorGainDetailDailySubscriptionHtml(
      html,
      Date.UTC(2026, 11, 3, 12, 0)
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      dayLabel: "Day 1",
      dateLabel: "01-12-26",
      timeLabel: "05:00 PM",
      qibX: 10.52,
      niiX: 11.41,
      bNiiX: 10.07,
      sNiiX: 14.08,
      retailX: 8.42,
      totalX: 9.66
    });
    expect(rows[2].dayLabel).toBe("Day 3");
    expect(rows[2].totalX).toBe(218.26);
    expect(JSON.stringify(rows).toLowerCase()).not.toContain("gmp");
  });

  it("accumulates Day 1, Day 2, and Day 3 snapshots monotonically across IST days without overwriting prior days", () => {
    const schedule = {
      openDate: "1 Dec 2026",
      closeDate: "3 Dec 2026",
      status: "LIVE" as const
    };

    // Day 1 at 14:30 IST (09:00 UTC)
    const day1RunMs = Date.UTC(2026, 11, 1, 9, 0);
    const afterDay1 = mergeDailySubscriptions(
      undefined,
      undefined,
      {
        qibSubX: 10.52,
        bNiiSubX: 10.07,
        sNiiSubX: 14.08,
        niiSubX: 11.41,
        retailSubX: 8.42,
        totalSubX: 9.66
      },
      schedule,
      day1RunMs,
      day1RunMs
    );
    expect(afterDay1).toHaveLength(1);
    expect(afterDay1[0].dayLabel).toBe("Day 1");
    expect(afterDay1[0].dateLabel).toBe("01-12-26");
    expect(afterDay1[0].timeLabel).toBe("02:30 PM");

    // Day 1 EOD at 17:45 IST (12:15 UTC) updates Day 1 monotonically and marks 05:00 PM
    const day1EodMs = Date.UTC(2026, 11, 1, 12, 15);
    const afterDay1Eod = mergeDailySubscriptions(
      afterDay1,
      undefined,
      {
        qibSubX: 10.52,
        bNiiSubX: 10.07,
        sNiiSubX: 14.08,
        niiSubX: 11.41,
        retailSubX: 8.42,
        totalSubX: 9.66
      },
      schedule,
      day1EodMs,
      day1EodMs
    );
    expect(afterDay1Eod).toHaveLength(1);
    expect(afterDay1Eod[0].timeLabel).toBe("05:00 PM");

    // Day 2 at 17:30 IST (12:00 UTC) appends Day 2 and leaves Day 1 untouched
    const day2EodMs = Date.UTC(2026, 11, 2, 12, 0);
    const afterDay2 = mergeDailySubscriptions(
      afterDay1Eod,
      undefined,
      {
        qibSubX: 10.61,
        bNiiSubX: 57.58,
        sNiiSubX: 66.08,
        niiSubX: 60.42,
        retailSubX: 30.69,
        totalSubX: 31.32
      },
      schedule,
      day2EodMs,
      day2EodMs
    );
    expect(afterDay2).toHaveLength(2);
    expect(afterDay2[0].totalX).toBe(9.66);
    expect(afterDay2[1].dayLabel).toBe("Day 2");
    expect(afterDay2[1].dateLabel).toBe("02-12-26");
    expect(afterDay2[1].totalX).toBe(31.32);

    // Post-close next morning (Dec 4, 09:00 IST) clamps snapshot to closeDate (Day 3, 03-12-26, 05:00 PM)
    const nextMorningMs = Date.UTC(2026, 11, 4, 3, 30);
    const afterClose = mergeDailySubscriptions(
      afterDay2,
      undefined,
      {
        qibSubX: 166.19,
        bNiiSubX: 597.39,
        sNiiSubX: 386.69,
        niiSubX: 527.15,
        retailSubX: 115.63,
        totalSubX: 218.26
      },
      { ...schedule, status: "CLOSED" },
      nextMorningMs,
      nextMorningMs
    );
    expect(afterClose).toHaveLength(3);
    expect(afterClose[2]).toEqual({
      dayLabel: "Day 3",
      dateLabel: "03-12-26",
      timeLabel: "05:00 PM",
      qibX: 166.19,
      niiX: 527.15,
      bNiiX: 597.39,
      sNiiX: 386.69,
      retailX: 115.63,
      totalX: 218.26
    });
  });

  it("changes computeIposHash when dailySubscriptions is populated so Firestore bundle writes", () => {
    const baseItem: IpoBundleItem = {
      id: "acme-mainboard",
      companyName: "Acme Ltd",
      normalizedKey: "acme",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "1 Dec 2026",
      closeDate: "3 Dec 2026",
      allotmentDate: "4 Dec 2026",
      listingDate: "8 Dec 2026",
      priceLow: 100,
      priceHigh: 110,
      lotSize: 100,
      issueSizeCr: 500,
      qibSubX: 10.52,
      bNiiSubX: 10.07,
      sNiiSubX: 14.08,
      niiSubX: 11.41,
      retailSubX: 8.42,
      employeeSubX: null,
      totalSubX: 9.66,
      subUpdatedAtMs: Date.UTC(2026, 11, 1, 11, 30),
      registrarName: "KFin",
      registrarUrl: "https://kfintech.com",
      sources: ["investorgain_subscription"]
    };
    const daily: DailySubscriptionEntry[] = [
      {
        dayLabel: "Day 1",
        dateLabel: "01-12-26",
        timeLabel: "05:00 PM",
        qibX: 10.52,
        niiX: 11.41,
        bNiiX: 10.07,
        sNiiX: 14.08,
        retailX: 8.42,
        totalX: 9.66
      }
    ];

    const hashBefore = computeIposHash([baseItem]);
    const hashAfter = computeIposHash([{ ...baseItem, dailySubscriptions: daily }]);
    expect(hashAfter).not.toBe(hashBefore);
  });
});
