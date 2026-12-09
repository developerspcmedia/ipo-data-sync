import { describe, expect, it, vi } from "vitest";
import {
  downloadSebiPdfInMemory,
  enrichBundleWithProspectusSummaries,
  extractPdfTextPages,
  extractSebiPdfLinksFromDetailHtml,
  findProspectusSections,
  findSebiPdfUrlFromDetailHtml,
  MAX_PROSPECTUS_GEMINI_CALLS_PER_RUN,
  MAX_PROSPECTUS_GEMINI_INPUT_CHARS,
  PROSPECTUS_PDF_MAX_BYTES,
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

  it("processes only MAINBOARD SEBI items, caches PDF by URL in memory, enforces max 3 Gemini calls, and keeps documentsSource unchanged", async () => {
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
          documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/already.html"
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

    expect(res.summary.geminiCallsUsed).toBe(MAX_PROSPECTUS_GEMINI_CALLS_PER_RUN);
    expect(res.summary.idsProcessed).toEqual(["mb-1", "mb-2", "mb-3"]);
    // Shared PDF between mb-1 and mb-2 was downloaded and parsed only once, plus mb-3 = 2 total
    expect(downloadSpy).toHaveBeenCalledTimes(2);
    expect(extractSpy).toHaveBeenCalledTimes(2);

    const mb1 = res.items.find((i) => i.id === "mb-1")!;
    expect(mb1.businessOverview).toEqual({
      text: "Alpha Tech Limited manufactures industrial components in India.",
      pageRef: 15,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/alpha.html"
    });
    expect(mb1.objectsOfIssue).toEqual([
      { text: "Repayment of borrowings", amountCr: 75, pageRef: 28 }
    ]);
    expect(mb1.documentsSource).toBe("SEBI");

    const mb2 = res.items.find((i) => i.id === "mb-2")!;
    expect(mb2.businessOverview?.source).toBe("Prospectus");

    // 4th eligible item was skipped due to max 3 calls per run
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
      enrichProspectusSummaries: (items) =>
        enrichBundleWithProspectusSummaries(items, {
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

    const summaryEvents = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((e): e is Record<string, unknown> => e?.event === "prospectus_text_summary");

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

    expect(writtenBundle).not.toBeNull();
    const writtenItem = writtenBundle!.ipos.find((i) => i.id === "tmc-transformers-mainboard")!;
    expect(writtenItem.businessOverview).toEqual({
      text: "Makes power transformers for utilities.",
      pageRef: 14,
      source: "RHP",
      documentUrl: "https://www.sebi.gov.in/filings/public-issues/dec-2026/tmc-rhp_1001.html"
    });
    expect(writtenItem.objectsOfIssue).toEqual([
      { text: "New winding plant", amountCr: 180, pageRef: 22 }
    ]);
    expect(writtenItem.documentsSource).toBe("SEBI");
  });
});
