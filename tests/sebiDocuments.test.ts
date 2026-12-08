import { describe, expect, it } from "vitest";
import type { SyncStore } from "../src/firestore.js";
import type { HttpFetchOptions, HttpResponseResult } from "../src/http.js";
import {
  applyOfferDocumentsToBundle,
  canonicalOfferDocKey,
  classifySebiDocumentTitle,
  extractCompanyNameFromSebiTitle,
  extractSebiDetailTitle,
  fetchSebiOfferDocuments,
  isValidSebiHttpsUrl,
  parseSebiListingPageLinks,
  SEBI_DRAFT_LIST_URL,
  SEBI_FINAL_LIST_URL,
  SEBI_MAX_RETRIES,
  SEBI_RHP_LIST_URL,
  SEBI_TIMEOUT_MS,
  type SebiTextFetcher
} from "../src/sebiDocuments.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  SebiOfferDocumentRecord,
  SourceFetchResult
} from "../src/types.js";

const NOW_MS = Date.parse("2026-12-07T06:00:00Z"); // 11:30 IST

function makeItem(overrides: Partial<IpoBundleItem> & { id: string; companyName: string }): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "06 Dec 2026",
    closeDate: "09 Dec 2026",
    allotmentDate: "10 Dec 2026",
    listingDate: "12 Dec 2026",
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
    lastSeenAtMs: NOW_MS,
    ...overrides
  };
}

function makeDoc(
  listType: "draft" | "rhp" | "final",
  title: string,
  url: string
): SebiOfferDocumentRecord {
  const documentType = classifySebiDocumentTitle(listType, title);
  if (!documentType) {
    throw new Error(`Expected title to classify cleanly: ${title}`);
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

function createMemoryStore(initialBundle: IpoLiveBundleDoc | null = null): SyncStore & {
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

describe("SEBI offer document classification & URL validation", () => {
  it("classifies valid DRHP, RHP, and Prospectus titles from their respective SEBI lists", () => {
    expect(
      classifySebiDocumentTitle("final", "Foodlink F&B Holdings India Limited - Prospectus")
    ).toBe("prospectusUrl");

    expect(
      classifySebiDocumentTitle("rhp", "Monomark Engineering (India) Limited - RHP")
    ).toBe("rhpUrl");

    expect(
      classifySebiDocumentTitle("rhp", "Monomark Engineering (India) Limited - Red Herring Prospectus")
    ).toBe("rhpUrl");

    expect(
      classifySebiDocumentTitle("draft", "Acme Solar Limited - DRHP")
    ).toBe("drhpUrl");

    expect(
      classifySebiDocumentTitle("draft", "Acme Solar Limited - Draft Red Herring Prospectus")
    ).toBe("drhpUrl");
  });

  it("rejects Corrigendum, Addendum, Notice, and Price Band titles", () => {
    expect(
      classifySebiDocumentTitle("rhp", "Swara Baby Products Limited - Corrigendum to RHP")
    ).toBeNull();

    expect(
      classifySebiDocumentTitle("draft", "Master Chains N Jewels Limited - Addendum to DRHP")
    ).toBeNull();

    expect(
      classifySebiDocumentTitle("rhp", "Acme Solar Limited - Notice to Investors - RHP")
    ).toBeNull();

    expect(
      classifySebiDocumentTitle("rhp", "Acme Solar Limited - Price Band Advertisement - RHP")
    ).toBeNull();

    expect(
      classifySebiDocumentTitle("final", "Acme Solar Limited - Corrigendum to Prospectus")
    ).toBeNull();
  });

  it("validates only https sebi.gov.in non-PDF URLs", () => {
    expect(
      isValidSebiHttpsUrl("https://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink_12345.html")
    ).toBe(true);
    expect(
      isValidSebiHttpsUrl("https://sebi.gov.in/filings/public-issues/dec-2026/monomark_12346.html")
    ).toBe(true);
    expect(
      isValidSebiHttpsUrl("http://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink_12345.html")
    ).toBe(false);
    expect(
      isValidSebiHttpsUrl("https://evilsebi.gov.in/filings/foodlink.html")
    ).toBe(false);
    expect(
      isValidSebiHttpsUrl("https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/foodlink.pdf")
    ).toBe(false);
    expect(isValidSebiHttpsUrl("https://example.com/rhp.html")).toBe(false);
  });

  it("canonicalizes F&B identically to fandb and strips trailing legal/India tokens", () => {
    expect(canonicalOfferDocKey("F&B")).toBe("fandb");
    expect(canonicalOfferDocKey("fandb")).toBe("fandb");
    expect(
      canonicalOfferDocKey(
        extractCompanyNameFromSebiTitle("Foodlink F&B Holdings India Limited - Prospectus")
      )
    ).toBe(canonicalOfferDocKey("Foodlink F&B Holdings"));
    expect(
      canonicalOfferDocKey(
        extractCompanyNameFromSebiTitle("Monomark Engineering (India) Limited - RHP")
      )
    ).toBe(canonicalOfferDocKey("Monomark Engineering"));
    expect(canonicalOfferDocKey("Shree Balajee Tapes and Packaging")).not.toBe(
      canonicalOfferDocKey("Shree Balajee")
    );
  });
});

describe("SEBI offer document matching & bundle application", () => {
  it("matches exact canonical names for Foodlink and Monomark and rejects partial match for Shree Balajee", () => {
    const items = [
      makeItem({
        id: "foodlink-f-b-holdings-mainboard",
        companyName: "Foodlink F&B Holdings",
        boardType: "MAINBOARD"
      }),
      makeItem({
        id: "monomark-engineering-mainboard",
        companyName: "Monomark Engineering",
        boardType: "MAINBOARD"
      }),
      makeItem({
        id: "shree-balajee-mainboard",
        companyName: "Shree Balajee",
        boardType: "MAINBOARD"
      })
    ];

    const docs: SebiOfferDocumentRecord[] = [
      makeDoc(
        "final",
        "Foodlink F&B Holdings India Limited - Prospectus",
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink-f-b-holdings-india-limited-prospectus_1001.html"
      ),
      makeDoc(
        "rhp",
        "Monomark Engineering (India) Limited - RHP",
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/monomark-engineering-india-limited-rhp_1002.html"
      ),
      makeDoc(
        "rhp",
        "Shree Balajee Tapes and Packaging - RHP",
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/shree-balajee-tapes-and-packaging_1003.html"
      )
    ];

    const logs: string[] = [];
    const result = applyOfferDocumentsToBundle(items, docs, NOW_MS, (line) => logs.push(line));

    const foodlink = result.items.find((i) => i.id === "foodlink-f-b-holdings-mainboard")!;
    expect(foodlink.prospectusUrl).toBe(
      "https://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink-f-b-holdings-india-limited-prospectus_1001.html"
    );
    expect(foodlink.drhpUrl).toBe("");
    expect(foodlink.rhpUrl).toBe("");
    expect(foodlink.documentsSource).toBe("SEBI");
    expect(foodlink.documentsUpdatedAtMs).toBe(NOW_MS);

    const monomark = result.items.find((i) => i.id === "monomark-engineering-mainboard")!;
    expect(monomark.rhpUrl).toBe(
      "https://www.sebi.gov.in/filings/public-issues/dec-2026/monomark-engineering-india-limited-rhp_1002.html"
    );
    expect(monomark.drhpUrl).toBe("");
    expect(monomark.prospectusUrl).toBe("");
    expect(monomark.documentsSource).toBe("SEBI");
    expect(monomark.documentsUpdatedAtMs).toBe(NOW_MS);

    const shreeBalajee = result.items.find((i) => i.id === "shree-balajee-mainboard")!;
    expect(shreeBalajee.rhpUrl).toBe("");
    expect(shreeBalajee.drhpUrl).toBe("");
    expect(shreeBalajee.prospectusUrl).toBe("");
    expect(shreeBalajee.documentsSource).toBe("");
    expect(shreeBalajee.documentsUpdatedAtMs).toBeNull();

    expect(result.matchedIds).toEqual([
      "foodlink-f-b-holdings-mainboard",
      "monomark-engineering-mainboard"
    ]);
    expect(result.notMatchedTitles).toEqual(["Shree Balajee Tapes and Packaging - RHP"]);

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(
      parsedLogs.some(
        (e) =>
          e.event === "documentNotMatched" &&
          e.title === "Shree Balajee Tapes and Packaging - RHP"
      )
    ).toBe(true);
  });

  it("skips ambiguous documents matching two items and logs documentAmbiguous", () => {
    const items = [
      makeItem({
        id: "acme-corp-a-mainboard",
        companyName: "Acme Corp Limited",
        boardType: "MAINBOARD"
      }),
      makeItem({
        id: "acme-corp-b-mainboard",
        companyName: "Acme Corp (India)",
        boardType: "MAINBOARD"
      })
    ];

    const docs = [
      makeDoc(
        "draft",
        "Acme Corp Limited - DRHP",
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/acme-corp-drhp_2001.html"
      )
    ];

    const logs: string[] = [];
    const result = applyOfferDocumentsToBundle(items, docs, NOW_MS, (line) => logs.push(line));

    expect(result.items[0].drhpUrl).toBe("");
    expect(result.items[1].drhpUrl).toBe("");
    expect(result.ambiguous).toHaveLength(1);
    expect(result.ambiguous[0].matchedIds).toEqual([
      "acme-corp-a-mainboard",
      "acme-corp-b-mainboard"
    ]);

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(
      parsedLogs.some(
        (e) => e.event === "documentAmbiguous" && e.title === "Acme Corp Limited - DRHP"
      )
    ).toBe(true);
  });

  it("does NOT use SEBI for SME IPOs and leaves documentsSource empty", () => {
    const items = [
      makeItem({
        id: "yogiraj-tech-sme",
        companyName: "Yogiraj Tech",
        boardType: "SME",
        drhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/stale_999.html",
        documentsSource: "SEBI"
      })
    ];

    const docs = [
      makeDoc(
        "rhp",
        "Yogiraj Tech Limited - RHP",
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/yogiraj-tech-rhp_3001.html"
      )
    ];

    const result = applyOfferDocumentsToBundle(items, docs, NOW_MS);
    const sme = result.items[0];
    expect(sme.drhpUrl).toBe("");
    expect(sme.rhpUrl).toBe("");
    expect(sme.prospectusUrl).toBe("");
    expect(sme.documentsSource).toBe("");
    expect(sme.documentsUpdatedAtMs).toBeNull();
    expect(result.matchedIds).toEqual([]);
  });

  it("preserves existing valid SEBI URLs when a run finds nothing and rejects non-https/non-sebi URLs", () => {
    const previousUpdatedAt = NOW_MS - 3_600_000;
    const existingDrhp =
      "https://www.sebi.gov.in/filings/public-issues/nov-2026/foodlink-drhp_111.html";
    const items = [
      makeItem({
        id: "foodlink-f-b-holdings-mainboard",
        companyName: "Foodlink F&B Holdings",
        boardType: "MAINBOARD",
        drhpUrl: existingDrhp,
        rhpUrl: "http://www.sebi.gov.in/insecure-link.html",
        prospectusUrl: "https://evil.example.com/fake.html",
        documentsSource: "SEBI",
        documentsUpdatedAtMs: previousUpdatedAt
      })
    ];

    const result = applyOfferDocumentsToBundle(items, [], NOW_MS);
    const updated = result.items[0];
    expect(updated.drhpUrl).toBe(existingDrhp);
    expect(updated.rhpUrl).toBe("");
    expect(updated.prospectusUrl).toBe("");
    expect(updated.documentsSource).toBe("SEBI");
    expect(updated.documentsUpdatedAtMs).toBe(previousUpdatedAt);
  });
});

describe("SEBI HTML list & detail page fetcher", () => {
  it("fetches only Draft/RHP/Final lists with 15s timeout & 1 retry, skips PDFs and Other Documents, and extracts detail titles", async () => {
    const requestedUrls: Array<{ url: string; options?: HttpFetchOptions }> = [];

    const draftListHtml = `
      <html><body>
        <table id="sample_1"><tbody>
          <tr><td>01 Dec 2026</td><td><a href="/filings/public-issues/dec-2026/master-chains-addendum_101.html">Master Chains</a></td></tr>
          <tr><td>01 Dec 2026</td><td><a href="/filings/public-issues/dec-2026/acme-solar-drhp_102.html">Acme Solar</a></td></tr>
          <tr><td>01 Dec 2026</td><td><a href="/sebi_data/attachdocs/dec-2026/direct-file.pdf">Direct PDF</a></td></tr>
          <tr><td>01 Dec 2026</td><td><a href="/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=13">Other Documents</a></td></tr>
        </tbody></table>
      </body></html>
    `;

    const rhpListHtml = `
      <html><body>
        <table id="sample_1"><tbody>
          <tr><td>02 Dec 2026</td><td><a href="https://www.sebi.gov.in/filings/public-issues/dec-2026/monomark-engineering-rhp_201.html">Monomark</a></td></tr>
          <tr><td>02 Dec 2026</td><td><a href="/filings/public-issues/dec-2026/swara-corrigendum_202.html">Swara</a></td></tr>
        </tbody></table>
      </body></html>
    `;

    const finalListHtml = `
      <html><body>
        <table id="sample_1"><tbody>
          <tr><td>03 Dec 2026</td><td><a href="/filings/public-issues/dec-2026/foodlink-prospectus_301.html">Foodlink</a></td></tr>
        </tbody></table>
      </body></html>
    `;

    const responses = new Map<string, HttpResponseResult>([
      [SEBI_DRAFT_LIST_URL, { ok: true, status: 200, body: draftListHtml, contentType: "text/html" }],
      [SEBI_RHP_LIST_URL, { ok: true, status: 200, body: rhpListHtml, contentType: "text/html" }],
      [SEBI_FINAL_LIST_URL, { ok: true, status: 200, body: finalListHtml, contentType: "text/html" }],
      [
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/master-chains-addendum_101.html",
        {
          ok: true,
          status: 200,
          body: "<html><body><div class='main_section'><h1>Master Chains N Jewels Limited - Addendum to DRHP</h1></div></body></html>",
          contentType: "text/html"
        }
      ],
      [
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/acme-solar-drhp_102.html",
        {
          ok: true,
          status: 200,
          body: "<html><head><title>SEBI | Acme Solar Holdings Limited - Draft Red Herring Prospectus</title></head><body><h1>SEBI</h1></body></html>",
          contentType: "text/html"
        }
      ],
      [
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/monomark-engineering-rhp_201.html",
        {
          ok: true,
          status: 200,
          body: "<html><body><div class='main_section'><h1>Monomark Engineering (India) Limited - RHP</h1></div></body></html>",
          contentType: "text/html"
        }
      ],
      [
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/swara-corrigendum_202.html",
        {
          ok: true,
          status: 200,
          body: "<html><body><div class='main_section'><h1>Swara Baby Products Limited - Corrigendum to RHP</h1></div></body></html>",
          contentType: "text/html"
        }
      ],
      [
        "https://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink-prospectus_301.html",
        {
          ok: true,
          status: 200,
          body: "<html><body><div class='main_section'><h1>Foodlink F&amp;B Holdings India Limited - Prospectus</h1></div></body></html>",
          contentType: "text/html"
        }
      ]
    ]);

    const mockClient: SebiTextFetcher = {
      async fetchText(url: string, options?: HttpFetchOptions) {
        requestedUrls.push({ url, options });
        return (
          responses.get(url) ?? {
            ok: false,
            status: 404,
            body: "",
            contentType: "text/plain",
            error: "HTTP 404"
          }
        );
      }
    };

    const result = await fetchSebiOfferDocuments(mockClient, () => {});

    // Verify timeout and retry policy on every request
    for (const req of requestedUrls) {
      expect(req.options?.timeoutMs).toBe(SEBI_TIMEOUT_MS);
      expect(req.options?.maxRetries).toBe(SEBI_MAX_RETRIES);
    }

    // Never fetches PDFs or smid=13 Other Documents
    expect(requestedUrls.some((r) => r.url.endsWith(".pdf"))).toBe(false);
    expect(requestedUrls.some((r) => r.url.includes("smid=13"))).toBe(false);

    // Classified results exclude Addendum & Corrigendum
    expect(result.foundCounts).toEqual({ drhp: 1, rhp: 1, prospectus: 1 });
    expect(result.documents.map((d) => d.documentType)).toEqual([
      "drhpUrl",
      "rhpUrl",
      "prospectusUrl"
    ]);
    expect(result.documents.map((d) => d.title)).toEqual([
      "Acme Solar Holdings Limited - Draft Red Herring Prospectus",
      "Monomark Engineering (India) Limited - RHP",
      "Foodlink F&B Holdings India Limited - Prospectus"
    ]);
  });

  it("extracts detail page links cleanly and skips non-https links", () => {
    const html = `
      <table><tbody>
        <tr><td><a href="http://www.sebi.gov.in/filings/public-issues/dec-2026/insecure_1.html">Insecure</a></td></tr>
        <tr><td><a href="/filings/public-issues/dec-2026/valid_2.html">Valid Detail</a></td></tr>
      </tbody></table>
    `;
    const links = parseSebiListingPageLinks(html);
    expect(links).toEqual([
      {
        url: "https://www.sebi.gov.in/filings/public-issues/dec-2026/valid_2.html",
        anchorTitle: "Valid Detail"
      }
    ]);
    expect(extractSebiDetailTitle("<html><head><title>SEBI | Test Co - RHP</title></head></html>")).toBe(
      "Test Co - RHP"
    );
  });
});

describe("runSyncPipeline SEBI offer documents integration", () => {
  it("logs ONE offer_documents_summary per run (capped at 20 notMatchedTitles) and preserves existing good URLs when SEBI returns empty", async () => {
    const existingBundle: IpoLiveBundleDoc = {
      version: 1,
      updatedAt: new Date(NOW_MS - 3_600_000),
      lastSuccessAt: new Date(NOW_MS - 3_600_000).toISOString(),
      sourcesOk: ["investorgain"],
      sourcesFailed: [],
      ipos: [
        makeItem({
          id: "foodlink-f-b-holdings-mainboard",
          companyName: "Foodlink F&B Holdings",
          boardType: "MAINBOARD",
          drhpUrl: "https://www.sebi.gov.in/filings/public-issues/oct-2026/foodlink-drhp_10.html",
          documentsSource: "SEBI",
          documentsUpdatedAtMs: NOW_MS - 86_400_000
        }),
        makeItem({
          id: "yogiraj-tech-sme",
          companyName: "Yogiraj Tech",
          boardType: "SME"
        })
      ]
    };

    const store = createMemoryStore(existingBundle);
    const logs: string[] = [];

    const unmatchedDocs: SebiOfferDocumentRecord[] = Array.from({ length: 25 }, (_, i) =>
      makeDoc(
        "draft",
        `Unmatched Company ${i + 1} Limited - DRHP`,
        `https://www.sebi.gov.in/filings/public-issues/dec-2026/unmatched-${i + 1}.html`
      )
    );

    const matchedFoodlinkProspectus = makeDoc(
      "final",
      "Foodlink F&B Holdings India Limited - Prospectus",
      "https://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink-prospectus_500.html"
    );

    const fetchSources = async (): Promise<SourceFetchResult[]> => [
      {
        sourceName: "investorgain",
        kind: "catalog",
        ok: true,
        ipoRecords: [
          {
            companyName: "Foodlink F&B Holdings",
            boardType: "MAINBOARD",
            source: "investorgain",
            openDate: "06 Dec 2026",
            closeDate: "09 Dec 2026",
            allotmentDate: "10 Dec 2026",
            listingDate: "12 Dec 2026",
            priceLow: 100,
            priceHigh: 110,
            lotSize: 100,
            issueSizeCr: 500
          },
          {
            companyName: "Yogiraj Tech",
            boardType: "SME",
            source: "investorgain",
            openDate: "06 Dec 2026",
            closeDate: "09 Dec 2026",
            allotmentDate: "10 Dec 2026",
            listingDate: "12 Dec 2026",
            priceLow: 50,
            priceHigh: 55,
            lotSize: 2000,
            issueSizeCr: 40
          }
        ],
        subscriptionRecords: []
      }
    ];

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      fetchSources,
      fetchOfferDocuments: async () => ({
        documents: [matchedFoodlinkProspectus, ...unmatchedDocs],
        foundCounts: { drhp: 25, rhp: 0, prospectus: 1 },
        listsOk: ["draft", "rhp", "final"],
        listsFailed: []
      }),
      log: (line) => logs.push(line)
    });

    const summaryLogs = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.event === "offer_documents_summary");
    expect(summaryLogs).toHaveLength(1);
    expect(summaryLogs[0].found).toEqual({ drhp: 25, rhp: 0, prospectus: 1 });
    expect(summaryLogs[0].matchedIds).toEqual(["foodlink-f-b-holdings-mainboard"]);
    expect((summaryLogs[0].notMatchedTitles as string[]).length).toBe(20);

    const savedFoodlink = store.savedBundle!.ipos.find(
      (i) => i.id === "foodlink-f-b-holdings-mainboard"
    )!;
    // Preserved prior DRHP and added new Prospectus
    expect(savedFoodlink.drhpUrl).toBe(
      "https://www.sebi.gov.in/filings/public-issues/oct-2026/foodlink-drhp_10.html"
    );
    expect(savedFoodlink.prospectusUrl).toBe(
      "https://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink-prospectus_500.html"
    );
    expect(savedFoodlink.documentsSource).toBe("SEBI");

    const savedSme = store.savedBundle!.ipos.find((i) => i.id === "yogiraj-tech-sme")!;
    expect(savedSme.drhpUrl).toBe("");
    expect(savedSme.rhpUrl).toBe("");
    expect(savedSme.prospectusUrl).toBe("");
    expect(savedSme.documentsSource).toBe("");

    // Run a second catalog sync where SEBI fails/returns nothing — existing good URLs MUST survive
    const logsRun2: string[] = [];
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS + 60_000,
      fetchSources,
      fetchOfferDocuments: async () => ({
        documents: [],
        foundCounts: { drhp: 0, rhp: 0, prospectus: 0 },
        listsOk: [],
        listsFailed: [{ listType: "final", error: "timeout" }]
      }),
      log: (line) => logsRun2.push(line)
    });

    const foodlinkAfterEmptyRun = store.savedBundle!.ipos.find(
      (i) => i.id === "foodlink-f-b-holdings-mainboard"
    )!;
    expect(foodlinkAfterEmptyRun.drhpUrl).toBe(
      "https://www.sebi.gov.in/filings/public-issues/oct-2026/foodlink-drhp_10.html"
    );
    expect(foodlinkAfterEmptyRun.prospectusUrl).toBe(
      "https://www.sebi.gov.in/filings/public-issues/dec-2026/foodlink-prospectus_500.html"
    );
    expect(foodlinkAfterEmptyRun.documentsSource).toBe("SEBI");

    const summaryLogsRun2 = logsRun2
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.event === "offer_documents_summary");
    expect(summaryLogsRun2).toHaveLength(1);
  });
});
