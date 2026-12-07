import { describe, expect, it } from "vitest";
import { isIpoListed } from "../src/dates.js";
import { applyPriceOverridesWithStats, hasLegacyGmpFields } from "../src/merge.js";
import { parseIpoWatchListedHtml } from "../src/parsers/htmlTables.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  IpoOverrideRecord
} from "../src/types.js";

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
    id: "sample-ipo-mainboard",
    companyName: "Sample IPO Limited",
    normalizedKey: "sample",
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "01 Dec 2026",
    closeDate: "03 Dec 2026",
    allotmentDate: "04 Dec 2026",
    listingDate: "08 Dec 2026",
    priceLow: 100,
    priceHigh: 100,
    lastRealPriceLow: 0,
    lastRealPriceHigh: 0,
    priceBandIncomplete: true,
    lotSize: 100,
    issueSizeCr: 500,
    registrarName: "",
    registrarUrl: "",
    qibSubX: null,
    bNiiSubX: null,
    sNiiSubX: null,
    niiSubX: null,
    retailSubX: null,
    employeeSubX: null,
    totalSubX: null,
    subUpdatedAtMs: null,
    sources: ["investorgain_catalog"],
    lastSeenAtMs: istDateTimeUtcMs(2026, 12, 6, 10, 0),
    ...overrides
  };
}

class InMemorySyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;
  overrides: IpoOverrideRecord[] = [];

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle;
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta;
  }

  async readOverrides(): Promise<IpoOverrideRecord[]> {
    return this.overrides;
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

describe("Admin override price bands (ipo_overrides)", () => {
  it("applies published==true pricing.priceLow/priceHigh overrides to all 6 IPOs, clears priceBandIncomplete, sets lastRealPriceLow/High, and logs overridePriceApplied", async () => {
    const nowMs = istDateTimeUtcMs(2026, 12, 6, 12, 0);
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(nowMs - 30 * 60_000).toISOString(),
      lastSuccessAt: new Date(nowMs - 30 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "matangi-rubber-mainboard",
          companyName: "Matangi Rubber Limited",
          normalizedKey: "matangi rubber",
          priceLow: 172,
          priceHigh: 172,
          priceBandIncomplete: true
        }),
        makeExistingItem({
          id: "monomark-engineering-sme",
          companyName: "Monomark Engineering (India) Limited",
          normalizedKey: "monomark engineering",
          boardType: "SME",
          priceLow: 65,
          priceHigh: 65,
          priceBandIncomplete: true
        }),
        makeExistingItem({
          id: "a-j-packaging-sme",
          companyName: "A J Packaging Limited",
          normalizedKey: "a j packaging",
          boardType: "SME",
          priceLow: 180,
          priceHigh: 180,
          priceBandIncomplete: true
        }),
        makeExistingItem({
          id: "swara-fibrotech-sme",
          companyName: "Swara Fibrotech Limited",
          normalizedKey: "swara fibrotech",
          boardType: "SME",
          priceLow: 111,
          priceHigh: 111,
          priceBandIncomplete: true
        }),
        makeExistingItem({
          id: "vishwas-agri-seeds-sme",
          companyName: "Vishwas Agri Seeds Limited",
          normalizedKey: "vishwas agri seeds",
          boardType: "SME",
          priceLow: 90,
          priceHigh: 90,
          priceBandIncomplete: true
        }),
        makeExistingItem({
          id: "cloud-interiors-sme",
          companyName: "Cloud Interiors Limited",
          normalizedKey: "cloud interiors",
          boardType: "SME",
          priceLow: 66,
          priceHigh: 66,
          priceBandIncomplete: true
        })
      ]
    };

    store.overrides = [
      {
        id: "matangi-rubber-mainboard",
        companyName: "Matangi Rubber",
        published: true,
        pricing: { priceLow: 163, priceHigh: 172 }
      },
      {
        id: "monomark-override",
        companyName: "Monomark Engineering",
        published: true,
        pricing: { priceLow: 60, priceHigh: 65 }
      },
      {
        id: "a-j-packaging-sme",
        companyName: "A J Packaging",
        published: true,
        pricing: { priceLow: 175, priceHigh: 180 }
      },
      {
        id: "swara-fibrotech-sme",
        companyName: "Swara Fibrotech",
        published: true,
        pricing: { priceLow: 105, priceHigh: 111 }
      },
      {
        id: "vishwas-agri-seeds-sme",
        companyName: "Vishwas Agri Seeds",
        published: true,
        pricing: { priceLow: 85, priceHigh: 90 }
      },
      {
        id: "cloud-interiors-sme",
        companyName: "Cloud Interiors",
        published: true,
        pricing: { priceLow: 64, priceHigh: 66 }
      }
    ];

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: []
        }
      ]
    });

    const expected: Array<[string, number, number]> = [
      ["matangi-rubber-mainboard", 163, 172],
      ["monomark-engineering-sme", 60, 65],
      ["a-j-packaging-sme", 175, 180],
      ["swara-fibrotech-sme", 105, 111],
      ["vishwas-agri-seeds-sme", 85, 90],
      ["cloud-interiors-sme", 64, 66]
    ];

    const appliedEvents = parseJsonLogs(logs).filter((e) => e.event === "overridePriceApplied");
    expect(appliedEvents).toHaveLength(6);

    for (const [id, low, high] of expected) {
      const item = store.bundle!.ipos.find((i) => i.id === id)!;
      expect(item).toBeDefined();
      expect(item.priceLow).toBe(low);
      expect(item.priceHigh).toBe(high);
      expect(item.lastRealPriceLow).toBe(low);
      expect(item.lastRealPriceHigh).toBe(high);
      expect(item.priceBandIncomplete).toBeUndefined();
      expect(
        appliedEvents.some((e) => e.id === id && e.priceLow === low && e.priceHigh === high)
      ).toBe(true);
    }
  });

  it("supports priceLow-only override (keeps stored priceHigh) and ignores unpublished overrides", () => {
    const items = [
      makeExistingItem({
        id: "matangi-rubber-mainboard",
        companyName: "Matangi Rubber Limited",
        normalizedKey: "matangi rubber",
        priceLow: 172,
        priceHigh: 172,
        priceBandIncomplete: true
      }),
      makeExistingItem({
        id: "draft-only-sme",
        companyName: "Draft Only Limited",
        normalizedKey: "draft only",
        boardType: "SME",
        priceLow: 90,
        priceHigh: 90,
        priceBandIncomplete: true
      })
    ];

    const res = applyPriceOverridesWithStats(items, [
      {
        id: "matangi-rubber-mainboard",
        published: true,
        pricing: { priceLow: 163 }
      },
      {
        id: "draft-only-sme",
        published: false,
        pricing: { priceLow: 85, priceHigh: 90 }
      }
    ]);

    const matangi = res.items.find((i) => i.id === "matangi-rubber-mainboard")!;
    expect(matangi.priceLow).toBe(163);
    expect(matangi.priceHigh).toBe(172);
    expect(matangi.lastRealPriceLow).toBe(163);
    expect(matangi.lastRealPriceHigh).toBe(172);
    expect(matangi.priceBandIncomplete).toBeUndefined();

    const draft = res.items.find((i) => i.id === "draft-only-sme")!;
    expect(draft.priceLow).toBe(90);
    expect(draft.priceHigh).toBe(90);
    expect(draft.priceBandIncomplete).toBe(true);

    expect(res.applied).toHaveLength(1);
    expect(res.applied[0].id).toBe("matangi-rubber-mainboard");
  });
});

describe("IPOWatch listed table (table index 1 only, no GMP)", () => {
  const sampleGmpPageHtml = `
    <html>
      <body>
        <h2>IPO GMP Today</h2>
        <table>
          <thead>
            <tr>
              <th>IPO</th>
              <th>GMP</th>
              <th>Price</th>
              <th>Est Listing</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Should Never Be Parsed Live IPO</td>
              <td>₹50 (25%)</td>
              <td>₹200</td>
              <td>₹250</td>
            </tr>
          </tbody>
        </table>

        <h2>Recently Listed IPOs</h2>
        <table>
          <thead>
            <tr>
              <th>Company</th>
              <th>List Date</th>
              <th>Issue Price</th>
              <th>List Price</th>
              <th>GMP</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><a href="/foodlink-ipo/">Foodlink F&amp;B Holdings</a></td>
              <td>03 Dec 2026</td>
              <td>₹191</td>
              <td>₹192 (+0.52%)</td>
              <td>₹5</td>
            </tr>
            <tr>
              <td>Shree Siddhivinayak Greentech Industries SME</td>
              <td>02 Dec 2026</td>
              <td>₹142</td>
              <td>₹141 (-0.70%)</td>
              <td>₹10</td>
            </tr>
            <tr>
              <td>Too Old Listed Corp</td>
              <td>10 Nov 2026</td>
              <td>₹100</td>
              <td>₹120</td>
              <td>₹15</td>
            </tr>
          </tbody>
        </table>
      </body>
    </html>
  `;

  it("parses only table index 1 (Company, List Date, Issue Price, List Price), ignores table 0 and GMP, and filters to 14 days IST", () => {
    const dec6Noon = istDateTimeUtcMs(2026, 12, 6, 12, 0);
    const parsed = parseIpoWatchListedHtml(sampleGmpPageHtml, "ipowatch_listed", dec6Noon);

    expect(parsed.subscriptionRecords).toHaveLength(0);
    expect(parsed.ipoRecords).toHaveLength(2);

    const foodlink = parsed.ipoRecords.find((r) => r.companyName.includes("Foodlink"))!;
    expect(foodlink).toMatchObject({
      companyName: "Foodlink F&B Holdings",
      listingDate: "03 Dec 2026",
      priceHigh: 191,
      listingPrice: 192,
      source: "ipowatch_listed",
      statusHint: "CLOSED"
    });
    expect(foodlink.priceLow).toBeUndefined();

    const shree = parsed.ipoRecords.find((r) => r.companyName.includes("Shree Siddhivinayak"))!;
    expect(shree).toMatchObject({
      companyName: "Shree Siddhivinayak Greentech Industries",
      boardType: "SME",
      listingDate: "02 Dec 2026",
      priceHigh: 142,
      listingPrice: 141,
      source: "ipowatch_listed",
      statusHint: "CLOSED"
    });
    expect(shree.priceLow).toBeUndefined();
  });

  it("restores missing Foodlink and Shree Siddhivinayak into the Listed group and logs listedFromIpowatch without any GMP fields", async () => {
    const dec6Noon = istDateTimeUtcMs(2026, 12, 6, 12, 0);
    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(dec6Noon - 60 * 60_000).toISOString(),
      lastSuccessAt: new Date(dec6Noon - 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "active-live-mainboard",
          companyName: "Active Live Ventures Limited",
          normalizedKey: "active live ventures",
          openDate: "05 Dec 2026",
          closeDate: "08 Dec 2026",
          allotmentDate: "09 Dec 2026",
          listingDate: "11 Dec 2026",
          priceLow: 100,
          priceHigh: 110,
          lastRealPriceLow: 100,
          lastRealPriceHigh: 110,
          priceBandIncomplete: undefined
        })
      ]
    };

    const parsedListed = parseIpoWatchListedHtml(sampleGmpPageHtml, "ipowatch_listed", dec6Noon);
    const logs: string[] = [];

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: dec6Noon,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Active Live Ventures Limited",
              boardType: "MAINBOARD",
              openDate: "05 Dec 2026",
              closeDate: "08 Dec 2026",
              allotmentDate: "09 Dec 2026",
              listingDate: "11 Dec 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 130,
              issueSizeCr: 400,
              source: "investorgain_catalog"
            }
          ],
          subscriptionRecords: []
        },
        {
          sourceName: "ipowatch_listed",
          kind: "catalog",
          ok: true,
          ipoRecords: parsedListed.ipoRecords,
          subscriptionRecords: []
        }
      ]
    });

    const finalIpos = store.bundle!.ipos;
    expect(hasLegacyGmpFields(finalIpos)).toBe(false);

    const foodlink = finalIpos.find((i) => i.companyName.includes("Foodlink"))!;
    expect(foodlink).toBeDefined();
    expect(isIpoListed(foodlink, dec6Noon)).toBe(true);
    expect(foodlink.listingDate).toBe("03 Dec 2026");
    expect(foodlink.priceHigh).toBe(191);
    expect(foodlink.listingPrice).toBe(192);
    expect(foodlink.sources).toContain("ipowatch_listed");

    const shree = finalIpos.find((i) => i.companyName.includes("Shree Siddhivinayak"))!;
    expect(shree).toBeDefined();
    expect(isIpoListed(shree, dec6Noon)).toBe(true);
    expect(shree.listingDate).toBe("02 Dec 2026");
    expect(shree.priceHigh).toBe(142);
    expect(shree.listingPrice).toBe(141);
    expect(shree.sources).toContain("ipowatch_listed");

    const listedLog = parseJsonLogs(logs).find((e) => e.event === "listedFromIpowatch");
    expect(listedLog).toBeDefined();
    expect(listedLog!.count).toBe(2);
    expect(listedLog!.ids).toEqual(expect.arrayContaining([foodlink.id, shree.id]));
  });
});
