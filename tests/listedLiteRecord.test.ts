import { describe, expect, it } from "vitest";
import { isListingDateArrived, istDateToUtcMs } from "../src/dates.js";
import { applyDocumentOverridesToBundle, parseDocumentOverrides } from "../src/documentOverrides.js";
import {
  LISTED_LITE_ALLOWED_KEYS,
  isListedLiteItemShape,
  mergeIpoCatalogWithStats
} from "../src/merge.js";
import { enrichBundleWithProspectusSummaries } from "../src/prospectusSummary.js";
import { applyOfferDocumentsToBundle } from "../src/sebiDocuments.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type { SyncStore } from "../src/firestore.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  IpoOverrideRecord,
  RawIpoRecord
} from "../src/types.js";

function istDateTimeUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): number {
  const start = istDateToUtcMs(year, month, day)!;
  return start + (hour * 60 + minute) * 60_000;
}

const DEC_14_2026_NOON_IST = istDateTimeUtcMs(2026, 12, 14, 12, 0);

const DROPPED_LISTED_KEYS = [
  "priceLow",
  "issueSizeCr",
  "lotSize",
  "openDate",
  "closeDate",
  "allotmentDate",
  "totalSubX",
  "qibSubX",
  "sNiiSubX",
  "bNiiSubX",
  "niiSubX",
  "retailSubX",
  "employeeSubX",
  "subUpdatedAtMs",
  "subTotalSource",
  "subscriptionSource",
  "subscriptionScope",
  "nseSubscription",
  "dailySubscriptions",
  "subPostCloseEveningRefreshed",
  "subNextMorningRefreshed",
  "subFrozen",
  "subscriptionPagePath",
  "businessOverview",
  "objectsOfIssue",
  "drhpUrl",
  "rhpUrl",
  "prospectusUrl",
  "documentsSource",
  "documentsUpdatedAtMs",
  "registrarName",
  "registrarUrl",
  "priceBandIncomplete",
  "lastRealPriceLow",
  "lastRealPriceHigh",
  "normalizedKey",
  "smeExchange",
  "nseSymbol",
  "investorgainId",
  "lastSeenAtMs"
] as const;

class InMemoryStore implements SyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;
  overrides: IpoOverrideRecord[] = [];
  bundleWrites = 0;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle ? structuredClone(this.bundle) : null;
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta ? structuredClone(this.meta) : null;
  }

  async readOverrides(): Promise<IpoOverrideRecord[]> {
    return structuredClone(this.overrides);
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
    this.bundleWrites += 1;
    this.bundle = {
      ...structuredClone(doc),
      updatedAt: new Date(DEC_14_2026_NOON_IST).toISOString()
    };
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.meta = {
      ...structuredClone(doc),
      updatedAt: new Date(DEC_14_2026_NOON_IST).toISOString()
    };
  }
}

function makeFullItem(overrides: Partial<IpoBundleItem>): IpoBundleItem {
  return {
    id: "sample-company-mainboard",
    companyName: "Sample Company Limited",
    normalizedKey: "sample company",
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "13 Dec 2026",
    closeDate: "15 Dec 2026",
    allotmentDate: "16 Dec 2026",
    listingDate: "18 Dec 2026",
    priceLow: 625,
    priceHigh: 657,
    lastRealPriceLow: 625,
    lastRealPriceHigh: 657,
    lotSize: 22,
    issueSizeCr: 1120,
    qibSubX: 12.4,
    bNiiSubX: 8.1,
    sNiiSubX: 4.2,
    niiSubX: 6.8,
    retailSubX: 5.5,
    employeeSubX: 1.2,
    totalSubX: 8.9,
    subUpdatedAtMs: DEC_14_2026_NOON_IST - 60_000,
    subTotalSource: "investorgain_subscription",
    subscriptionSource: "investorgain",
    subscriptionScope: "COMPLETE",
    subscriptionPagePath: "/ipo/sample-company-ipo/9001/",
    nseSymbol: "SAMPLE",
    investorgainId: "9001",
    registrarName: "KFin Technologies",
    registrarUrl: "https://ipostatus.kfintech.com/",
    drhpUrl: "https://www.sebi.gov.in/filings/public-issues/nov-2026/sample-drhp.pdf",
    rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/sample-rhp.pdf",
    prospectusUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/sample-prospectus.pdf",
    documentsSource: "SEBI",
    documentsUpdatedAtMs: DEC_14_2026_NOON_IST - 3_600_000,
    businessOverview: {
      text: "Sample Company manufactures precision industrial components for healthcare and energy clients.",
      pageRef: 112,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/sample-rhp.pdf",
      summarizedAtMs: DEC_14_2026_NOON_IST - 3_600_000
    },
    objectsOfIssue: [{ text: "Capital expenditure for plant expansion", amountCr: 250, pageRef: 88 }],
    sources: ["investorgain_catalog", "nse_current"],
    lastSeenAtMs: DEC_14_2026_NOON_IST - 60_000,
    ...overrides
  };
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

describe("Listed IPO minimal lite records", () => {
  it("a listed item (listingDate yesterday) has ONLY the lite fields after the run and logs listedLiteApplied", async () => {
    const yesterdayListed = makeFullItem({
      id: "yesterday-listed-mainboard",
      companyName: "Yesterday Listed Limited",
      normalizedKey: "yesterday listed",
      status: "CLOSED",
      openDate: "08 Dec 2026",
      closeDate: "10 Dec 2026",
      allotmentDate: "11 Dec 2026",
      listingDate: "13 Dec 2026",
      priceLow: 200,
      priceHigh: 215,
      lastRealPriceLow: 200,
      lastRealPriceHigh: 215,
      listingPrice: undefined
    });

    expect(isListingDateArrived(yesterdayListed, DEC_14_2026_NOON_IST)).toBe(true);

    const store = new InMemoryStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 3_600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [yesterdayListed]
    };
    store.overrides = [
      {
        id: "yesterday-listed-mainboard",
        companyName: "Yesterday Listed Limited",
        published: true,
        pricing: { priceLow: 199, priceHigh: 220 },
        registrarName: "Link Intime",
        registrarUrl: "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"
      }
    ];

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "ipowatch_listed",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Yesterday Listed Limited",
              boardType: "MAINBOARD",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_listed",
              listingDate: "13 Dec 2026",
              priceHigh: 215,
              listingPrice: 258
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(store.bundle?.ipos).toHaveLength(1);
    const saved = store.bundle!.ipos[0];
    expect(isListedLiteItemShape(saved)).toBe(true);
    expect(saved).toEqual({
      id: "yesterday-listed-mainboard",
      companyName: "Yesterday Listed Limited",
      boardType: "MAINBOARD",
      status: "LISTED",
      listingDate: "13 Dec 2026",
      priceHigh: 215, // admin override 220 MUST NOT apply to listed item
      listingPrice: 258,
      sources: ["investorgain_catalog", "ipowatch_listed", "nse_current"]
    });

    const allowedSet = new Set<string>(LISTED_LITE_ALLOWED_KEYS);
    for (const key of Object.keys(saved)) {
      expect(allowedSet.has(key)).toBe(true);
    }
    for (const droppedKey of DROPPED_LISTED_KEYS) {
      expect(saved).not.toHaveProperty(droppedKey);
    }

    const liteLog = parseJsonLogs(logs).find((e) => e.event === "listedLiteApplied");
    expect(liteLog).toEqual({ event: "listedLiteApplied", count: 1 });
  });

  it("Encube (listed 10 Dec) gets the lite record: no band, no subscription, no overview, kept 14 days then dropped", async () => {
    const encubeStored = makeFullItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals Limited",
      normalizedKey: "encube ethicals",
      status: "CLOSED",
      openDate: "03 Dec 2026",
      closeDate: "05 Dec 2026",
      allotmentDate: "08 Dec 2026",
      listingDate: "10 Dec 2026",
      priceLow: 625,
      priceHigh: 657,
      lastRealPriceLow: 625,
      lastRealPriceHigh: 657,
      totalSubX: 18.6,
      qibSubX: 24.5,
      retailSubX: 11.2
    });

    const store = new InMemoryStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 3_600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [encubeStored]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "ipowatch_listed",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Encube Ethicals",
              boardType: "MAINBOARD",
              boardTypeConfidence: "weak_hint",
              source: "ipowatch_listed",
              listingDate: "10 Dec 2026",
              priceHigh: 657,
              listingPrice: 945
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const encube = store.bundle!.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(encube).toBeDefined();
    expect(encube.status).toBe("LISTED");
    expect(encube.companyName).toBe("Encube Ethicals Limited");
    expect(encube.listingDate).toBe("10 Dec 2026");
    expect(encube.priceHigh).toBe(657);
    expect(encube.listingPrice).toBe(945);
    expect(encube.priceLow).toBeUndefined();
    expect(encube.totalSubX).toBeUndefined();
    expect(encube.qibSubX).toBeUndefined();
    expect(encube.businessOverview).toBeUndefined();
    expect(encube.objectsOfIssue).toBeUndefined();
    expect(encube.drhpUrl).toBeUndefined();
    expect(encube.rhpUrl).toBeUndefined();
    expect(encube.prospectusUrl).toBeUndefined();
    expect(encube.registrarName).toBeUndefined();

    // Still kept on day 14 (24 Dec 2026) in lite form
    const day14Ms = istDateTimeUtcMs(2026, 12, 24, 12, 0);
    const onDay14 = mergeIpoCatalogWithStats([encube], [], [], day14Ms);
    expect(onDay14.ipos).toHaveLength(1);
    expect(isListedLiteItemShape(onDay14.ipos[0])).toBe(true);

    // Dropped on day 15 (25 Dec 2026) both without and with an incoming record
    const day15Ms = istDateTimeUtcMs(2026, 12, 25, 12, 0);
    const onDay15Carry = mergeIpoCatalogWithStats([encube], [], [], day15Ms);
    expect(onDay15Carry.ipos).toHaveLength(0);

    const onDay15Incoming = mergeIpoCatalogWithStats(
      [encube],
      [
        {
          companyName: "Encube Ethicals",
          boardType: "MAINBOARD",
          boardTypeConfidence: "weak_hint",
          source: "ipowatch_listed",
          listingDate: "10 Dec 2026",
          priceHigh: 657,
          listingPrice: 945
        }
      ],
      [],
      day15Ms
    );
    expect(onDay15Incoming.ipos).toHaveLength(0);
    expect(onDay15Incoming.stats.droppedByReason.tooOld).toBe(1);
  });

  it("a Current (LIVE) item with the same data keeps the full record", async () => {
    const currentItem = makeFullItem({
      id: "current-alpha-mainboard",
      companyName: "Current Alpha Limited",
      normalizedKey: "current alpha",
      status: "LIVE",
      openDate: "13 Dec 2026",
      closeDate: "15 Dec 2026",
      allotmentDate: "16 Dec 2026",
      listingDate: "18 Dec 2026",
      priceLow: 625,
      priceHigh: 657,
      lastRealPriceLow: 625,
      lastRealPriceHigh: 657
    });

    const store = new InMemoryStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 3_600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [currentItem]
    };

    const logs: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "investorgain_catalog",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Current Alpha Limited",
              boardType: "MAINBOARD",
              source: "investorgain_catalog",
              openDate: "13 Dec 2026",
              closeDate: "15 Dec 2026",
              allotmentDate: "16 Dec 2026",
              listingDate: "18 Dec 2026",
              priceLow: 625,
              priceHigh: 657,
              lotSize: 22,
              issueSizeCr: 1120
            }
          ],
          subscriptionRecords: [
            {
              companyName: "Current Alpha Limited",
              boardType: "MAINBOARD",
              source: "investorgain_subscription",
              qibSubX: 15.2,
              niiSubX: 9.4,
              retailSubX: 7.1,
              totalSubX: 11.3,
              subUpdatedAtMs: DEC_14_2026_NOON_IST
            }
          ]
        }
      ]
    });

    const saved = store.bundle!.ipos.find((i) => i.id === "current-alpha-mainboard")!;
    expect(saved).toBeDefined();
    expect(saved.status).toBe("LIVE");
    expect(saved.priceLow).toBe(625);
    expect(saved.priceHigh).toBe(657);
    expect(saved.lotSize).toBe(22);
    expect(saved.issueSizeCr).toBe(1120);
    expect(saved.openDate).toBe("13 Dec 2026");
    expect(saved.closeDate).toBe("15 Dec 2026");
    expect(saved.allotmentDate).toBe("16 Dec 2026");
    expect(saved.listingDate).toBe("18 Dec 2026");
    expect(saved.totalSubX).toBe(11.3);
    expect(saved.qibSubX).toBe(15.2);
    expect(saved.retailSubX).toBe(7.1);
    expect(saved.registrarName).toBe("KFin Technologies");
    expect(saved.registrarUrl).toBe("https://ipostatus.kfintech.com/");
    expect(saved.rhpUrl).toBe("https://www.sebi.gov.in/filings/public-issues/dec-2026/sample-rhp.pdf");
    expect(saved.businessOverview?.text).toContain("precision industrial components");
    expect(saved.objectsOfIssue).toHaveLength(1);
    expect(saved.lastRealPriceLow).toBe(625);
    expect(saved.lastRealPriceHigh).toBe(657);

    const liteLog = parseJsonLogs(logs).find((e) => e.event === "listedLiteApplied");
    expect(liteLog).toEqual({ event: "listedLiteApplied", count: 0 });
  });

  it("the subscription, document, and prospectus summary steps skip listed items", async () => {
    const listedItem = makeFullItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals Limited",
      normalizedKey: "encube ethicals",
      status: "CLOSED",
      openDate: "03 Dec 2026",
      closeDate: "05 Dec 2026",
      allotmentDate: "08 Dec 2026",
      listingDate: "10 Dec 2026",
      nseSymbol: "ENCUBE",
      investorgainId: "9945",
      subscriptionPagePath: "/ipo/encube-ethicals-ipo/9945/",
      drhpUrl: "",
      rhpUrl: "",
      prospectusUrl: "",
      businessOverview: undefined,
      objectsOfIssue: undefined
    });

    const currentItem = makeFullItem({
      id: "current-beta-mainboard",
      companyName: "Current Beta Limited",
      normalizedKey: "current beta",
      status: "LIVE",
      openDate: "13 Dec 2026",
      closeDate: "15 Dec 2026",
      allotmentDate: "16 Dec 2026",
      listingDate: "18 Dec 2026",
      nseSymbol: "CURBETA",
      investorgainId: "9946",
      subscriptionPagePath: "/ipo/current-beta-ipo/9946/",
      drhpUrl: "",
      rhpUrl: "",
      prospectusUrl: "",
      businessOverview: undefined,
      objectsOfIssue: undefined
    });

    // 1. Document scan skips listed item while populating Current item
    const docsRes = applyOfferDocumentsToBundle(
      [listedItem, currentItem],
      [
        {
          listType: "rhp",
          documentType: "rhpUrl",
          title: "Encube Ethicals Limited - RHP",
          companyName: "Encube Ethicals Limited",
          canonicalKey: "encubeethicals",
          url: "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-rhp_9001.html"
        },
        {
          listType: "rhp",
          documentType: "rhpUrl",
          title: "Current Beta Limited - RHP",
          companyName: "Current Beta Limited",
          canonicalKey: "currentbeta",
          url: "https://www.sebi.gov.in/filings/public-issues/dec-2026/current-beta-rhp_9002.html"
        }
      ],
      DEC_14_2026_NOON_IST
    );
    expect(docsRes.matchedIds).toEqual(["current-beta-mainboard"]);
    const docOutListed = docsRes.items.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(docOutListed.rhpUrl).toBe("");
    const docOutCurrent = docsRes.items.find((i) => i.id === "current-beta-mainboard")!;
    expect(docOutCurrent.rhpUrl).toBe(
      "https://www.sebi.gov.in/filings/public-issues/dec-2026/current-beta-rhp_9002.html"
    );

    // 2. Document overrides skip listed item while applying to Current item
    const parsedDocOverrides = parseDocumentOverrides({
      "Encube Ethicals Limited": {
        rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-override-rhp_9003.html"
      },
      "Current Beta Limited": {
        prospectusUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/current-beta-pros_9004.html"
      }
    });
    const docOvRes = applyDocumentOverridesToBundle(
      docsRes.items,
      parsedDocOverrides,
      DEC_14_2026_NOON_IST
    );
    expect(docOvRes.appliedIds).toEqual(["current-beta-mainboard"]);

    // 3. Prospectus summary skips listed item even if it carried a document URL
    let pdfDownloads = 0;
    const summaryRes = await enrichBundleWithProspectusSummaries(
      [
        {
          ...listedItem,
          rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-rhp.pdf"
        },
        {
          ...docOutCurrent,
          rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/current-beta-rhp.pdf"
        }
      ],
      {
        nowMs: DEC_14_2026_NOON_IST,
        downloadPdf: async () => {
          pdfDownloads += 1;
          return { ok: true, bytes: new Uint8Array([1, 2, 3]) };
        },
        extractPdfPages: async () => [
          {
            pageNumber: 120,
            text: "OUR BUSINESS\nCurrent Beta manufactures precision electrical switchgear across India."
          },
          {
            pageNumber: 90,
            text: "OBJECTS OF THE ISSUE\nFunding working capital requirements (Rs. 120 crore)."
          }
        ],
        summarizeSections: async () => ({
          businessOverview: "Current Beta manufactures precision electrical switchgear across India.",
          pageRef: 120,
          objects: [{ text: "Funding working capital requirements", amountCr: 120 }]
        }),
        log: () => {}
      }
    );
    expect(pdfDownloads).toBe(1);
    expect(summaryRes.summary.idsProcessed).toEqual(["current-beta-mainboard"]);

    // 4. Sync runner subscription target lists + subscription merge skip listed item
    const store = new InMemoryStore();
    store.bundle = {
      version: 1,
      updatedAt: "PREV_TS",
      lastSuccessAt: new Date(DEC_14_2026_NOON_IST - 3_600_000).toISOString(),
      sourcesOk: ["investorgain_catalog"],
      sourcesFailed: [],
      ipos: [listedItem, currentItem]
    };

    let capturedNseSymbols: string[] = [];
    let capturedDailyTargets: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: DEC_14_2026_NOON_IST,
      log: () => {},
      fetchSources: async (_phases, context) => {
        capturedNseSymbols = (context?.liveNseSymbols ?? []).map((s) => s.symbol);
        capturedDailyTargets = (context?.dailySubTargets ?? []).map((t) => t.companyName);
        return [
          {
            sourceName: "investorgain_catalog",
            kind: "catalog",
            ok: true,
            ipoRecords: [
              {
                companyName: "Current Beta Limited",
                boardType: "MAINBOARD",
                source: "investorgain_catalog",
                openDate: "13 Dec 2026",
                closeDate: "15 Dec 2026",
                allotmentDate: "16 Dec 2026",
                listingDate: "18 Dec 2026",
                priceLow: 625,
                priceHigh: 657,
                lotSize: 22,
                issueSizeCr: 1120
              }
            ],
            subscriptionRecords: [
              {
                companyName: "Encube Ethicals Limited",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                totalSubX: 42.0,
                qibSubX: 50.0,
                retailSubX: 30.0,
                subUpdatedAtMs: DEC_14_2026_NOON_IST
              },
              {
                companyName: "Current Beta Limited",
                boardType: "MAINBOARD",
                source: "investorgain_subscription",
                totalSubX: 12.5,
                qibSubX: 14.0,
                retailSubX: 10.0,
                subUpdatedAtMs: DEC_14_2026_NOON_IST
              }
            ]
          },
          {
            sourceName: "ipowatch_listed",
            kind: "catalog",
            ok: true,
            ipoRecords: [
              {
                companyName: "Encube Ethicals Limited",
                boardType: "MAINBOARD",
                boardTypeConfidence: "weak_hint",
                source: "ipowatch_listed",
                listingDate: "10 Dec 2026",
                priceHigh: 657,
                listingPrice: 945
              }
            ],
            subscriptionRecords: []
          }
        ];
      }
    });

    expect(capturedNseSymbols).toEqual(["CURBETA"]);
    expect(capturedDailyTargets).toEqual(["Current Beta Limited"]);

    const finalListed = store.bundle!.ipos.find((i) => i.id === "encube-ethicals-mainboard")!;
    expect(isListedLiteItemShape(finalListed)).toBe(true);
    expect(finalListed.totalSubX).toBeUndefined();
    expect(finalListed.listingPrice).toBe(945);

    const finalCurrent = store.bundle!.ipos.find((i) => i.id === "current-beta-mainboard")!;
    expect(finalCurrent.status).toBe("LIVE");
    expect(finalCurrent.totalSubX).toBe(12.5);
  });
});
