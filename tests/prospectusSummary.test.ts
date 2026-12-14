import { describe, expect, it, vi } from "vitest";
import {
  cleanAndDedupeBaseList,
  isNonIpoNseCurrentOnlyEntry,
  mergeIpoCatalogWithStats,
  selectRelevantIpos
} from "../src/merge.js";
import { MAX_GEMINI_CALLS_PER_RUN } from "../src/geminiFallback.js";
import {
  downloadSebiPdfInMemory,
  enrichBundleWithProspectusSummaries,
  extractPdfTextPages,
  extractSebiPdfLinksFromDetailHtml,
  findProspectusSections,
  findSebiPdfUrlFromDetailHtml,
  MAX_PROSPECTUS_GEMINI_CALLS_PER_RUN,
  MAX_PROSPECTUS_GEMINI_INPUT_CHARS,
  MAX_PROSPECTUS_QUEUE_PER_RUN,
  modelSupportsThinkingDisable,
  PROSPECTUS_GEMINI_RETRY_MAX_OUTPUT_TOKENS,
  PROSPECTUS_GEMINI_TIMEOUT_MS,
  PROSPECTUS_PDF_MAX_BYTES,
  PROSPECTUS_PDF_RETRY_DELAY_MS,
  PROSPECTUS_PDF_TIMEOUT_MS,
  PROSPECTUS_STEP_TIME_BUDGET_MS,
  PROSPECTUS_SUMMARY_STALE_MS,
  validateProspectusSummaryOutput,
  type PdfPageChunk
} from "../src/prospectusSummary.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type { IpoBundleItem, IpoLiveBundleDoc, IpoLiveMetaDoc } from "../src/types.js";

function makeBundleItem(overrides: Partial<IpoBundleItem> = {}): IpoBundleItem {
  return {
    id: "tmc-transformers-mainboard",
    companyName: "TMC Transformers (India) Limited",
    normalizedKey: "tmc transformers",
    boardType: "MAINBOARD",
    status: "UPCOMING",
    openDate: "15 Dec 2026",
    closeDate: "17 Dec 2026",
    allotmentDate: "18 Dec 2026",
    listingDate: "22 Dec 2026",
    priceLow: 100,
    priceHigh: 110,
    lastRealPriceLow: 100,
    lastRealPriceHigh: 110,
    lotSize: 135,
    issueSizeCr: 450,
    qibSubX: null,
    bNiiSubX: null,
    sNiiSubX: null,
    niiSubX: null,
    retailSubX: null,
    employeeSubX: null,
    totalSubX: null,
    subUpdatedAtMs: null,
    registrarName: "Link Intime",
    registrarUrl: "https://linkintime.co.in",
    sources: ["nse_upcoming"],
    lastSeenAtMs: Date.UTC(2026, 11, 8, 6, 0, 0),
    drhpUrl: "",
    rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/tmc-rhp_1001.html",
    prospectusUrl: "",
    documentsSource: "SEBI",
    documentsUpdatedAtMs: Date.UTC(2026, 11, 8, 6, 0, 0),
    ...overrides
  };
}

/**
 * Builds a minimal valid multi-page PDF in memory for testing real pdfjs-dist extraction.
 */
function buildMinimalPdfBytes(pageLines: string[][]): Uint8Array {
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  // Object 1: Catalog, Object 2: Pages, Object 3: Helvetica font
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(""); // placeholder for object 2 (/Pages)
  objects.push(
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
  );

  let nextObjNum = 4;
  for (const lines of pageLines) {
    const contentObjNum = nextObjNum++;
    const pageObjNum = nextObjNum++;
    pageObjNums.push(pageObjNum);

    const escapedOps = lines
      .map((line, idx) => {
        const safe = line.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
        const y = 760 - idx * 24;
        return `1 0 0 1 50 ${y} Tm (${safe}) Tj`;
      })
      .join("\n");
    const streamBody = `BT\n/F1 12 Tf\n${escapedOps}\nET\n`;

    objects.push(
      `${contentObjNum} 0 obj\n<< /Length ${Buffer.byteLength(streamBody, "latin1")} >>\nstream\n${streamBody}endstream\nendobj\n`
    );
    objects.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>\nendobj\n`
    );
  }

  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums
    .map((n) => `${n} 0 R`)
    .join(" ")}] /Count ${pageObjNums.length} >>\nendobj\n`;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}

describe("prospectusSummary", () => {
  it("finds Business Overview and Objects of the Issue headings on the right page numbers (skipping TOC and Industry Overview)", () => {
    const pages: PdfPageChunk[] = [
      {
        pageNumber: 1,
        text: "RED HERRING PROSPECTUS\nTMC Transformers (India) Limited"
      },
      {
        pageNumber: 2,
        text: [
          "TABLE OF CONTENTS",
          "INDUSTRY OVERVIEW ................. 8",
          "OUR BUSINESS ...................... 14",
          "OBJECTS OF THE ISSUE .............. 22",
          "RISK FACTORS ...................... 30"
        ].join("\n")
      },
      {
        pageNumber: 8,
        text: [
          "INDUSTRY OVERVIEW",
          "India power transformer demand has grown over the past decade."
        ].join("\n")
      },
      {
        pageNumber: 14,
        text: [
          "SECTION IV - OUR BUSINESS",
          "TMC Transformers (India) Limited manufactures power and distribution transformers",
          "for state utilities and industrial EPC contractors across western India."
        ].join("\n")
      },
      {
        pageNumber: 22,
        text: [
          "OBJECTS OF THE ISSUE",
          "The Net Proceeds of the Fresh Issue are proposed to be utilised for:",
          "1. Capital expenditure for new transformer winding lines: Rs. 180.50 Crore",
          "2. Repayment or prepayment of certain borrowings: Rs. 95.00 Crore",
          "3. General corporate purposes."
        ].join("\n")
      }
    ];

    const found = findProspectusSections(pages);

    expect(found.businessOverview).not.toBeNull();
    expect(found.businessOverview?.pageRef).toBe(14);
    expect(found.businessOverview?.text).toContain("manufactures power and distribution transformers");

    expect(found.objectsOfIssue).not.toBeNull();
    expect(found.objectsOfIssue?.pageRef).toBe(22);
    expect(found.objectsOfIssue?.text).toContain("180.50 Crore");
    expect(found.combinedText.length).toBeLessThanOrEqual(MAX_PROSPECTUS_GEMINI_INPUT_CHARS);
  });

  it("matches alternate case-insensitive headings (Business Overview, Our Company, Overview, Objects of the Offer for Sale)", () => {
    const pages: PdfPageChunk[] = [
      {
        pageNumber: 5,
        text: "Overview\nThe company operates specialty pharmaceutical manufacturing units in Goa."
      },
      {
        pageNumber: 19,
        text: "Objects of the Offer for Sale\nThe Company will not receive any proceeds from the Offer for Sale."
      }
    ];

    const found = findProspectusSections(pages);
    expect(found.businessOverview?.pageRef).toBe(5);
    expect(found.objectsOfIssue?.pageRef).toBe(19);
  });

  it("extracts real text chunks with 1-based page numbers via pdfjs-dist in memory", async () => {
    const pdfBytes = buildMinimalPdfBytes([
      ["OUR BUSINESS", "Acme Precision makes industrial valves in Pune."],
      ["OBJECTS OF THE OFFER", "1. Plant expansion Rs. 120 Crore", "2. General corporate purposes"]
    ]);

    const pages = await extractPdfTextPages(pdfBytes);
    expect(pages).toHaveLength(2);
    expect(pages[0].pageNumber).toBe(1);
    expect(pages[0].text).toContain("OUR BUSINESS");
    expect(pages[1].pageNumber).toBe(2);
    expect(pages[1].text).toContain("OBJECTS OF THE OFFER");

    const sections = findProspectusSections(pages);
    expect(sections.businessOverview?.pageRef).toBe(1);
    expect(sections.objectsOfIssue?.pageRef).toBe(2);
  });

  it("drops the summary when model output contains a rejected word such as 'buy'", async () => {
    const validation = validateProspectusSummaryOutput(
      {
        businessOverview: "Strong electrical equipment maker; investors should buy this IPO.",
        pageRef: 14,
        objects: [{ text: "Plant expansion", amountCr: 180.5 }]
      },
      {
        businessOverviewPageRef: 14,
        objectsOfIssuePageRef: 22,
        source: "RHP",
        documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/tmc-rhp_1001.html"
      }
    );

    expect(validation.ok).toBe(false);
    if (!validation.ok) {
      expect(validation.reason).toBe("forbidden_word:buy");
    }

    // Also verify end-to-end inside enrichBundleWithProspectusSummaries
    const item = makeBundleItem();
    const res = await enrichBundleWithProspectusSummaries([item], {
      fetchDetailPage: async () => ({
        ok: true,
        body: `<a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/tmc_abridged.pdf">Abridged Prospectus</a>`
      }),
      downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]) }),
      extractPdfPages: async () => [
        { pageNumber: 14, text: "OUR BUSINESS\nManufactures power transformers." }
      ],
      summarizeSections: async () => ({
        businessOverview: "Strong electrical equipment maker; investors should buy this IPO.",
        pageRef: 14,
        objects: []
      })
    });

    expect(res.items[0].businessOverview).toBeUndefined();
    expect(res.items[0].objectsOfIssue).toBeUndefined();
    expect(res.items[0].documentsSource).toBe("SEBI");
    expect(res.summary.idsProcessed).toEqual([item.id]);
    expect(res.summary.geminiCallsUsed).toBe(1);
    expect(res.summary.rejected).toEqual([{ id: item.id, reason: "forbidden_word:buy" }]);
  });

  it("rejects forbidden words ('undervalued', 'good', 'subscribe', 'avoid') and over-300-char overviews", () => {
    const ctx = {
      businessOverviewPageRef: 10,
      objectsOfIssuePageRef: 20,
      source: "Prospectus" as const,
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/foo.html"
    };

    for (const bad of [
      "The issue looks undervalued compared to peers.",
      "This is a good long-term bet for retail investors.",
      "Investors may subscribe for listing gains.",
      "Avoid due to high debt."
    ]) {
      const check = validateProspectusSummaryOutput(
        { businessOverview: bad, pageRef: 10, objects: [] },
        ctx
      );
      expect(check.ok).toBe(false);
    }

    const tooLong = validateProspectusSummaryOutput(
      { businessOverview: "A".repeat(301), pageRef: 10, objects: [] },
      ctx
    );
    expect(tooLong).toEqual({ ok: false, reason: "business_overview_exceeds_300_chars" });
  });

  it("returns null on unclear text and NEVER overwrites a good stored value", async () => {
    const existingOverview = {
      text: "TMC Transformers manufactures power and distribution transformers in India.",
      pageRef: 12,
      source: "RHP" as const,
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/tmc-rhp_1001.html"
    };
    const existingObjects = [
      { text: "Capital expenditure for winding lines", amountCr: 180.5, pageRef: 20 }
    ];

    // Document URL changed to Prospectus so it re-parses, but model returns null for unclear text
    const item = makeBundleItem({
      prospectusUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/tmc-prospectus_2002.html",
      businessOverview: existingOverview,
      objectsOfIssue: existingObjects
    });

    const res = await enrichBundleWithProspectusSummaries([item], {
      fetchDetailPage: async () => ({
        ok: true,
        body: `<iframe src="/web/?file=https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/tmc_final.pdf"></iframe>`
      }),
      downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]) }),
      extractPdfPages: async () => [
        { pageNumber: 9, text: "OUR BUSINESS\n[Scanned image / unclear OCR fragments]" }
      ],
      summarizeSections: async () => ({
        businessOverview: null,
        pageRef: null,
        objects: []
      })
    });

    expect(res.items[0].businessOverview).toEqual(existingOverview);
    expect(res.items[0].objectsOfIssue).toEqual(existingObjects);
    expect(res.items[0].documentsSource).toBe("SEBI");
    expect(res.summary.geminiCallsUsed).toBe(1);
    expect(res.summary.rejected).toEqual([]);
  });

  it("extracts only sebi.gov.in PDF links, preferring Abridged Prospectus over RHP and ignoring third-party or addendum links", () => {
    const html = `
      <html><body>
        <a href="https://evil.example.com/fake.pdf">Abridged Prospectus</a>
        <a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/addendum.pdf">Addendum to RHP</a>
        <a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/full_rhp.pdf">Red Herring Prospectus</a>
        <a href="/sebi_data/attachdocs/dec-2026/abridged.pdf">Abridged Prospectus</a>
        <iframe src="https://www.sebi.gov.in/web/?file=https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/embedded.pdf"></iframe>
      </body></html>
    `;
    const base = "https://www.sebi.gov.in/filings/public-issues/dec-2026/sample_123.html";
    const links = extractSebiPdfLinksFromDetailHtml(html, base);

    expect(links).toEqual([
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/abridged.pdf",
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/full_rhp.pdf",
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/embedded.pdf"
    ]);
    expect(findSebiPdfUrlFromDetailHtml(html, base)).toBe(
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/abridged.pdf"
    );
  });

  it("rejects non-SEBI PDF URLs and PDFs larger than 15 MB during in-memory download", async () => {
    const nonSebi = await downloadSebiPdfInMemory("https://www.nseindia.com/files/rhp.pdf");
    expect(nonSebi.ok).toBe(false);

    const oversizedHeader = await downloadSebiPdfInMemory(
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/huge.pdf",
      {
        fetchImpl: (async () =>
          new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
            status: 200,
            headers: { "content-length": String(PROSPECTUS_PDF_MAX_BYTES + 1) }
          })) as typeof fetch
      }
    );
    expect(oversizedHeader).toEqual({ ok: false, reason: "pdf_size_exceeds_limit" });

    const oversizedStream = await downloadSebiPdfInMemory(
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/stream_huge.pdf",
      {
        maxBytes: 1024,
        fetchImpl: (async () =>
          new Response(new Uint8Array(2048), {
            status: 200
          })) as typeof fetch
      }
    );
    expect(oversizedStream).toEqual({ ok: false, reason: "pdf_size_exceeds_limit" });
  });

  it("processes only MAINBOARD SEBI items, caches PDF by URL in memory, enforces maxGeminiCalls, and keeps documentsSource unchanged", async () => {
    const fixedNowMs = Date.UTC(2026, 11, 8, 6, 0, 0);
    const items: IpoBundleItem[] = [
      makeBundleItem({
        id: "sme-skip",
        boardType: "SME",
        rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/sme.html"
      }),
      makeBundleItem({
        id: "nse-only-skip",
        boardType: "MAINBOARD",
        rhpUrl: "https://nsearchives.nseindia.com/content/ipo/sample.pdf",
        documentsSource: "NSE"
      }),
      makeBundleItem({
        id: "cached-same-url-skip",
        boardType: "MAINBOARD",
        rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/already.html",
        businessOverview: {
          text: "Already summarised overview.",
          pageRef: 11,
          source: "RHP",
          documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/already.html",
          summarizedAtMs: fixedNowMs - 24 * 60 * 60 * 1000
        }
      }),
      makeBundleItem({
        id: "mb-1",
        companyName: "Alpha Tech Limited",
        rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/alpha.html",
        documentsSource: "SEBI"
      }),
      makeBundleItem({
        id: "mb-2",
        companyName: "Beta Bio Limited",
        prospectusUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/beta.html",
        documentsSource: "SEBI"
      }),
      makeBundleItem({
        id: "mb-3",
        companyName: "Gamma Infra Limited",
        rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/gamma.html",
        documentsSource: "SEBI"
      }),
      makeBundleItem({
        id: "mb-4-over-cap",
        companyName: "Delta Energy Limited",
        rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/delta.html",
        documentsSource: "SEBI"
      })
    ];

    const sharedPdfUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/shared.pdf";
    const downloadSpy = vi.fn(async () => ({
      ok: true as const,
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
    }));
    const extractSpy = vi.fn(async (): Promise<PdfPageChunk[]> => [
      { pageNumber: 15, text: "OUR BUSINESS\nManufactures industrial components in India." },
      { pageNumber: 28, text: "OBJECTS OF THE ISSUE\n1. Repayment of borrowings: Rs. 75 Crore" }
    ]);

    const res = await enrichBundleWithProspectusSummaries(items, {
      nowMs: fixedNowMs,
      maxGeminiCalls: 3,
      fetchDetailPage: async (url) => ({
        ok: true,
        body: url.includes("alpha") || url.includes("beta")
          ? `<a href="${sharedPdfUrl}">Abridged Prospectus</a>`
          : `<a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/${url.split("/").pop()?.replace(".html", ".pdf")}">Prospectus</a>`
      }),
      downloadPdf: downloadSpy,
      extractPdfPages: extractSpy,
      summarizeSections: async (input) => ({
        businessOverview: `${input.companyName} manufactures industrial components in India.`,
        pageRef: 15,
        objects: [{ text: "Repayment of borrowings", amountCr: 75 }]
      })
    });

    expect(MAX_PROSPECTUS_GEMINI_CALLS_PER_RUN).toBe(12);
    expect(MAX_GEMINI_CALLS_PER_RUN).toBe(3);
    expect(res.summary.geminiCallsUsed).toBe(3);
    expect(res.summary.idsProcessed).toEqual(["mb-1", "mb-2", "mb-3"]);
    // Shared PDF between mb-1 and mb-2 was downloaded and parsed only once, plus mb-3 = 2 total
    expect(downloadSpy).toHaveBeenCalledTimes(2);
    expect(extractSpy).toHaveBeenCalledTimes(2);

    const mb1 = res.items.find((i) => i.id === "mb-1")!;
    expect(mb1.businessOverview).toEqual({
      text: "Alpha Tech Limited manufactures industrial components in India.",
      pageRef: 15,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/alpha.html",
      summarizedAtMs: fixedNowMs
    });
    expect(mb1.objectsOfIssue).toEqual([
      { text: "Repayment of borrowings", amountCr: 75, pageRef: 28 }
    ]);
    expect(mb1.documentsSource).toBe("SEBI");

    const mb2 = res.items.find((i) => i.id === "mb-2")!;
    expect(mb2.businessOverview?.source).toBe("Prospectus");

    // 4th eligible item was skipped due to maxGeminiCalls cap
    const mb4 = res.items.find((i) => i.id === "mb-4-over-cap")!;
    expect(mb4.businessOverview).toBeUndefined();
  });

  it("logs ONE prospectus_text_summary event per run in syncRunner and writes valid summaries to the bundle", async () => {
    const nowMs = Date.UTC(2026, 11, 8, 6, 0, 0);
    let writtenBundle: Omit<IpoLiveBundleDoc, "updatedAt"> | null = null;
    const logs: string[] = [];

    const existingItem = makeBundleItem({
      id: "tmc-transformers-mainboard",
      companyName: "TMC Transformers (India) Limited",
      rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/tmc-rhp_1001.html",
      documentsSource: "SEBI"
    });

    const store = {
      readBundle: async (): Promise<IpoLiveBundleDoc | null> => ({
        version: 1,
        updatedAt: nowMs - 7_200_000,
        lastSuccessAt: new Date(nowMs - 7_200_000).toISOString(),
        sourcesOk: ["nse_upcoming"],
        sourcesFailed: [],
        ipos: [existingItem]
      }),
      readMeta: async (): Promise<IpoLiveMetaDoc | null> => null,
      writeBundle: async (doc: Omit<IpoLiveBundleDoc, "updatedAt">) => {
        writtenBundle = doc;
      },
      writeMeta: async () => {},
      readIpoOverrides: async () => []
    };

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs,
      log: (line) => logs.push(line),
      documentOverrides: {},
      registrarOverrides: {},
      fetchSources: async () => [
        {
          sourceName: "nse_upcoming",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "TMC Transformers (India) Limited",
              boardType: "MAINBOARD",
              openDate: "15 Dec 2026",
              closeDate: "17 Dec 2026",
              allotmentDate: "18 Dec 2026",
              listingDate: "22 Dec 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 135,
              issueSizeCr: 450,
              source: "nse_upcoming",
              isAuthoritative: true
            }
          ],
          subscriptionRecords: []
        }
      ],
      enrichProspectusSummaries: (items, logFn, runNowMs, queuePosition) =>
        enrichBundleWithProspectusSummaries(items, {
          nowMs: runNowMs,
          log: logFn,
          queuePosition,
          fetchDetailPage: async () => ({
            ok: true,
            body: `<a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/tmc_abridged.pdf">Abridged Prospectus</a>`
          }),
          downloadPdf: async () => ({
            ok: true,
            bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
          }),
          extractPdfPages: async () => [
            { pageNumber: 14, text: "OUR BUSINESS\nMakes power transformers for utilities." },
            { pageNumber: 22, text: "OBJECTS OF THE ISSUE\n1. New winding plant: Rs. 180 Crore" }
          ],
          summarizeSections: async () => ({
            businessOverview: "Makes power transformers for utilities.",
            pageRef: 14,
            objects: [{ text: "New winding plant", amountCr: 180 }]
          })
        })
    });

    const parsedLogs = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((e): e is Record<string, unknown> => e !== null);

    const summaryEvents = parsedLogs.filter((e) => e.event === "prospectus_text_summary");
    expect(summaryEvents).toHaveLength(1);
    expect(summaryEvents[0]).toEqual({
      event: "prospectus_text_summary",
      idsProcessed: ["tmc-transformers-mainboard"],
      pagesFound: [
        {
          id: "tmc-transformers-mainboard",
          businessOverviewPageRef: 14,
          objectsOfIssuePageRef: 22
        }
      ],
      geminiCallsUsed: 1,
      rejected: []
    });

    const coverageEvents = parsedLogs.filter((e) => e.event === "summary_coverage");
    expect(coverageEvents).toHaveLength(1);
    expect(coverageEvents[0]).toEqual({
      event: "summary_coverage",
      withDocumentUrl: 1,
      withBusinessOverview: 1,
      withObjectsOfIssue: 1,
      stillMissing: 0,
      queuePosition: 0
    });

    expect(writtenBundle).not.toBeNull();
    const writtenItem = writtenBundle!.ipos.find((i) => i.id === "tmc-transformers-mainboard")!;
    expect(writtenItem.businessOverview).toEqual({
      text: "Makes power transformers for utilities.",
      pageRef: 14,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/tmc-rhp_1001.html",
      summarizedAtMs: nowMs
    });
    expect(writtenItem.objectsOfIssue).toEqual([
      { text: "New winding plant", amountCr: 180, pageRef: 22 }
    ]);
    expect(writtenItem.documentsSource).toBe("SEBI");
  });

  it("retries a PDF download once after 5s on timeout, logs pdf_download_retry with id, and writes the summary on second-attempt success", async () => {
    expect(PROSPECTUS_PDF_TIMEOUT_MS).toBe(30_000);
    expect(PROSPECTUS_GEMINI_TIMEOUT_MS).toBe(25_000);
    expect(PROSPECTUS_STEP_TIME_BUDGET_MS).toBe(120_000);
    expect(PROSPECTUS_PDF_RETRY_DELAY_MS).toBe(5_000);
    expect(PROSPECTUS_PDF_MAX_BYTES).toBe(15 * 1024 * 1024);

    const item = makeBundleItem({
      id: "monomark-engineering-mainboard",
      companyName: "Monomark Engineering India Limited",
      rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/monomark-rhp.html",
      documentsSource: "SEBI"
    });

    const validPdfBytes = buildMinimalPdfBytes([
      ["OUR BUSINESS", "Monomark manufactures industrial marking systems in Gujarat."],
      ["OBJECTS OF THE ISSUE", "1. Working capital requirements: Rs. 45 Crore"]
    ]);

    let pdfFetchCalls = 0;
    const sleepSpy = vi.fn(async (_ms: number) => {});
    const logs: string[] = [];

    const res = await enrichBundleWithProspectusSummaries([item], {
      log: (line) => logs.push(line),
      pdfSleepFn: sleepSpy,
      fetchDetailPage: async () => ({
        ok: true,
        body: `<a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/monomark_abridged.pdf">Abridged Prospectus</a>`
      }),
      pdfFetchImpl: (async () => {
        pdfFetchCalls += 1;
        if (pdfFetchCalls === 1) {
          const timeoutErr = new Error("The operation was aborted due to timeout");
          timeoutErr.name = "TimeoutError";
          throw timeoutErr;
        }
        return new Response(validPdfBytes, {
          status: 200,
          headers: { "content-type": "application/pdf" }
        });
      }) as typeof fetch,
      summarizeSections: async () => ({
        businessOverview: "Monomark manufactures industrial marking systems in Gujarat.",
        pageRef: 1,
        objects: [{ text: "Working capital requirements", amountCr: 45 }]
      })
    });

    expect(pdfFetchCalls).toBe(2);
    expect(sleepSpy).toHaveBeenCalledTimes(1);
    expect(sleepSpy).toHaveBeenCalledWith(5_000);

    const retryLogs = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "pdf_download_retry");
    expect(retryLogs).toHaveLength(1);
    expect(retryLogs[0].id).toBe("monomark-engineering-mainboard");

    expect(res.items[0].businessOverview).toMatchObject({
      text: "Monomark manufactures industrial marking systems in Gujarat.",
      pageRef: 1,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/monomark-rhp.html"
    });
    expect(typeof res.items[0].businessOverview?.summarizedAtMs).toBe("number");
    expect(res.items[0].objectsOfIssue).toEqual([
      { text: "Working capital requirements", amountCr: 45, pageRef: 2 }
    ]);
    expect(res.summary.rejected).toEqual([]);
  });

  it("retries at most once on repeated PDF timeout and does not retry HTTP 404 or >15 MB errors", async () => {
    let timeoutAttempts = 0;
    const sleepSpy = vi.fn(async (_ms: number) => {});
    const retryLogs: string[] = [];

    const timedOut = await downloadSebiPdfInMemory(
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/swara.pdf",
      {
        itemId: "swara-baby-products-mainboard",
        log: (line) => retryLogs.push(line),
        sleepFn: sleepSpy,
        fetchImpl: (async () => {
          timeoutAttempts += 1;
          const err = new Error("The operation timed out");
          err.name = "TimeoutError";
          throw err;
        }) as typeof fetch
      }
    );

    expect(timedOut.ok).toBe(false);
    expect(timeoutAttempts).toBe(2);
    expect(sleepSpy).toHaveBeenCalledTimes(1);
    expect(retryLogs).toHaveLength(1);
    expect(JSON.parse(retryLogs[0]).event).toBe("pdf_download_retry");
    expect(JSON.parse(retryLogs[0]).id).toBe("swara-baby-products-mainboard");

    let http404Attempts = 0;
    const notFound = await downloadSebiPdfInMemory(
      "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/missing.pdf",
      {
        sleepFn: sleepSpy,
        fetchImpl: (async () => {
          http404Attempts += 1;
          return new Response("Not Found", { status: 404 });
        }) as typeof fetch
      }
    );
    expect(notFound).toEqual({ ok: false, reason: "pdf_http_404" });
    expect(http404Attempts).toBe(1);
  });

  it("logs geminiEmptyResponse with id/finishReason/model, retries once with maxOutputTokens 4096 and thinking disabled, and preserves stored summary when retry is also empty", async () => {
    expect(PROSPECTUS_GEMINI_RETRY_MAX_OUTPUT_TOKENS).toBe(4096);
    expect(modelSupportsThinkingDisable("gemini-2.5-flash")).toBe(true);
    expect(modelSupportsThinkingDisable("gemini-2.5-pro")).toBe(false);

    const storedOverview = {
      text: "Encube Ethicals develops and manufactures topical pharmaceutical formulations.",
      pageRef: 12,
      source: "RHP" as const,
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-old-rhp.html"
    };
    const storedObjects = [
      { text: "Expansion of topical manufacturing facility in Goa", amountCr: 220, pageRef: 24 }
    ];

    const item = makeBundleItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals Limited",
      rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/encube-new-rhp.html",
      documentsSource: "SEBI",
      businessOverview: storedOverview,
      objectsOfIssue: storedObjects
    });

    const requestBodies: Array<Record<string, unknown>> = [];
    const logs: string[] = [];

    const res = await enrichBundleWithProspectusSummaries([item], {
      apiKey: "test-gemini-key",
      model: "gemini-2.5-flash",
      log: (line) => logs.push(line),
      fetchDetailPage: async () => ({
        ok: true,
        body: `<a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/encube_abridged.pdf">Abridged Prospectus</a>`
      }),
      downloadPdf: async () => ({
        ok: true,
        bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
      }),
      extractPdfPages: async () => [
        { pageNumber: 15, text: "OUR BUSINESS\nTopical pharmaceutical formulations manufacturer." }
      ],
      geminiFetchImpl: (async (_url, init) => {
        requestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "MAX_TOKENS",
                content: { parts: [] }
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch
    });

    // Called twice: initial attempt + 1 retry
    expect(requestBodies).toHaveLength(2);
    const retryGenConfig = requestBodies[1].generationConfig as Record<string, unknown>;
    expect(retryGenConfig.maxOutputTokens).toBe(4096);
    expect(retryGenConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });

    const emptyLogs = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "geminiEmptyResponse");
    expect(emptyLogs.length).toBeGreaterThanOrEqual(1);
    expect(emptyLogs[0]).toMatchObject({
      event: "geminiEmptyResponse",
      id: "encube-ethicals-mainboard",
      finishReason: "MAX_TOKENS",
      model: "gemini-2.5-flash"
    });

    // Stored summary and objectsOfIssue are NEVER overwritten
    expect(res.items[0].businessOverview).toEqual(storedOverview);
    expect(res.items[0].objectsOfIssue).toEqual(storedObjects);
    expect(res.summary.rejected).toEqual([
      { id: "encube-ethicals-mainboard", reason: "gemini_empty_response_after_retry" }
    ]);
  });

  it("writes the summary when the Gemini retry succeeds after an initial empty response", async () => {
    const item = makeBundleItem({
      id: "travelstack-mainboard",
      companyName: "Travelstack Tech Limited",
      rhpUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/travelstack-rhp.html",
      documentsSource: "SEBI"
    });

    let callCount = 0;
    const logs: string[] = [];

    const res = await enrichBundleWithProspectusSummaries([item], {
      apiKey: "test-gemini-key",
      model: "gemini-2.5-flash",
      log: (line) => logs.push(line),
      fetchDetailPage: async () => ({
        ok: true,
        body: `<a href="https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/travelstack.pdf">Prospectus</a>`
      }),
      downloadPdf: async () => ({
        ok: true,
        bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
      }),
      extractPdfPages: async () => [
        { pageNumber: 11, text: "OUR BUSINESS\nOperates a B2B travel distribution platform." },
        { pageNumber: 21, text: "OBJECTS OF THE OFFER\n1. Technology platform investment: Rs. 60 Crore" }
      ],
      geminiFetchImpl: (async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        businessOverview: "Operates a B2B travel distribution platform.",
                        pageRef: 11,
                        objects: [{ text: "Technology platform investment", amountCr: 60 }]
                      })
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch
    });

    expect(callCount).toBe(2);
    expect(res.summary.rejected).toEqual([]);
    expect(res.items[0].businessOverview).toMatchObject({
      text: "Operates a B2B travel distribution platform.",
      pageRef: 11,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/travelstack-rhp.html"
    });
    expect(typeof res.items[0].businessOverview?.summarizedAtMs).toBe("number");
    expect(res.items[0].objectsOfIssue).toEqual([
      { text: "Technology platform investment", amountCr: 60, pageRef: 21 }
    ]);
  });

  it("queue takes at most 8 oldest-first per run, persists queue position in ipo_live_meta/sync, and resumes cleanly next run", async () => {
    expect(MAX_PROSPECTUS_QUEUE_PER_RUN).toBe(8);
    expect(MAX_PROSPECTUS_GEMINI_CALLS_PER_RUN).toBe(12);
    expect(MAX_GEMINI_CALLS_PER_RUN).toBe(3);

    const nowMs = Date.UTC(2026, 11, 15, 6, 0, 0);

    // 11 eligible MAINBOARD IPOs supplied newest-first in input so oldest-first sorting is verified
    const initialIpos: IpoBundleItem[] = Array.from({ length: 11 }, (_, idx) => {
      const day = 25 - idx; // 25 Dec down to 15 Dec (oldest is idx=10 -> "15 Dec 2026")
      const paddedDay = String(day).padStart(2, "0");
      return makeBundleItem({
        id: `queue-${day}-mainboard`,
        companyName: `Queue Company ${day} Limited`,
        normalizedKey: `queue ${day}`,
        openDate: `${paddedDay} Dec 2026`,
        closeDate: `${String(Math.min(28, day + 2)).padStart(2, "0")} Dec 2026`,
        allotmentDate: `${String(Math.min(29, day + 3)).padStart(2, "0")} Dec 2026`,
        listingDate: `${String(Math.min(30, day + 4)).padStart(2, "0")} Dec 2026`,
        rhpUrl: `https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/queue_${day}.pdf`,
        documentsSource: "SEBI"
      });
    });

    const storeState: {
      bundle: IpoLiveBundleDoc | null;
      meta: IpoLiveMetaDoc | null;
    } = {
      bundle: {
        version: 1,
        updatedAt: nowMs - 3_600_000,
        lastSuccessAt: new Date(nowMs - 3_600_000).toISOString(),
        sourcesOk: ["nse_upcoming"],
        sourcesFailed: [],
        ipos: initialIpos
      },
      meta: null
    };

    const store = {
      readBundle: async () => (storeState.bundle ? structuredClone(storeState.bundle) : null),
      readMeta: async () => (storeState.meta ? structuredClone(storeState.meta) : null),
      writeBundle: async (doc: Omit<IpoLiveBundleDoc, "updatedAt">) => {
        storeState.bundle = { ...structuredClone(doc), updatedAt: "SERVER_TS" };
      },
      writeMeta: async (doc: Omit<IpoLiveMetaDoc, "updatedAt">) => {
        storeState.meta = {
          ...(storeState.meta ?? {}),
          ...structuredClone(doc),
          updatedAt: "SERVER_TS"
        } as IpoLiveMetaDoc;
      }
    };

    const runCatalog = async (runNowMs: number) => {
      const runLogs: string[] = [];
      await runSyncPipeline({
        store,
        runMode: "catalog",
        nowMs: runNowMs,
        log: (line) => runLogs.push(line),
        documentOverrides: {},
        registrarOverrides: {},
        fetchSources: async () => [
          {
            sourceName: "nse_upcoming",
            kind: "catalog",
            ok: true,
            ipoRecords: initialIpos.map((item) => ({
              companyName: item.companyName,
              boardType: "MAINBOARD" as const,
              openDate: item.openDate,
              closeDate: item.closeDate,
              allotmentDate: item.allotmentDate,
              listingDate: item.listingDate,
              priceLow: 100,
              priceHigh: 110,
              lotSize: 135,
              issueSizeCr: 450,
              source: "nse_upcoming",
              isAuthoritative: true
            })),
            subscriptionRecords: []
          }
        ],
        enrichProspectusSummaries: (items, logFn, enrichNowMs, queuePosition) =>
          enrichBundleWithProspectusSummaries(items, {
            nowMs: enrichNowMs,
            log: logFn,
            queuePosition,
            downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }),
            extractPdfPages: async () => [
              { pageNumber: 12, text: "OUR BUSINESS\nManufactures precision engineering parts." },
              { pageNumber: 20, text: "OBJECTS OF THE ISSUE\n1. Capex expansion: Rs. 90 Crore" }
            ],
            summarizeSections: async (input) => ({
              businessOverview: `${input.companyName} manufactures precision engineering parts.`,
              pageRef: 12,
              objects: [{ text: "Capex expansion", amountCr: 90 }]
            })
          })
      });
      return runLogs
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((e): e is Record<string, unknown> => e !== null);
    };

    // Run 1: processes at most 8, oldest first (15 Dec .. 22 Dec), saves queuePosition = 8 in ipo_live_meta/sync
    const run1Logs = await runCatalog(nowMs);
    const run1Summary = run1Logs.find((e) => e.event === "prospectus_text_summary");
    expect(run1Summary?.idsProcessed).toEqual([
      "queue-15-mainboard",
      "queue-16-mainboard",
      "queue-17-mainboard",
      "queue-18-mainboard",
      "queue-19-mainboard",
      "queue-20-mainboard",
      "queue-21-mainboard",
      "queue-22-mainboard"
    ]);
    expect(storeState.meta?.prospectusQueuePosition).toBe(8);

    const run1Coverage = run1Logs.filter((e) => e.event === "summary_coverage");
    expect(run1Coverage).toHaveLength(1);
    expect(run1Coverage[0]).toEqual({
      event: "summary_coverage",
      withDocumentUrl: 11,
      withBusinessOverview: 8,
      withObjectsOfIssue: 8,
      stillMissing: 3,
      queuePosition: 8
    });

    // Run 2: resumes from prospectusQueuePosition = 8 and processes the remaining 3 (23, 24, 25 Dec)
    const run2Logs = await runCatalog(nowMs + 3_600_000);
    const run2Summary = run2Logs.find((e) => e.event === "prospectus_text_summary");
    expect(run2Summary?.idsProcessed).toEqual([
      "queue-23-mainboard",
      "queue-24-mainboard",
      "queue-25-mainboard"
    ]);
    expect(storeState.meta?.prospectusQueuePosition).toBe(0);

    const run2Coverage = run2Logs.filter((e) => e.event === "summary_coverage");
    expect(run2Coverage).toHaveLength(1);
    expect(run2Coverage[0]).toEqual({
      event: "summary_coverage",
      withDocumentUrl: 11,
      withBusinessOverview: 11,
      withObjectsOfIssue: 11,
      stillMissing: 0,
      queuePosition: 0
    });
  });

  it("re-summarizes on URL change or when summary is older than 7 days, and skips fresh unchanged cache", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
    const oldUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/alpha_rhp.pdf";
    const newUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/alpha_prospectus.pdf";
    const freshUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/fresh_rhp.pdf";
    const staleUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/stale_rhp.pdf";

    const urlChangedItem = makeBundleItem({
      id: "url-changed-mainboard",
      companyName: "Alpha Changed Limited",
      rhpUrl: oldUrl,
      prospectusUrl: newUrl,
      businessOverview: {
        text: "Old RHP summary.",
        pageRef: 10,
        source: "RHP",
        documentUrl: oldUrl,
        summarizedAtMs: nowMs - 2 * 24 * 60 * 60 * 1000 // 2 days old, but URL changed!
      }
    });

    const freshCachedItem = makeBundleItem({
      id: "fresh-cached-mainboard",
      companyName: "Beta Fresh Limited",
      rhpUrl: freshUrl,
      businessOverview: {
        text: "Fresh cached summary.",
        pageRef: 11,
        source: "RHP",
        documentUrl: freshUrl,
        summarizedAtMs: nowMs - (PROSPECTUS_SUMMARY_STALE_MS - 60_000) // < 7 days
      }
    });

    const staleOver7DaysItem = makeBundleItem({
      id: "stale-7d-mainboard",
      companyName: "Gamma Stale Limited",
      rhpUrl: staleUrl,
      businessOverview: {
        text: "Stale summary from 8 days ago.",
        pageRef: 12,
        source: "RHP",
        documentUrl: staleUrl,
        summarizedAtMs: nowMs - (PROSPECTUS_SUMMARY_STALE_MS + 60_000) // > 7 days
      }
    });

    const res = await enrichBundleWithProspectusSummaries(
      [urlChangedItem, freshCachedItem, staleOver7DaysItem],
      {
        nowMs,
        downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }),
        extractPdfPages: async () => [
          { pageNumber: 15, text: "OUR BUSINESS\nUpdated industrial business description." },
          { pageNumber: 25, text: "OBJECTS OF THE ISSUE\n1. Debt repayment: Rs. 50 Crore" }
        ],
        summarizeSections: async (input) => ({
          businessOverview: `Updated summary for ${input.companyName}.`,
          pageRef: 15,
          objects: [{ text: "Debt repayment", amountCr: 50 }]
        })
      }
    );

    expect(res.summary.idsProcessed).toEqual(["url-changed-mainboard", "stale-7d-mainboard"]);
    expect(res.summary.geminiCallsUsed).toBe(2);

    const outChanged = res.items.find((i) => i.id === "url-changed-mainboard")!;
    expect(outChanged.businessOverview).toEqual({
      text: "Updated summary for Alpha Changed Limited.",
      pageRef: 15,
      source: "Prospectus",
      documentUrl: newUrl,
      summarizedAtMs: nowMs
    });

    const outFresh = res.items.find((i) => i.id === "fresh-cached-mainboard")!;
    expect(outFresh.businessOverview).toEqual(freshCachedItem.businessOverview);

    const outStale = res.items.find((i) => i.id === "stale-7d-mainboard")!;
    expect(outStale.businessOverview).toEqual({
      text: "Updated summary for Gamma Stale Limited.",
      pageRef: 15,
      source: "RHP",
      documentUrl: staleUrl,
      summarizedAtMs: nowMs
    });
  });

  it("keeps the stored summary when PDF download fails and logs summaryKeptStored with id and reason", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
    const oldUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/keep_old.pdf";
    const newUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/keep_new_broken.pdf";

    const storedOverview = {
      text: "Good stored overview that must never be cleared on failure.",
      pageRef: 14,
      source: "RHP" as const,
      documentUrl: oldUrl,
      summarizedAtMs: nowMs - 10 * 24 * 60 * 60 * 1000
    };
    const storedObjects = [{ text: "Plant expansion", amountCr: 120, pageRef: 22 }];

    const item = makeBundleItem({
      id: "failed-pdf-keep-stored-mainboard",
      companyName: "Keep Stored Limited",
      rhpUrl: oldUrl,
      prospectusUrl: newUrl,
      businessOverview: storedOverview,
      objectsOfIssue: storedObjects
    });

    const logs: string[] = [];
    const res = await enrichBundleWithProspectusSummaries([item], {
      nowMs,
      apiKey: "test-gemini-key",
      log: (line) => logs.push(line),
      downloadPdf: async () => ({ ok: false, reason: "pdf_http_503" })
    });

    expect(res.items[0].businessOverview).toEqual(storedOverview);
    expect(res.items[0].objectsOfIssue).toEqual(storedObjects);
    expect(res.summary.rejected).toEqual([
      { id: "failed-pdf-keep-stored-mainboard", reason: "pdf_http_503" }
    ]);

    const keptLogs = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "summaryKeptStored");
    expect(keptLogs).toEqual([
      {
        event: "summaryKeptStored",
        id: "failed-pdf-keep-stored-mainboard",
        reason: "pdf_http_503"
      }
    ]);
  });

  it("objects fallback searches Objects of the Issue -> Objects of the Offer -> Objects near Use of Proceeds, and writes [] + logs objectsNotFound when none is found", async () => {
    // 1. Priority order: "Objects of the Issue" wins over "Objects of the Offer" even if it appears later
    const issueWins = findProspectusSections([
      { pageNumber: 10, text: "OBJECTS OF THE OFFER\nOffer details Rs. 50 Crore" },
      { pageNumber: 20, text: "OBJECTS OF THE ISSUE\nIssue details Rs. 150 Crore" }
    ]);
    expect(issueWins.objectsOfIssue?.heading).toBe("Objects of the Issue");
    expect(issueWins.objectsOfIssue?.pageRef).toBe(20);

    // 2. Fallback to "Objects of the Offer" when "Objects of the Issue" is absent
    const offerFallback = findProspectusSections([
      { pageNumber: 18, text: "OBJECTS OF THE OFFER\nFunding working capital Rs. 80 Crore" }
    ]);
    expect(offerFallback.objectsOfIssue?.heading).toBe("Objects of the Offer");
    expect(offerFallback.objectsOfIssue?.pageRef).toBe(18);

    // 3. Fallback to "Objects" near "Use of Proceeds"
    const nearProceeds = findProspectusSections([
      {
        pageNumber: 27,
        text: [
          "OBJECTS",
          "Summary of Use of Proceeds from the fresh issue:",
          "1. Setting up manufacturing facility: Rs. 110 Crore"
        ].join("\n")
      }
    ]);
    expect(nearProceeds.objectsOfIssue?.heading).toBe("Objects (Use of Proceeds)");
    expect(nearProceeds.objectsOfIssue?.pageRef).toBe(27);
    expect(nearProceeds.objectsOfIssue?.text).toContain("110 Crore");

    // Standalone "Objects" WITHOUT "Use of Proceeds" nearby is NOT matched
    const strayObjects = findProspectusSections([
      { pageNumber: 5, text: "OBJECTS\nThe company manufactures connected smart home objects." }
    ]);
    expect(strayObjects.objectsOfIssue).toBeNull();

    // 4. End-to-end when no Objects section is found: writes objectsOfIssue as [] (never null) and logs objectsNotFound
    const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
    const item = makeBundleItem({
      id: "no-objects-mainboard",
      companyName: "No Objects Limited",
      rhpUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/no_objects.pdf"
    });
    const logs: string[] = [];

    const res = await enrichBundleWithProspectusSummaries([item], {
      nowMs,
      log: (line) => logs.push(line),
      downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }),
      extractPdfPages: async () => [
        { pageNumber: 14, text: "OUR BUSINESS\nOperates diagnostic laboratories across western India." }
      ],
      summarizeSections: async () => ({
        businessOverview: "Operates diagnostic laboratories across western India.",
        pageRef: 14,
        objects: []
      })
    });

    expect(res.items[0].businessOverview).toEqual({
      text: "Operates diagnostic laboratories across western India.",
      pageRef: 14,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/no_objects.pdf",
      summarizedAtMs: nowMs
    });
    expect(res.items[0].objectsOfIssue).toEqual([]);
    expect(res.items[0].objectsOfIssue).not.toBeNull();

    const notFoundLogs = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "objectsNotFound");
    expect(notFoundLogs).toEqual([{ event: "objectsNotFound", id: "no-objects-mainboard" }]);
  });

  it("writes ipo_live_bundle/current BEFORE prospectus runs, so a Gemini timeout still leaves the bundle written and preserves stored summaries", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
    const oldUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/timeout_old.pdf";
    const newUrl = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/timeout_new.pdf";
    const storedOverview = {
      text: "Existing stored overview preserved during Gemini timeout.",
      pageRef: 11,
      source: "RHP" as const,
      documentUrl: oldUrl,
      summarizedAtMs: nowMs - 10 * 24 * 60 * 60 * 1000
    };

    const existingItem = makeBundleItem({
      id: "timeout-keep-mainboard",
      companyName: "Timeout Keep Limited",
      normalizedKey: "timeout keep",
      priceLow: 100,
      priceHigh: 110,
      rhpUrl: oldUrl,
      prospectusUrl: newUrl,
      businessOverview: storedOverview
    });

    const callOrder: string[] = [];
    const writtenBundles: Array<Omit<IpoLiveBundleDoc, "updatedAt">> = [];
    const logs: string[] = [];

    const store = {
      readBundle: async (): Promise<IpoLiveBundleDoc | null> => ({
        version: 1,
        updatedAt: nowMs - 3_600_000,
        lastSuccessAt: new Date(nowMs - 3_600_000).toISOString(),
        sourcesOk: ["nse_upcoming"],
        sourcesFailed: [],
        ipos: [existingItem]
      }),
      readMeta: async (): Promise<IpoLiveMetaDoc | null> => null,
      writeBundle: async (doc: Omit<IpoLiveBundleDoc, "updatedAt">) => {
        callOrder.push("writeBundle");
        writtenBundles.push(structuredClone(doc));
      },
      writeMeta: async () => {}
    };

    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs,
      log: (line) => logs.push(line),
      documentOverrides: {},
      registrarOverrides: {},
      fetchSources: async () => [
        {
          sourceName: "nse_upcoming",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Timeout Keep Limited",
              boardType: "MAINBOARD",
              openDate: "15 Dec 2026",
              closeDate: "17 Dec 2026",
              allotmentDate: "18 Dec 2026",
              listingDate: "22 Dec 2026",
              priceLow: 120,
              priceHigh: 130,
              lotSize: 135,
              issueSizeCr: 450,
              source: "nse_upcoming",
              isAuthoritative: true
            }
          ],
          subscriptionRecords: []
        }
      ],
      enrichProspectusSummaries: async (items, logFn, runNowMs, queuePosition) => {
        callOrder.push("enrichProspectusSummaries");
        return enrichBundleWithProspectusSummaries(items, {
          nowMs: runNowMs,
          log: logFn,
          queuePosition,
          apiKey: "test-gemini-key",
          downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }),
          extractPdfPages: async () => [
            { pageNumber: 14, text: "OUR BUSINESS\nManufactures precision valves." }
          ],
          geminiFetchImpl: (async () => {
            const err = new Error("The operation timed out");
            err.name = "TimeoutError";
            throw err;
          }) as typeof fetch
        });
      }
    });

    // First write happened BEFORE prospectus started, and no redundant second write occurred
    expect(callOrder).toEqual(["writeBundle", "enrichProspectusSummaries"]);
    expect(writtenBundles).toHaveLength(1);
    expect(summary.wroteBundle).toBe(true);

    const saved = writtenBundles[0].ipos.find((i) => i.id === "timeout-keep-mainboard")!;
    expect(saved.priceHigh).toBe(130);
    expect(saved.businessOverview).toEqual(storedOverview);

    const parsedLogs = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((e): e is Record<string, unknown> => e !== null);

    expect(parsedLogs.some((e) => e.event === "summaryKeptStored" && e.id === "timeout-keep-mainboard")).toBe(
      true
    );
    expect(parsedLogs.some((e) => e.event === "final_selection")).toBe(true);
    expect(parsedLogs.some((e) => e.event === "sync_complete")).toBe(true);
  });

  it("stops processing after the 120-second hard time budget using fake timers and logs prospectusTimeBudgetExceeded", async () => {
    vi.useFakeTimers();
    try {
      const startWallMs = Date.UTC(2026, 11, 20, 6, 0, 0);
      vi.setSystemTime(startWallMs);

      const items: IpoBundleItem[] = Array.from({ length: 4 }, (_, idx) =>
        makeBundleItem({
          id: `budget-ipo-${idx + 1}-mainboard`,
          companyName: `Budget Corp ${idx + 1} Limited`,
          normalizedKey: `budget corp ${idx + 1}`,
          openDate: `${String(15 + idx).padStart(2, "0")} Dec 2026`,
          rhpUrl: `https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/budget_${idx + 1}.pdf`
        })
      );

      const logs: string[] = [];
      let pdfDownloads = 0;
      let geminiCalls = 0;

      const res = await enrichBundleWithProspectusSummaries(items, {
        nowMs: startWallMs,
        log: (line) => logs.push(line),
        downloadPdf: async () => {
          pdfDownloads += 1;
          // Each IPO's PDF download takes 65 seconds -> after 2 IPOs, elapsed is 130s >= 120s
          vi.advanceTimersByTime(65_000);
          return { ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) };
        },
        extractPdfPages: async () => [
          { pageNumber: 10, text: "OUR BUSINESS\nOperates specialty chemical facilities." },
          { pageNumber: 20, text: "OBJECTS OF THE ISSUE\n1. Plant capex: Rs. 60 Crore" }
        ],
        summarizeSections: async (input) => {
          geminiCalls += 1;
          return {
            businessOverview: `${input.companyName} operates specialty chemical facilities.`,
            pageRef: 10,
            objects: [{ text: "Plant capex", amountCr: 60 }]
          };
        }
      });

      // Item 1: download takes 65s -> Gemini succeeds (elapsed 65s).
      // Item 2: download takes 65s -> elapsed is 130s >= 120s BEFORE Item 2's Gemini call!
      // Items 3 & 4: never downloaded or sent to Gemini.
      expect(pdfDownloads).toBe(2);
      expect(geminiCalls).toBe(1);
      expect(res.items[0].businessOverview?.text).toContain("Budget Corp 1 Limited");
      expect(res.items[1].businessOverview).toBeUndefined();
      expect(res.items[2].businessOverview).toBeUndefined();
      expect(res.items[3].businessOverview).toBeUndefined();
      expect(res.nextQueuePosition).toBe(1);

      const budgetLogs = logs
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((e) => e.event === "prospectusTimeBudgetExceeded");
      expect(budgetLogs).toHaveLength(1);
      expect(budgetLogs[0]).toMatchObject({
        event: "prospectusTimeBudgetExceeded",
        iposProcessed: 2,
        budgetMs: PROSPECTUS_STEP_TIME_BUDGET_MS
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops all further Gemini calls in the run after HTTP_503 on two different IPOs, retries HTTP_503 at most once per run, and logs geminiPausedThisRun", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
    const items: IpoBundleItem[] = Array.from({ length: 4 }, (_, idx) =>
      makeBundleItem({
        id: `overload-ipo-${idx + 1}-mainboard`,
        companyName: `Overload Corp ${idx + 1} Limited`,
        normalizedKey: `overload corp ${idx + 1}`,
        openDate: `${String(15 + idx).padStart(2, "0")} Dec 2026`,
        rhpUrl: `https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/overload_${idx + 1}.pdf`,
        businessOverview: {
          text: `Stored overview for Overload Corp ${idx + 1}.`,
          pageRef: 9,
          source: "RHP",
          documentUrl: `https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/overload_old_${idx + 1}.pdf`,
          summarizedAtMs: nowMs - 10 * 24 * 60 * 60 * 1000
        }
      })
    );

    const logs: string[] = [];
    let geminiFetchCalls = 0;

    const res = await enrichBundleWithProspectusSummaries(items, {
      nowMs,
      apiKey: "test-gemini-key",
      log: (line) => logs.push(line),
      downloadPdf: async () => ({ ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) }),
      extractPdfPages: async () => [
        { pageNumber: 12, text: "OUR BUSINESS\nManufactures industrial gears." }
      ],
      geminiFetchImpl: (async () => {
        geminiFetchCalls += 1;
        return new Response("Service Unavailable", { status: 503 });
      }) as typeof fetch
    });

    // IPO 1: initial 503 + 1 allowed 503 retry = 2 calls
    // IPO 2: initial 503 (no second 503 retry in same run!) -> 2nd distinct IPO -> pauses Gemini!
    // IPO 3 & IPO 4: 0 Gemini calls!
    expect(geminiFetchCalls).toBe(3);
    expect(res.summary.geminiCallsUsed).toBe(3);
    expect(res.summary.idsProcessed).toEqual([
      "overload-ipo-1-mainboard",
      "overload-ipo-2-mainboard"
    ]);
    expect(res.nextQueuePosition).toBe(2);

    // Stored summaries preserved on every IPO
    for (let i = 0; i < items.length; i++) {
      expect(res.items[i].businessOverview).toEqual(items[i].businessOverview);
    }

    const parsedLogs = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    const pausedLogs = parsedLogs.filter((e) => e.event === "geminiPausedThisRun");
    expect(pausedLogs).toHaveLength(1);
    expect(pausedLogs[0]).toMatchObject({
      event: "geminiPausedThisRun",
      reason: "HTTP_503",
      affectedIds: ["overload-ipo-1-mainboard", "overload-ipo-2-mainboard"]
    });

    const keptLogs = parsedLogs.filter((e) => e.event === "summaryKeptStored");
    expect(keptLogs).toEqual([
      { event: "summaryKeptStored", id: "overload-ipo-1-mainboard", reason: "gemini_http_503" },
      { event: "summaryKeptStored", id: "overload-ipo-2-mainboard", reason: "gemini_http_503" }
    ]);
  });

  it("catches any unexpected exception in the prospectus step, logs prospectusStepFailed, preserves the first bundle write, and still logs final_selection and sync_complete", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
    const writtenBundles: Array<Omit<IpoLiveBundleDoc, "updatedAt">> = [];
    const logs: string[] = [];

    const store = {
      readBundle: async (): Promise<IpoLiveBundleDoc | null> => null,
      readMeta: async (): Promise<IpoLiveMetaDoc | null> => null,
      writeBundle: async (doc: Omit<IpoLiveBundleDoc, "updatedAt">) => {
        writtenBundles.push(structuredClone(doc));
      },
      writeMeta: async () => {}
    };

    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs,
      log: (line) => logs.push(line),
      documentOverrides: {},
      registrarOverrides: {},
      fetchSources: async () => [
        {
          sourceName: "nse_upcoming",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Crash Guard Limited",
              boardType: "MAINBOARD",
              openDate: "22 Dec 2026",
              closeDate: "24 Dec 2026",
              allotmentDate: "26 Dec 2026",
              listingDate: "29 Dec 2026",
              priceLow: 200,
              priceHigh: 210,
              lotSize: 70,
              issueSizeCr: 500,
              source: "nse_upcoming",
              isAuthoritative: true
            }
          ],
          subscriptionRecords: []
        }
      ],
      enrichProspectusSummaries: async () => {
        throw new Error("Unexpected pdfjs worker crash");
      }
    });

    expect(summary.wroteBundle).toBe(true);
    expect(writtenBundles).toHaveLength(1);
    expect(writtenBundles[0].ipos.map((i) => i.companyName)).toEqual(["Crash Guard Limited"]);

    const parsedLogs = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((e): e is Record<string, unknown> => e !== null);

    expect(parsedLogs.find((e) => e.event === "prospectusStepFailed")).toEqual({
      event: "prospectusStepFailed",
      message: "Unexpected pdfjs worker crash"
    });
    expect(parsedLogs.some((e) => e.event === "final_selection")).toBe(true);
    expect(parsedLogs.some((e) => e.event === "sync_complete")).toBe(true);
  });
});

describe("non-IPO nse_current exclusion", () => {
  it("drops an NSE-only (nse_current) item with lotSize 0 and empty allotment/listing dates even when openDate is set, and logs droppedNonIpo", async () => {
    const nowMs = Date.UTC(2026, 11, 8, 6, 0, 0);

    const adaniNonIpo = makeBundleItem({
      id: "adani-enterprises-mainboard",
      companyName: "Adani Enterprises Limited",
      normalizedKey: "adani enterprises",
      lotSize: 0,
      openDate: "09 Dec 2026",
      closeDate: "22 Dec 2026",
      allotmentDate: "",
      listingDate: "",
      priceLow: 1000,
      priceHigh: 1000,
      lastRealPriceLow: 0,
      lastRealPriceHigh: 0,
      sources: ["nse_current"]
    });

    const validIpo = makeBundleItem({
      id: "encube-ethicals-mainboard",
      companyName: "Encube Ethicals Limited",
      normalizedKey: "encube ethicals",
      lotSize: 30,
      openDate: "15 Dec 2026",
      closeDate: "17 Dec 2026",
      allotmentDate: "18 Dec 2026",
      listingDate: "22 Dec 2026",
      sources: ["nse_current"]
    });

    expect(isNonIpoNseCurrentOnlyEntry(adaniNonIpo)).toBe(true);
    expect(isNonIpoNseCurrentOnlyEntry(validIpo)).toBe(false);

    const selected = selectRelevantIpos([adaniNonIpo, validIpo], nowMs);
    expect(selected.ipos.map((i) => i.id)).toEqual(["encube-ethicals-mainboard"]);
    expect(selected.droppedNonIpo).toEqual([
      { id: "adani-enterprises-mainboard", companyName: "Adani Enterprises Limited" }
    ]);

    // Also purged from existing base list cleanly
    const cleaned = cleanAndDedupeBaseList([adaniNonIpo, validIpo], nowMs);
    expect(cleaned.cleaned.map((i) => i.id)).toEqual(["encube-ethicals-mainboard"]);
    expect(cleaned.droppedNonIpo).toEqual([
      { id: "adani-enterprises-mainboard", companyName: "Adani Enterprises Limited" }
    ]);

    // End-to-end via runSyncPipeline logs droppedNonIpo with id and companyName
    const logs: string[] = [];
    let writtenBundle: Omit<IpoLiveBundleDoc, "updatedAt"> | null = null;
    await runSyncPipeline({
      runMode: "catalog",
      nowMs,
      log: (line) => logs.push(line),
      documentOverrides: {},
      registrarOverrides: {},
      store: {
        readBundle: async () => null,
        readMeta: async () => null,
        writeBundle: async (doc) => {
          writtenBundle = doc;
        },
        writeMeta: async () => {}
      },
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Adani Enterprises Limited",
              boardType: "MAINBOARD",
              openDate: "09 Dec 2026",
              closeDate: "22 Dec 2026",
              priceLow: 1000,
              priceHigh: 1000,
              lotSize: 0,
              source: "nse_current",
              isAuthoritative: true
            },
            {
              companyName: "Encube Ethicals Limited",
              boardType: "MAINBOARD",
              openDate: "15 Dec 2026",
              closeDate: "17 Dec 2026",
              allotmentDate: "18 Dec 2026",
              listingDate: "22 Dec 2026",
              priceLow: 400,
              priceHigh: 420,
              lotSize: 35,
              issueSizeCr: 800,
              source: "nse_current",
              isAuthoritative: true
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    const droppedLogs = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, unknown> => entry?.event === "droppedNonIpo");

    expect(droppedLogs).toEqual([
      {
        event: "droppedNonIpo",
        id: "adani-enterprises-mainboard",
        companyName: "Adani Enterprises Limited"
      }
    ]);
    expect(writtenBundle!.ipos.map((i) => i.companyName)).toEqual(["Encube Ethicals Limited"]);
  });

  it("does NOT drop an item with investorgain as a source even when lotSize is 0 and open/allotment dates are missing", () => {
    const nowMs = Date.UTC(2026, 11, 8, 6, 0, 0);

    const igOnlyLotZero = makeBundleItem({
      id: "alpha-ig-mainboard",
      companyName: "Alpha Industrial Limited",
      normalizedKey: "alpha industrial",
      lotSize: 0,
      openDate: "",
      closeDate: "",
      allotmentDate: "",
      listingDate: "",
      priceLow: 120,
      priceHigh: 130,
      lastRealPriceLow: 120,
      lastRealPriceHigh: 130,
      sources: ["investorgain_catalog"]
    });

    const nseAndIgLotZero = makeBundleItem({
      id: "beta-both-mainboard",
      companyName: "Beta Components Limited",
      normalizedKey: "beta components",
      lotSize: 0,
      openDate: "",
      closeDate: "",
      allotmentDate: "",
      listingDate: "",
      priceLow: 200,
      priceHigh: 210,
      lastRealPriceLow: 200,
      lastRealPriceHigh: 210,
      sources: ["nse_current", "investorgain_catalog"]
    });

    expect(isNonIpoNseCurrentOnlyEntry(igOnlyLotZero)).toBe(false);
    expect(isNonIpoNseCurrentOnlyEntry(nseAndIgLotZero)).toBe(false);

    const selected = selectRelevantIpos([igOnlyLotZero, nseAndIgLotZero], nowMs);
    expect(selected.ipos.map((i) => i.id).sort()).toEqual([
      "alpha-ig-mainboard",
      "beta-both-mainboard"
    ]);
    expect(selected.droppedNonIpo).toEqual([]);

    const merged = mergeIpoCatalogWithStats(
      [],
      [
        {
          companyName: "Alpha Industrial Limited",
          boardType: "MAINBOARD",
          priceLow: 120,
          priceHigh: 130,
          lotSize: 0,
          source: "investorgain_catalog"
        }
      ],
      [],
      nowMs
    );
    expect(merged.ipos.map((i) => i.companyName)).toEqual(["Alpha Industrial Limited"]);
    expect(merged.droppedNonIpo).toEqual([]);
  });
});
