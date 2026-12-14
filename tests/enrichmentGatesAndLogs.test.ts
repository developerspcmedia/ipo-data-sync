import { describe, expect, it, vi } from "vitest";
import { isListed } from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  enrichBundleWithProspectusSummaries,
  PROSPECTUS_SUMMARY_STALE_MS
} from "../src/prospectusSummary.js";
import {
  applyOfferDocumentsToBundle,
  canonicalOfferDocKey,
  classifySebiDocumentTitle,
  extractCompanyNameFromSebiTitle
} from "../src/sebiDocuments.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  SebiListType,
  SebiOfferDocumentRecord,
  SourceFetchResult
} from "../src/types.js";

// 2026-12-12 06:00 UTC = 11:30 IST (after 10:00 IST listing cutoff)
const NOW_MS = Date.UTC(2026, 11, 12, 6, 0, 0);

function makeItem(
  overrides: Partial<IpoBundleItem> & { id: string; companyName: string }
): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "11 Dec 2026",
    closeDate: "14 Dec 2026",
    allotmentDate: "15 Dec 2026",
    listingDate: "17 Dec 2026",
    priceLow: 100,
    priceHigh: 110,
    lastRealPriceLow: 100,
    lastRealPriceHigh: 110,
    lotSize: 100,
    issueSizeCr: 500,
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
    sources: ["investorgain"],
    lastSeenAtMs: NOW_MS - 3_600_000,
    ...overrides
  };
}

function makeDoc(
  listType: SebiListType,
  title: string,
  url: string
): SebiOfferDocumentRecord {
  const documentType = classifySebiDocumentTitle(listType, title);
  if (!documentType) {
    throw new Error(`Unexpected unclassifiable title: ${title}`);
  }
  const companyName = extractCompanyNameFromSebiTitle(title);
  return {
    listType,
    documentType,
    title,
    companyName,
    canonicalKey: canonicalOfferDocKey(companyName),
    url
  };
}

function createMemoryStore(initialBundle: IpoLiveBundleDoc | null): SyncStore & {
  savedBundle: IpoLiveBundleDoc | null;
  savedMeta: IpoLiveMetaDoc | null;
} {
  const store = {
    savedBundle: initialBundle,
    savedMeta: null as IpoLiveMetaDoc | null,
    async readBundle() {
      return store.savedBundle;
    },
    async readMeta() {
      return store.savedMeta;
    },
    async readOverrides() {
      return [];
    },
    async writeBundle(bundle: Omit<IpoLiveBundleDoc, "updatedAt">) {
      store.savedBundle = { ...bundle, updatedAt: new Date(NOW_MS) };
    },
    async writeMeta(meta: Omit<IpoLiveMetaDoc, "updatedAt">) {
      store.savedMeta = { ...meta, updatedAt: new Date(NOW_MS) };
    }
  };
  return store;
}

function parseJsonLogs(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // ignore non-JSON lines
    }
  }
  return out;
}

describe("Enrichment skip gates and structured logs (enrichment_scope & fetch_plan)", () => {
  it("a listed item makes no document scan and no Gemini call", async () => {
    const listedItem = makeItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals",
      boardType: "MAINBOARD",
      status: "LISTED",
      openDate: "05 Dec 2026",
      closeDate: "08 Dec 2026",
      allotmentDate: "09 Dec 2026",
      listingDate: "10 Dec 2026",
      priceLow: 400,
      priceHigh: 420,
      listingPrice: 465,
      rhpUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/encube_rhp.pdf",
      documentsSource: "SEBI"
    });
    expect(isListed(listedItem, NOW_MS)).toBe(true);

    // Direct unit check on document scan & Gemini summary functions
    const directDocsResult = applyOfferDocumentsToBundle(
      [listedItem],
      [
        makeDoc(
          "final",
          "Encube Ethicals Limited - Prospectus",
          "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-prospectus_1.html"
        )
      ],
      NOW_MS
    );
    expect(directDocsResult.matchedIds).toEqual([]);
    expect(directDocsResult.listedSkipped).toBe(1);

    const directGeminiSpy = vi.fn();
    const directPdfSpy = vi.fn();
    const directSummaryResult = await enrichBundleWithProspectusSummaries([listedItem], {
      nowMs: NOW_MS,
      downloadPdf: directPdfSpy,
      summarizeSections: directGeminiSpy
    });
    expect(directPdfSpy).not.toHaveBeenCalled();
    expect(directGeminiSpy).not.toHaveBeenCalled();
    expect(directSummaryResult.summary.geminiCallsUsed).toBe(0);
    expect(directSummaryResult.summary.listedSkipped).toBe(1);

    // Full pipeline check: neither fetchOfferDocuments nor Gemini is invoked
    const store = createMemoryStore({
      version: 1,
      updatedAt: new Date(NOW_MS - 3_600_000),
      lastSuccessAt: new Date(NOW_MS - 3_600_000).toISOString(),
      sourcesOk: ["ipowatch_listed"],
      sourcesFailed: [],
      ipos: [listedItem]
    });

    const fetchOfferDocumentsSpy = vi.fn(async () => ({
      documents: [],
      foundCounts: { drhp: 0, rhp: 0, prospectus: 0 },
      listsOk: ["draft", "rhp", "final"] as SebiListType[],
      listsFailed: []
    }));
    const summarizeSpy = vi.fn();
    const logs: string[] = [];

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      documentOverrides: {},
      registrarOverrides: {},
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "ipowatch_listed",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Encube Ethicals",
              boardType: "MAINBOARD",
              source: "ipowatch_listed",
              listingDate: "10 Dec 2026",
              priceHigh: 420,
              listingPrice: 465,
              statusHint: "LISTED"
            }
          ],
          subscriptionRecords: []
        }
      ],
      fetchOfferDocuments: fetchOfferDocumentsSpy,
      enrichProspectusSummaries: (items, logFn, runNowMs, queuePosition) =>
        enrichBundleWithProspectusSummaries(items, {
          nowMs: runNowMs ?? NOW_MS,
          log: logFn,
          queuePosition,
          summarizeSections: summarizeSpy
        }),
      log: (line) => logs.push(line)
    });

    expect(fetchOfferDocumentsSpy).not.toHaveBeenCalled();
    expect(summarizeSpy).not.toHaveBeenCalled();

    const events = parseJsonLogs(logs);
    const scopeEvents = events.filter((e) => e.event === "enrichment_scope");
    expect(scopeEvents).toEqual([
      {
        event: "enrichment_scope",
        activeCount: 0,
        listedCount: 1,
        documentScanSent: 0,
        geminiSent: 0,
        listedSkipped: 1
      }
    ]);
  });

  it("an item with stored document URL and overview makes no scan and no Gemini call", async () => {
    const storedRhpUrl =
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/alpha-complete_rhp.pdf";
    const completeActiveItem = makeItem({
      id: "alpha-complete-mainboard",
      companyName: "Alpha Complete Limited",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "11 Dec 2026",
      closeDate: "14 Dec 2026",
      allotmentDate: "15 Dec 2026",
      listingDate: "17 Dec 2026",
      priceLow: 200,
      priceHigh: 210,
      lotSize: 70,
      issueSizeCr: 450,
      rhpUrl: storedRhpUrl,
      documentsSource: "SEBI",
      documentsUpdatedAtMs: NOW_MS - 10 * 24 * 60 * 60 * 1000,
      businessOverview: {
        text: "Alpha Complete manufactures precision industrial valves for water and energy utilities.",
        pageRef: 18,
        source: "RHP",
        documentUrl: storedRhpUrl,
        // Even older than 7 days: skipped because both businessOverview and objectsOfIssue are non-empty and URL unchanged
        summarizedAtMs: NOW_MS - (PROSPECTUS_SUMMARY_STALE_MS + 86_400_000)
      },
      objectsOfIssue: [
        { text: "Repayment of borrowings", amountCr: 150, pageRef: 28 },
        { text: "Capital expenditure for plant expansion", amountCr: 180, pageRef: 29 }
      ]
    });

    // Also verify applyOfferDocumentsToBundle never overwrites already non-empty document types
    const nonEmptyOverwriteCheck = applyOfferDocumentsToBundle(
      [completeActiveItem],
      [
        makeDoc(
          "rhp",
          "Alpha Complete Limited - RHP",
          "https://www.sebi.gov.in/filings/public-issues/dec-2026/alpha-different-rhp_999.html"
        )
      ],
      NOW_MS
    );
    expect(nonEmptyOverwriteCheck.items[0].rhpUrl).toBe(storedRhpUrl);
    expect(nonEmptyOverwriteCheck.matchedIds).toEqual([]);

    const store = createMemoryStore({
      version: 1,
      updatedAt: new Date(NOW_MS - 3_600_000),
      lastSuccessAt: new Date(NOW_MS - 3_600_000).toISOString(),
      sourcesOk: ["investorgain"],
      sourcesFailed: [],
      ipos: [completeActiveItem]
    });

    const fetchOfferDocumentsSpy = vi.fn(async () => ({
      documents: [],
      foundCounts: { drhp: 0, rhp: 0, prospectus: 0 },
      listsOk: ["draft", "rhp", "final"] as SebiListType[],
      listsFailed: []
    }));
    const downloadPdfSpy = vi.fn();
    const summarizeSpy = vi.fn();
    const logs: string[] = [];

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      documentOverrides: {},
      registrarOverrides: {},
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "investorgain",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Alpha Complete Limited",
              boardType: "MAINBOARD",
              source: "investorgain",
              openDate: "11 Dec 2026",
              closeDate: "14 Dec 2026",
              allotmentDate: "15 Dec 2026",
              listingDate: "17 Dec 2026",
              priceLow: 200,
              priceHigh: 210,
              lotSize: 70,
              issueSizeCr: 450
            }
          ],
          subscriptionRecords: []
        }
      ],
      fetchOfferDocuments: fetchOfferDocumentsSpy,
      enrichProspectusSummaries: (items, logFn, runNowMs, queuePosition) =>
        enrichBundleWithProspectusSummaries(items, {
          nowMs: runNowMs ?? NOW_MS,
          log: logFn,
          queuePosition,
          downloadPdf: downloadPdfSpy,
          summarizeSections: summarizeSpy
        }),
      log: (line) => logs.push(line)
    });

    expect(fetchOfferDocumentsSpy).not.toHaveBeenCalled();
    expect(downloadPdfSpy).not.toHaveBeenCalled();
    expect(summarizeSpy).not.toHaveBeenCalled();

    const events = parseJsonLogs(logs);
    expect(events.filter((e) => e.event === "fetch_plan")).toEqual([
      {
        event: "fetch_plan",
        needDocuments: 0,
        needOverview: 0,
        needBandOrLot: 0,
        skippedAlreadyComplete: 1,
        frozen: 0
      }
    ]);
    expect(events.filter((e) => e.event === "enrichment_scope")).toEqual([
      {
        event: "enrichment_scope",
        activeCount: 1,
        listedCount: 0,
        documentScanSent: 0,
        geminiSent: 0,
        listedSkipped: 0
      }
    ]);
  });

  it("logs enrichment_scope and fetch_plan once per run with exact counts across active, complete, missing, frozen, and listed items", async () => {
    const completeRhpUrl =
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/beta-complete_rhp.pdf";
    const needsOverviewRhpUrl =
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/gamma-overview_rhp.pdf";

    // 1. Active MAINBOARD needing documents + missing price band & lot size
    const needsDocsAndBand = makeItem({
      id: "delta-upcoming-mainboard",
      companyName: "Delta Upcoming",
      boardType: "MAINBOARD",
      status: "UPCOMING",
      openDate: "16 Dec 2026",
      closeDate: "18 Dec 2026",
      allotmentDate: "21 Dec 2026",
      listingDate: "23 Dec 2026",
      priceLow: 0,
      priceHigh: 0,
      lastRealPriceLow: 0,
      lastRealPriceHigh: 0,
      lotSize: 0,
      issueSizeCr: 300
    });

    // 2. Active MAINBOARD with stored RHP URL, missing overview -> needs Gemini overview only
    const needsOverviewOnly = makeItem({
      id: "gamma-overview-mainboard",
      companyName: "Gamma Overview",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "11 Dec 2026",
      closeDate: "14 Dec 2026",
      allotmentDate: "15 Dec 2026",
      listingDate: "17 Dec 2026",
      priceLow: 150,
      priceHigh: 160,
      lotSize: 90,
      issueSizeCr: 600,
      rhpUrl: needsOverviewRhpUrl,
      documentsSource: "SEBI",
      documentsUpdatedAtMs: NOW_MS - 86_400_000
    });

    // 3. Active MAINBOARD already complete (stored RHP + businessOverview + objectsOfIssue) -> skippedAlreadyComplete
    const alreadyComplete = makeItem({
      id: "beta-complete-mainboard",
      companyName: "Beta Complete",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "11 Dec 2026",
      closeDate: "14 Dec 2026",
      allotmentDate: "15 Dec 2026",
      listingDate: "17 Dec 2026",
      priceLow: 220,
      priceHigh: 230,
      lotSize: 60,
      issueSizeCr: 750,
      rhpUrl: completeRhpUrl,
      documentsSource: "SEBI",
      documentsUpdatedAtMs: NOW_MS - 86_400_000,
      businessOverview: {
        text: "Beta Complete produces automotive sensors for electric vehicles.",
        pageRef: 14,
        source: "RHP",
        documentUrl: completeRhpUrl,
        summarizedAtMs: NOW_MS - 86_400_000
      },
      objectsOfIssue: [{ text: "R&D and manufacturing line expansion", amountCr: 200, pageRef: 22 }]
    });

    // 4. Active CLOSED SME with frozen subscription (closed yesterday, subUpdatedAtMs today after 09:30 IST) -> frozen
    const frozenClosedSme = makeItem({
      id: "epsilon-frozen-sme",
      companyName: "Epsilon Frozen",
      boardType: "SME",
      status: "CLOSED",
      openDate: "09 Dec 2026",
      closeDate: "11 Dec 2026",
      allotmentDate: "14 Dec 2026",
      listingDate: "16 Dec 2026",
      priceLow: 80,
      priceHigh: 85,
      lotSize: 1600,
      issueSizeCr: 45,
      totalSubX: 42.5,
      qibSubX: 18.2,
      niiSubX: 55.0,
      retailSubX: 48.1,
      subUpdatedAtMs: Date.UTC(2026, 11, 12, 4, 30, 0), // 10:00 IST on day after close
      subscriptionSource: "investorgain"
    });

    // 5. Listed MAINBOARD item (listed 10 Dec) -> listedCount: 1, listedSkipped: 1
    const listedItem = makeItem({
      id: "zeta-listed-mainboard",
      companyName: "Zeta Listed",
      boardType: "MAINBOARD",
      status: "LISTED",
      openDate: "05 Dec 2026",
      closeDate: "08 Dec 2026",
      allotmentDate: "09 Dec 2026",
      listingDate: "10 Dec 2026",
      priceLow: 300,
      priceHigh: 320,
      listingPrice: 360
    });

    const store = createMemoryStore({
      version: 1,
      updatedAt: new Date(NOW_MS - 3_600_000),
      lastSuccessAt: new Date(NOW_MS - 3_600_000).toISOString(),
      sourcesOk: ["investorgain", "ipowatch_listed"],
      sourcesFailed: [],
      ipos: [needsDocsAndBand, needsOverviewOnly, alreadyComplete, frozenClosedSme, listedItem]
    });

    const receivedListTypes: Array<readonly SebiListType[] | undefined> = [];
    const fetchOfferDocumentsSpy = vi.fn(async (listTypes?: readonly SebiListType[]) => {
      receivedListTypes.push(listTypes);
      return {
        documents: [],
        foundCounts: { drhp: 0, rhp: 0, prospectus: 0 },
        listsOk: ["draft", "rhp", "final"] as SebiListType[],
        listsFailed: []
      };
    });

    const geminiCalledFor: string[] = [];
    const logs: string[] = [];

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      documentOverrides: {},
      registrarOverrides: {},
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "investorgain",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Delta Upcoming",
              boardType: "MAINBOARD",
              source: "investorgain",
              openDate: "16 Dec 2026",
              closeDate: "18 Dec 2026",
              allotmentDate: "21 Dec 2026",
              listingDate: "23 Dec 2026",
              priceLow: 0,
              priceHigh: 0,
              lotSize: 0,
              issueSizeCr: 300
            },
            {
              companyName: "Gamma Overview",
              boardType: "MAINBOARD",
              source: "investorgain",
              openDate: "11 Dec 2026",
              closeDate: "14 Dec 2026",
              allotmentDate: "15 Dec 2026",
              listingDate: "17 Dec 2026",
              priceLow: 150,
              priceHigh: 160,
              lotSize: 90,
              issueSizeCr: 600
            },
            {
              companyName: "Beta Complete",
              boardType: "MAINBOARD",
              source: "investorgain",
              openDate: "11 Dec 2026",
              closeDate: "14 Dec 2026",
              allotmentDate: "15 Dec 2026",
              listingDate: "17 Dec 2026",
              priceLow: 220,
              priceHigh: 230,
              lotSize: 60,
              issueSizeCr: 750
            },
            {
              companyName: "Epsilon Frozen",
              boardType: "SME",
              source: "investorgain",
              openDate: "09 Dec 2026",
              closeDate: "11 Dec 2026",
              allotmentDate: "14 Dec 2026",
              listingDate: "16 Dec 2026",
              priceLow: 80,
              priceHigh: 85,
              lotSize: 1600,
              issueSizeCr: 45
            }
          ],
          subscriptionRecords: []
        },
        {
          sourceName: "ipowatch_listed",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Zeta Listed",
              boardType: "MAINBOARD",
              source: "ipowatch_listed",
              listingDate: "10 Dec 2026",
              priceHigh: 320,
              listingPrice: 360,
              statusHint: "LISTED"
            }
          ],
          subscriptionRecords: []
        }
      ],
      fetchOfferDocuments: fetchOfferDocumentsSpy,
      enrichProspectusSummaries: (items, logFn, runNowMs, queuePosition) =>
        enrichBundleWithProspectusSummaries(items, {
          nowMs: runNowMs ?? NOW_MS,
          log: logFn,
          queuePosition,
          downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }),
          extractPdfPages: async () => [
            { pageNumber: 12, text: "OUR BUSINESS\nGamma Overview operates specialty chemical plants." },
            { pageNumber: 24, text: "OBJECTS OF THE ISSUE\n1. Working capital: Rs. 120 Crore" }
          ],
          summarizeSections: async (input) => {
            geminiCalledFor.push(input.companyName);
            return {
              businessOverview: "Gamma Overview manufactures specialty chemicals for domestic pharma buyers.",
              pageRef: 12,
              objects: [{ text: "Working capital requirements", amountCr: 120 }]
            };
          }
        }),
      log: (line) => logs.push(line)
    });

    // Document scan called once only for Delta Upcoming (all 3 list types needed)
    expect(fetchOfferDocumentsSpy).toHaveBeenCalledTimes(1);
    expect(receivedListTypes[0]).toEqual(["draft", "rhp", "final"]);

    // Gemini called ONLY for Gamma Overview (not Beta Complete, not Zeta Listed)
    expect(geminiCalledFor).toEqual(["Gamma Overview"]);

    const events = parseJsonLogs(logs);

    const fetchPlanEvents = events.filter((e) => e.event === "fetch_plan");
    expect(fetchPlanEvents).toHaveLength(1);
    expect(fetchPlanEvents[0]).toEqual({
      event: "fetch_plan",
      needDocuments: 1,
      needOverview: 1,
      needBandOrLot: 1,
      skippedAlreadyComplete: 1,
      frozen: 1
    });

    const scopeEvents = events.filter((e) => e.event === "enrichment_scope");
    expect(scopeEvents).toHaveLength(1);
    expect(scopeEvents[0]).toEqual({
      event: "enrichment_scope",
      activeCount: 4,
      listedCount: 1,
      documentScanSent: 1,
      geminiSent: 1,
      listedSkipped: 1
    });
  });
});
