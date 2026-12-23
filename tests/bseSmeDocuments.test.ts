import { describe, expect, it } from "vitest";
import {
  applyBseSmeDocumentsToBundle,
  classifyBseDocument,
  fetchBseSmeDocuments,
  parseBseSmeDocumentTableHtml,
  validateBseDocumentUrl,
  type BseTextFetcher
} from "../src/bseSmeDocuments.js";
import { validateOfferDocumentUrl } from "../src/documentOverrides.js";
import type { SyncStore } from "../src/firestore.js";
import type { HttpFetchOptions, HttpResponseResult } from "../src/http.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  SourceFetchResult
} from "../src/types.js";

const NOW_MS = Date.parse("2026-12-22T06:00:00Z"); // 11:30 IST

function makeSmeItem(
  overrides: Partial<IpoBundleItem> & { id: string; companyName: string }
): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "SME",
    status: "LIVE",
    openDate: "21 Dec 2026",
    closeDate: "23 Dec 2026",
    allotmentDate: "24 Dec 2026",
    listingDate: "28 Dec 2026",
    priceLow: 95,
    priceHigh: 100,
    lastRealPriceLow: 95,
    lastRealPriceHigh: 100,
    lotSize: 1200,
    issueSizeCr: 50,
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
    sources: ["investorgain_catalog"],
    lastSeenAtMs: NOW_MS,
    ...overrides
  };
}

function createMemoryStore(): SyncStore & {
  savedBundle: IpoLiveBundleDoc | null;
  savedMeta: IpoLiveMetaDoc | null;
} {
  const store = {
    savedBundle: null as IpoLiveBundleDoc | null,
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

describe("BSE SME URL validation & classification", () => {
  it("accepts .pdf and /downloads/ipo/*.zip on all allowed BSE hosts", () => {
    expect(
      validateBseDocumentUrl("https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip")
    ).toEqual({
      ok: true,
      url: "https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip",
      docFormat: "zip"
    });

    expect(
      validateBseDocumentUrl("https://bseindia.com/downloads/ipo/DRHP_ALPHA.zip")
    ).toEqual({
      ok: true,
      url: "https://bseindia.com/downloads/ipo/DRHP_ALPHA.zip",
      docFormat: "zip"
    });

    expect(
      validateBseDocumentUrl("https://www.bsesme.com/downloads/ipo/BETA_RHP.pdf")
    ).toEqual({
      ok: true,
      url: "https://www.bsesme.com/downloads/ipo/BETA_RHP.pdf",
      docFormat: "pdf"
    });

    expect(
      validateBseDocumentUrl("https://bsesme.com/markets/PublicIssues/GAMMA_DRHP.pdf")
    ).toEqual({
      ok: true,
      url: "https://bsesme.com/markets/PublicIssues/GAMMA_DRHP.pdf",
      docFormat: "pdf"
    });

    // Also verify documentOverrides allowlist recognizes bsesme.com & enforces zip path
    expect(
      validateOfferDocumentUrl("https://www.bsesme.com/downloads/ipo/BETA_RHP.pdf")
    ).toEqual({
      ok: true,
      url: "https://www.bsesme.com/downloads/ipo/BETA_RHP.pdf",
      source: "BSE"
    });
    expect(
      validateOfferDocumentUrl("https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip")
    ).toEqual({
      ok: true,
      url: "https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip",
      source: "BSE"
    });
    expect(
      validateOfferDocumentUrl("https://www.bseindia.com/other/RHPANDGID_171220262003.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });
    expect(
      validateOfferDocumentUrl("https://nsearchives.nseindia.com/content/ipo/RHP_HARITIND.zip")
    ).toEqual({
      ok: true,
      url: "https://nsearchives.nseindia.com/content/ipo/RHP_HARITIND.zip",
      source: "NSE"
    });
    expect(
      validateOfferDocumentUrl("https://nsearchives.nseindia.com/corporate/RHP_HARITIND.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });
    expect(
      validateOfferDocumentUrl("https://nsearchives.nseindia.com/content/ipo/../secret/RHP.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });
    expect(
      validateOfferDocumentUrl("https://www.bsesme.com/downloads/ipo/RHP.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });
    expect(
      validateOfferDocumentUrl("https://www.sebi.gov.in/downloads/ipo/RHP.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });
  });

  it("rejects .zip outside /downloads/ipo/, path traversal, non-https, userinfo, custom ports, and disallowed hosts", () => {
    expect(
      validateBseDocumentUrl("https://www.bseindia.com/corporate/RHP.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });

    expect(
      validateBseDocumentUrl("https://www.bseindia.com/downloads/ipo/../secret/RHP.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });

    expect(
      validateBseDocumentUrl("https://www.bseindia.com/downloads/ipo/%2e%2e/secret/RHP.zip")
    ).toEqual({ ok: false, reason: "disallowed_zip_path" });

    expect(
      validateBseDocumentUrl("http://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip")
    ).toEqual({ ok: false, reason: "non_https" });

    expect(
      validateBseDocumentUrl("https://evil.example.com/downloads/ipo/RHPANDGID_171220262003.zip")
    ).toEqual({ ok: false, reason: "disallowed_host" });

    expect(
      validateBseDocumentUrl("https://user:pass@www.bseindia.com/downloads/ipo/RHP.pdf")
    ).toEqual({ ok: false, reason: "userinfo_not_allowed" });

    expect(
      validateBseDocumentUrl("https://www.bseindia.com:8443/downloads/ipo/RHP.pdf")
    ).toEqual({ ok: false, reason: "custom_port_not_allowed" });

    expect(
      validateBseDocumentUrl("https://www.bseindia.com/downloads/ipo/RHP.html")
    ).toEqual({ ok: false, reason: "unsupported_extension" });
  });

  it("classifies RHPANDGID zip filename as rhpUrl and rejects Addendum/Corrigendum", () => {
    expect(
      classifyBseDocument(
        "Download RHP / GID",
        "https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip"
      )
    ).toBe("rhpUrl");

    expect(
      classifyBseDocument("DRHP", "https://www.bsesme.com/downloads/ipo/COMPANY_DRHP.pdf")
    ).toBe("drhpUrl");

    expect(
      classifyBseDocument("Prospectus", "https://www.bseindia.com/downloads/ipo/COMPANY_PROSPECTUS.pdf")
    ).toBe("prospectusUrl");

    expect(
      classifyBseDocument("Addendum to RHP", "https://www.bseindia.com/downloads/ipo/ADDENDUM_RHP.pdf")
    ).toBeNull();
  });
});

describe("BSE SME table parsing & bundle matching (including .zip row)", () => {
  const sampleHtml = `
    <html><body>
      <table id="ctl00_ContentPlaceHolder1_gvData">
        <tr>
          <th>Company Name</th>
          <th>Open Date</th>
          <th>Document</th>
        </tr>
        <tr>
          <td>Eco Fuel Systems (India) Limited</td>
          <td>21 Dec 2026</td>
          <td>
            <a href="https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip" title="RHP">
              <img src="/images/pdf.png" alt="PDF Icon" />
            </a>
          </td>
        </tr>
        <tr>
          <td>Harit Industries Limited</td>
          <td>21 Dec 2026</td>
          <td>
            <a href="https://www.bsesme.com/downloads/ipo/HARITIND_DRHP.pdf" title="DRHP">
              <img src="/images/pdf.png" alt="PDF" />
            </a>
          </td>
        </tr>
        <tr>
          <td>Bad Zip Co Limited</td>
          <td>21 Dec 2026</td>
          <td>
            <a href="https://www.bseindia.com/other-folder/RHP_BAD.zip" title="RHP">PDF</a>
          </td>
        </tr>
      </table>
    </body></html>
  `;

  it("parses .zip and .pdf rows, skips disallowed .zip path, and matches SME items with docFormat", () => {
    const parsed = parseBseSmeDocumentTableHtml(sampleHtml);
    expect(parsed).toHaveLength(2);

    expect(parsed[0]).toMatchObject({
      companyName: "Eco Fuel Systems (India) Limited",
      documentType: "rhpUrl",
      docFormat: "zip",
      url: "https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip"
    });
    expect(parsed[1]).toMatchObject({
      companyName: "Harit Industries Limited",
      documentType: "drhpUrl",
      docFormat: "pdf",
      url: "https://www.bsesme.com/downloads/ipo/HARITIND_DRHP.pdf"
    });

    const items = [
      makeSmeItem({ id: "eco-fuel-sme", companyName: "Eco Fuel Systems" }),
      makeSmeItem({ id: "harit-sme", companyName: "Harit Industries Limited" }),
      makeSmeItem({
        id: "listed-sme",
        companyName: "Already Listed SME",
        status: "LISTED",
        listingDate: "10 Dec 2026"
      })
    ];

    const applied = applyBseSmeDocumentsToBundle(items, parsed, NOW_MS);
    expect(applied.matchedIds).toEqual(["eco-fuel-sme", "harit-sme"]);

    const ecoFuel = applied.items.find((i) => i.id === "eco-fuel-sme")!;
    expect(ecoFuel.rhpUrl).toBe("https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip");
    expect(ecoFuel.docFormat).toBe("zip");
    expect(ecoFuel.documentsSource).toBe("BSE");
    expect(ecoFuel.documentsUpdatedAtMs).toBe(NOW_MS);

    const harit = applied.items.find((i) => i.id === "harit-sme")!;
    expect(harit.drhpUrl).toBe("https://www.bsesme.com/downloads/ipo/HARITIND_DRHP.pdf");
    expect(harit.docFormat).toBe("pdf");
    expect(harit.documentsSource).toBe("BSE");
  });

  it("does not overwrite existing document URLs when already set", () => {
    const existingUrl = "https://www.sebi.gov.in/filings/public-issues/dec-2026/eco-fuel-rhp.html";
    const items = [
      makeSmeItem({
        id: "eco-fuel-sme",
        companyName: "Eco Fuel Systems (India) Limited",
        rhpUrl: existingUrl,
        documentsSource: "SEBI"
      })
    ];
    const docs = parseBseSmeDocumentTableHtml(sampleHtml);
    const applied = applyBseSmeDocumentsToBundle(items, docs, NOW_MS);

    expect(applied.matchedIds).toEqual([]);
    expect(applied.items[0].rhpUrl).toBe(existingUrl);
    expect(applied.items[0].documentsSource).toBe("SEBI");
    expect(applied.items[0].docFormat).toBeUndefined();
  });
});

describe("fetchBseSmeDocuments bot-blocked handling & syncRunner resilience", () => {
  it.each([
    ["HTTP 403", { ok: false, status: 403, body: "Access Denied - Reference #18.abc", contentType: "text/html" }],
    ["HTTP 429", { ok: false, status: 429, body: "Too Many Requests", contentType: "text/plain" }],
    [
      "challenge page",
      {
        ok: true,
        status: 200,
        body: "<html><title>Just a moment...</title><body>Checking your browser before accessing</body></html>",
        contentType: "text/html"
      }
    ],
    ["empty table", { ok: true, status: 200, body: "<html><body><table><tr><th>Company</th></tr></table></body></html>", contentType: "text/html" }]
  ] as Array<[string, HttpResponseResult]>)(
    "treats %s as bot-blocked, logs bse_sme_documents {ok:false, status, first200chars}, and never throws",
    async (_label, response) => {
      const logs: string[] = [];
      const seenOptions: Array<HttpFetchOptions | undefined> = [];
      const client: BseTextFetcher = {
        async fetchText(_url, options) {
          seenOptions.push(options);
          return response;
        }
      };

      const res = await fetchBseSmeDocuments(client, (line) => logs.push(line));
      expect(res.ok).toBe(false);
      expect(res.documents).toEqual([]);
      expect(seenOptions[0]?.headers).toBeUndefined(); // No header spoofing
      expect(seenOptions[0]?.skipRetryOnAuthError).toBe(true);

      const events = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(events).toEqual([
        {
          event: "bse_sme_documents",
          ok: false,
          status: response.status,
          first200chars: response.body.slice(0, 200)
        }
      ]);
    }
  );

  it("logs error code/message (first 120 chars) on status 0 fetch failures", async () => {
    const thrownLogs: string[] = [];
    const thrownErr = Object.assign(new Error(`fetch failed ${"x".repeat(150)}`), {
      code: "ENOTFOUND"
    });
    const throwingClient: BseTextFetcher = {
      async fetchText() {
        throw thrownErr;
      }
    };
    const thrownRes = await fetchBseSmeDocuments(throwingClient, (line) => thrownLogs.push(line));
    expect(thrownRes.ok).toBe(false);
    expect(thrownRes.status).toBe(0);
    const thrownEvent = JSON.parse(thrownLogs[0]) as Record<string, unknown>;
    expect(thrownEvent.event).toBe("bse_sme_documents");
    expect(thrownEvent.ok).toBe(false);
    expect(thrownEvent.status).toBe(0);
    expect(typeof thrownEvent.error).toBe("string");
    expect((thrownEvent.error as string).startsWith("ENOTFOUND:")).toBe(true);
    expect((thrownEvent.error as string).length).toBeLessThanOrEqual(120);

    const returnedLogs: string[] = [];
    const longError = `ECONNRESET socket hang up ${"y".repeat(140)}`;
    const returnedClient: BseTextFetcher = {
      async fetchText() {
        return {
          ok: false,
          status: 0,
          body: "",
          contentType: "",
          error: longError
        };
      }
    };
    const returnedRes = await fetchBseSmeDocuments(returnedClient, (line) => returnedLogs.push(line));
    expect(returnedRes.ok).toBe(false);
    expect(returnedRes.status).toBe(0);
    expect(JSON.parse(returnedLogs[0])).toEqual({
      event: "bse_sme_documents",
      ok: false,
      status: 0,
      first200chars: "",
      error: longError.slice(0, 120)
    });
  });

  it("continues sync pipeline cleanly when BSE returns bot-blocked and saves docFormat when BSE succeeds", async () => {
    const fetchSources = async (): Promise<SourceFetchResult[]> => [
      {
        sourceName: "investorgain_catalog",
        kind: "catalog",
        ok: true,
        ipoRecords: [
          {
            companyName: "Eco Fuel Systems (India) Limited",
            boardType: "SME",
            source: "investorgain_catalog",
            openDate: "21 Dec 2026",
            closeDate: "23 Dec 2026",
            allotmentDate: "24 Dec 2026",
            listingDate: "28 Dec 2026",
            priceLow: 95,
            priceHigh: 100,
            lotSize: 1200,
            issueSizeCr: 50
          }
        ],
        subscriptionRecords: []
      }
    ];

    const storeBlocked = createMemoryStore();
    const blockedSummary = await runSyncPipeline({
      store: storeBlocked,
      runMode: "catalog",
      nowMs: NOW_MS,
      fetchSources,
      fetchBseSmeDocuments: async () => ({
        ok: false,
        status: 403,
        documents: [],
        first200chars: "Access Denied",
        reason: "bot_blocked"
      }),
      log: () => {}
    });
    expect(blockedSummary.wroteBundle).toBe(true);
    expect(blockedSummary.ipoCount).toBe(1);

    const storeOk = createMemoryStore();
    const zipUrl = "https://www.bseindia.com/downloads/ipo/RHPANDGID_171220262003.zip";
    await runSyncPipeline({
      store: storeOk,
      runMode: "catalog",
      nowMs: NOW_MS,
      fetchSources,
      fetchBseSmeDocuments: async () => ({
        ok: true,
        status: 200,
        documents: parseBseSmeDocumentTableHtml(
          `<table><tr><th>Company Name</th><th>Doc</th></tr><tr><td>Eco Fuel Systems (India) Limited</td><td><a href="${zipUrl}" title="RHP">PDF</a></td></tr></table>`
        )
      }),
      log: () => {}
    });

    const saved = storeOk.savedBundle!.ipos[0];
    expect(saved.rhpUrl).toBe(zipUrl);
    expect(saved.docFormat).toBe("zip");
    expect(saved.documentsSource).toBe("BSE");
  });
});
