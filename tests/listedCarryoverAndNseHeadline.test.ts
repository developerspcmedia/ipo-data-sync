import { describe, expect, it } from "vitest";
import { mergeIpoCatalogWithStats } from "../src/merge.js";
import { isIpoListed } from "../src/dates.js";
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
    priceHigh: 110,
    lastRealPriceLow: 100,
    lastRealPriceHigh: 110,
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
    lastSeenAtMs: istDateTimeUtcMs(2026, 12, 4, 10, 0),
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

describe("14-day listed carryover and InvestorGain-only headline subscriptions", () => {
  it("Encube (Mainboard): with InvestorGain 2.35 and NSE 3.25 keeps headline 2.35 with scope COMBINED_NSE_BSE and stores NSE in nseSubscription", async () => {
    const nowMs = istDateTimeUtcMs(2026, 12, 4, 13, 0);
    const igTs = istDateTimeUtcMs(2026, 12, 4, 12, 30);
    const nseTs = istDateTimeUtcMs(2026, 12, 4, 12, 50); // newer AND higher than IG

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(nowMs - 60 * 60_000).toISOString(),
      lastSuccessAt: new Date(nowMs - 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "encube-ethicals-mainboard",
          companyName: "Encube Ethicals Limited",
          normalizedKey: "encube ethicals",
          boardType: "MAINBOARD",
          status: "LIVE",
          openDate: "02 Dec 2026",
          closeDate: "04 Dec 2026",
          allotmentDate: "07 Dec 2026",
          listingDate: "09 Dec 2026",
          nseSymbol: "ENCUBE",
          lastSeenAtMs: nowMs - 60 * 60_000
        })
      ]
    };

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
          subscriptionRecords: [
            {
              companyName: "Encube Ethicals Limited",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              totalSubX: 2.35,
              qibSubX: 1.8,
              niiSubX: 3.1,
              retailSubX: 2.4,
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
              companyName: "Encube Ethicals Limited",
              boardType: "MAINBOARD",
              source: "nse_bid_details",
              isAuthoritative: true,
              nseSymbol: "ENCUBE",
              totalSubX: 3.25,
              qibSubX: 2.5,
              niiSubX: 4.1,
              retailSubX: 3.3,
              subUpdatedAtMs: nseTs,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });

    const encube = store.bundle!.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(encube).toMatchObject({
      totalSubX: 2.35,
      qibSubX: 1.8,
      niiSubX: 3.1,
      retailSubX: 2.4,
      subUpdatedAtMs: igTs,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE"
    });
    expect(encube.nseSubscription).toMatchObject({
      totalSubX: 3.25,
      qibSubX: 2.5,
      niiSubX: 4.1,
      retailSubX: 3.3,
      updatedAtMs: nseTs,
      scope: "NSE_ONLY"
    });

    const ignoredEvent = parseJsonLogs(logs).find(
      (e) => e.event === "subscriptionNseIgnored" && e.id === "encube-ethicals-mainboard"
    );
    expect(ignoredEvent).toMatchObject({
      event: "subscriptionNseIgnored",
      id: "encube-ethicals-mainboard",
      source: "nse_bid_details",
      values: {
        totalSubX: 3.25,
        qibSubX: 2.5,
        niiSubX: 4.1,
        retailSubX: 3.3
      }
    });
  });

  it("Mainboard with only NSE subscription (no InvestorGain row) keeps headline null and stores NSE only in nseSubscription", () => {
    const nowMs = istDateTimeUtcMs(2026, 12, 4, 14, 0);
    const nseTs = istDateTimeUtcMs(2026, 12, 4, 13, 45);

    const existing = makeExistingItem({
      id: "alpha-mainboard",
      companyName: "Alpha Tech Limited",
      normalizedKey: "alpha tech",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "03 Dec 2026",
      closeDate: "05 Dec 2026",
      listingDate: "10 Dec 2026",
      nseSymbol: "ALPHATECH",
      lastSeenAtMs: nowMs - 30 * 60_000
    });

    const res = mergeIpoCatalogWithStats(
      [existing],
      [
        {
          companyName: "Alpha Tech Limited",
          boardType: "MAINBOARD",
          openDate: "03 Dec 2026",
          closeDate: "05 Dec 2026",
          listingDate: "10 Dec 2026",
          priceLow: 200,
          priceHigh: 210,
          lotSize: 70,
          issueSizeCr: 450,
          source: "investorgain_catalog"
        }
      ],
      [
        {
          companyName: "Alpha Tech Limited",
          boardType: "MAINBOARD",
          source: "nse_bid_details",
          isAuthoritative: true,
          nseSymbol: "ALPHATECH",
          totalSubX: 1.9,
          qibSubX: 0.8,
          niiSubX: 2.2,
          retailSubX: 2.6,
          subUpdatedAtMs: nseTs,
          hasExplicitTimestamp: true
        }
      ],
      nowMs,
      20,
      true
    );

    const alpha = res.ipos.find((i) => i.id === "alpha-tech-mainboard")!;
    expect(alpha.totalSubX).toBeNull();
    expect(alpha.qibSubX).toBeNull();
    expect(alpha.niiSubX).toBeNull();
    expect(alpha.retailSubX).toBeNull();
    expect(alpha.subscriptionSource).toBeUndefined();
    expect(alpha.subscriptionScope).toBeUndefined();
    expect(alpha.nseSubscription).toMatchObject({
      totalSubX: 1.9,
      qibSubX: 0.8,
      niiSubX: 2.2,
      retailSubX: 2.6,
      scope: "NSE_ONLY"
    });
    expect(
      res.subscriptionNseIgnored.some(
        (n) => n.id === "alpha-tech-mainboard" && n.source === "nse_bid_details"
      )
    ).toBe(true);
  });

  it("Yogiraj SME: with only NSE 0.01 has null headline and logs subscriptionNseIgnored", async () => {
    const nowMs = istDateTimeUtcMs(2026, 12, 4, 14, 0);
    const nseTs = istDateTimeUtcMs(2026, 12, 4, 13, 50);

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(nowMs - 60 * 60_000).toISOString(),
      lastSuccessAt: new Date(nowMs - 60 * 60_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [
        makeExistingItem({
          id: "yogiraj-sme",
          companyName: "Yogiraj Engineering Limited",
          normalizedKey: "yogiraj engineering",
          boardType: "SME",
          smeExchange: "NSE_SME",
          status: "LIVE",
          openDate: "03 Dec 2026",
          closeDate: "05 Dec 2026",
          allotmentDate: "08 Dec 2026",
          listingDate: "10 Dec 2026",
          nseSymbol: "YOGIRAJ",
          lastSeenAtMs: nowMs - 60 * 60_000
        })
      ]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "nse_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: [
            {
              companyName: "Yogiraj Engineering Limited",
              boardType: "SME",
              smeExchange: "NSE_SME",
              source: "nse_subscription",
              nseSymbol: "YOGIRAJ",
              nseSeries: "SM",
              totalSubX: 0.01,
              subUpdatedAtMs: nseTs,
              hasExplicitTimestamp: true
            }
          ]
        }
      ]
    });

    const yogiraj = store.bundle!.ipos.find((i) => i.id === "yogiraj-sme")!;
    expect(yogiraj).toMatchObject({
      totalSubX: null,
      qibSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      subUpdatedAtMs: null
    });
    expect(yogiraj.subscriptionSource).toBeUndefined();
    expect(yogiraj.subscriptionScope).toBeUndefined();

    const ignoredEvent = parseJsonLogs(logs).find(
      (e) => e.event === "subscriptionNseIgnored" && e.id === "yogiraj-sme"
    );
    expect(ignoredEvent).toMatchObject({
      event: "subscriptionNseIgnored",
      id: "yogiraj-sme",
      source: "nse_subscription",
      values: { totalSubX: 0.01 }
    });
  });

  it("Foodlink (listed 03 Dec) and Shree Siddhivinayak (listed 02 Dec) stay in the Listed group on 04 Dec without any source and log carriedByListingWindow", async () => {
    const dec4Noon = istDateTimeUtcMs(2026, 12, 4, 12, 0);
    const staleSeenMs = dec4Noon - 4 * DAY_MS; // older than 24h TTL

    const foodlink = makeExistingItem({
      id: "foodlink-f-and-b-holdings-mainboard",
      companyName: "Foodlink F&B Holdings (India) Limited",
      normalizedKey: "foodlink f and b holdings",
      boardType: "MAINBOARD",
      status: "CLOSED",
      openDate: "26 Nov 2026",
      closeDate: "28 Nov 2026",
      allotmentDate: "01 Dec 2026",
      listingDate: "03 Dec 2026",
      totalSubX: 3.1,
      subUpdatedAtMs: istDateTimeUtcMs(2026, 11, 28, 18, 0),
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE",
      lastSeenAtMs: staleSeenMs
    });

    const shreeSiddhivinayak = makeExistingItem({
      id: "shree-siddhivinayak-greentech-industries-sme",
      companyName: "Shree Siddhivinayak Greentech Industries Limited",
      normalizedKey: "shree siddhivinayak greentech industries",
      boardType: "SME",
      status: "CLOSED",
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      allotmentDate: "30 Nov 2026",
      listingDate: "02 Dec 2026",
      totalSubX: 4.5,
      subUpdatedAtMs: istDateTimeUtcMs(2026, 11, 27, 18, 0),
      subscriptionSource: "investorgain",
      subscriptionScope: "COMPLETE",
      lastSeenAtMs: staleSeenMs
    });

    const expiredListed = makeExistingItem({
      id: "old-listed-mainboard",
      companyName: "Old Listed Ventures Limited",
      normalizedKey: "old listed ventures",
      boardType: "MAINBOARD",
      status: "CLOSED",
      openDate: "05 Nov 2026",
      closeDate: "07 Nov 2026",
      allotmentDate: "10 Nov 2026",
      listingDate: "15 Nov 2026", // 19 days before 04 Dec -> outside 14-day window
      lastSeenAtMs: staleSeenMs
    });

    const store = new InMemorySyncStore();
    store.bundle = {
      version: 1,
      updatedAt: new Date(staleSeenMs).toISOString(),
      lastSuccessAt: new Date(staleSeenMs).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [foodlink, shreeSiddhivinayak, expiredListed]
    };

    const logs: string[] = [];
    // Catalog run on 04 Dec where NO source lists Foodlink, Shree Siddhivinayak, or Old Listed
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: dec4Noon,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Fresh Live IPO Limited",
              boardType: "MAINBOARD",
              openDate: "03 Dec 2026",
              closeDate: "05 Dec 2026",
              allotmentDate: "08 Dec 2026",
              listingDate: "10 Dec 2026",
              priceLow: 120,
              priceHigh: 126,
              lotSize: 110,
              issueSizeCr: 300,
              source: "investorgain_catalog"
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const finalIpos = store.bundle!.ipos;
    const savedFoodlink = finalIpos.find((i) => i.id === "foodlink-f-and-b-holdings-mainboard");
    const savedShree = finalIpos.find(
      (i) => i.id === "shree-siddhivinayak-greentech-industries-sme"
    );
    const savedOld = finalIpos.find((i) => i.id === "old-listed-mainboard");

    expect(savedFoodlink).toBeDefined();
    expect(isIpoListed(savedFoodlink!, dec4Noon)).toBe(true);
    expect(savedFoodlink!.status).toBe("LISTED");
    expect(savedFoodlink!.totalSubX).toBeUndefined();

    expect(savedShree).toBeDefined();
    expect(isIpoListed(savedShree!, dec4Noon)).toBe(true);
    expect(savedShree!.status).toBe("LISTED");
    expect(savedShree!.totalSubX).toBeUndefined();

    expect(savedOld).toBeUndefined();

    const carriedLog = parseJsonLogs(logs).find((e) => e.event === "carriedByListingWindow");
    expect(carriedLog).toBeDefined();
    expect(carriedLog!.count).toBe(2);
    expect(carriedLog!.ids).toEqual(
      expect.arrayContaining([
        "foodlink-f-and-b-holdings-mainboard",
        "shree-siddhivinayak-greentech-industries-sme"
      ])
    );
  });
});
