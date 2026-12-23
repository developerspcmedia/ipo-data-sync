import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SyncStore } from "../src/firestore.js";
import {
  applyLogoOverridesToBundle,
  loadLogoOverridesFromFile,
  parseLogoOverrides,
  validateLogoDomain,
  validateLogoUrl
} from "../src/logoOverrides.js";
import { applyListedLiteRecords, isListedLiteItemShape } from "../src/merge.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  RawIpoRecord,
  RawSubscriptionRecord,
  SourceFetchResult
} from "../src/types.js";

const NOW_MS = Date.parse("2026-12-10T07:00:00Z"); // Thursday 12:30 IST (inside sub window)

function makeItem(
  overrides: Partial<IpoBundleItem> & { id: string; companyName: string }
): IpoBundleItem {
  return {
    normalizedKey: overrides.companyName.toLowerCase(),
    boardType: "MAINBOARD",
    status: "LIVE",
    openDate: "09 Dec 2026",
    closeDate: "11 Dec 2026",
    allotmentDate: "12 Dec 2026",
    listingDate: "15 Dec 2026",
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
    sources: ["nse_ipo_list"],
    lastSeenAtMs: NOW_MS,
    ...overrides
  };
}

function createMemoryStore(
  initialBundle: IpoLiveBundleDoc | null = null,
  initialMeta: IpoLiveMetaDoc | null = null
): SyncStore & {
  savedBundle: IpoLiveBundleDoc | null;
  savedMeta: IpoLiveMetaDoc | null;
} {
  const store = {
    savedBundle: initialBundle,
    savedMeta: initialMeta,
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

describe("logoOverrides validation & resolution", () => {
  it("resolves domain into Google S2 favicon URL and prefers explicit logoUrl", () => {
    const logs: string[] = [];
    const loaded = parseLogoOverrides(
      {
        "Eco Fuel Systems": { domain: "ecofuel.in" },
        "Acme Solar": {
          domain: "acmesolar.in",
          logoUrl: "https://cdn.acmesolar.in/assets/logo.png"
        }
      },
      (line) => logs.push(line)
    );

    expect(loaded.available).toBe(true);
    expect(loaded.rejectedCount).toBe(0);
    expect(logs).toHaveLength(0);
    expect(loaded.byCanonicalKey.get("eco fuel system")?.logoUrl).toBe(
      "https://www.google.com/s2/favicons?domain=ecofuel.in&sz=128"
    );
    expect(loaded.byCanonicalKey.get("acme solar")?.logoUrl).toBe(
      "https://cdn.acmesolar.in/assets/logo.png"
    );
  });

  it("rejects blocked hosts and their subdomains for both logoUrl and domain", () => {
    const blockedHosts = [
      "ipowatch.in",
      "www.ipowatch.in",
      "ipoji.com",
      "cdn.ipoji.com",
      "chittorgarh.com",
      "img.chittorgarh.com",
      "investorgain.com",
      "www.investorgain.com"
    ];

    for (const host of blockedHosts) {
      expect(validateLogoUrl(`https://${host}/logo.png`)).toEqual({
        ok: false,
        reason: "blocked_host"
      });
      expect(validateLogoDomain(host)).toEqual({
        ok: false,
        reason: "blocked_host"
      });
    }

    const logs: string[] = [];
    const loaded = parseLogoOverrides(
      {
        "Blocked Url Co": { logoUrl: "https://cdn.ipoji.com/img/logo.png" },
        "Blocked Domain Co": { domain: "sub.investorgain.com" }
      },
      (line) => logs.push(line)
    );

    expect(loaded.rejectedCount).toBe(2);
    expect(loaded.byCanonicalKey.size).toBe(0);

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs).toEqual([
      {
        event: "logoUrlRejected",
        companyKey: "Blocked Url Co",
        reason: "blocked_host"
      },
      {
        event: "logoUrlRejected",
        companyKey: "Blocked Domain Co",
        reason: "blocked_host"
      }
    ]);
  });

  it("rejects http://, explicit ports, userinfo, and malformed domains", () => {
    expect(validateLogoUrl("http://ecofuel.in/logo.png")).toEqual({
      ok: false,
      reason: "non_https"
    });
    expect(validateLogoUrl("https://ecofuel.in:8443/logo.png")).toEqual({
      ok: false,
      reason: "custom_port_not_allowed"
    });
    expect(validateLogoUrl("https://ecofuel.in:443/logo.png")).toEqual({
      ok: false,
      reason: "custom_port_not_allowed"
    });
    expect(validateLogoUrl("https://user:pass@ecofuel.in/logo.png")).toEqual({
      ok: false,
      reason: "userinfo_not_allowed"
    });

    expect(validateLogoDomain("https://ecofuel.in")).toEqual({
      ok: false,
      reason: "invalid_domain"
    });
    expect(validateLogoDomain("ecofuel.in/logo")).toEqual({
      ok: false,
      reason: "invalid_domain"
    });
    expect(validateLogoDomain("eco fuel.in")).toEqual({
      ok: false,
      reason: "invalid_domain"
    });

    const logs: string[] = [];
    const loaded = parseLogoOverrides(
      {
        "Http Co": { logoUrl: "http://example.com/logo.png" },
        "Bad Domain Co": { domain: "https://example.com/path" }
      },
      (line) => logs.push(line)
    );
    expect(loaded.rejectedCount).toBe(2);
    expect(logs.map((l) => JSON.parse(l).event)).toEqual([
      "logoUrlRejected",
      "logoUrlRejected"
    ]);
  });

  it("matches override keys using canonicalComparisonName and handles missing file cleanly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "logo-overrides-test-"));
    const missingFile = path.join(tmpDir, "missing.json");

    const missing = loadLogoOverridesFromFile(missingFile);
    expect(missing.available).toBe(false);
    expect(missing.byCanonicalKey.size).toBe(0);
    expect(missing.rejectedCount).toBe(0);

    const overrides = parseLogoOverrides({
      "Eco Fuel Systems (India) Limited": { domain: "ecofuel.in" }
    });

    const activeItem = makeItem({
      id: "eco-fuel-systems-sme",
      companyName: "Eco Fuel Systems",
      boardType: "SME"
    });
    const recentListedItem = makeItem({
      id: "listed-recent-mainboard",
      companyName: "Eco Fuel Systems Limited",
      status: "LISTED",
      openDate: "01 Dec 2026",
      closeDate: "03 Dec 2026",
      listingDate: "05 Dec 2026", // 5 days ago -> within 14d
      logoUrl: "https://old.example.com/logo.png"
    });
    const oldListedItem = makeItem({
      id: "listed-old-mainboard",
      companyName: "Eco Fuel Systems Ltd",
      status: "LISTED",
      openDate: "01 Nov 2026",
      closeDate: "03 Nov 2026",
      listingDate: "10 Nov 2026", // 30 days ago -> outside 14d
      logoUrl: "https://stale.example.com/logo.png"
    });

    const result = applyLogoOverridesToBundle(
      [activeItem, recentListedItem, oldListedItem],
      overrides,
      NOW_MS
    );

    expect(result.appliedIds).toEqual(["eco-fuel-systems-sme", "listed-recent-mainboard"]);
    expect(result.items[0].logoUrl).toBe(
      "https://www.google.com/s2/favicons?domain=ecofuel.in&sz=128"
    );
    expect(result.items[1].logoUrl).toBe(
      "https://www.google.com/s2/favicons?domain=ecofuel.in&sz=128"
    );
    expect(result.items[2].logoUrl).toBeUndefined();
    const liteItems = applyListedLiteRecords(result.items, NOW_MS).items;
    expect(isListedLiteItemShape(liteItems[1])).toBe(true);
    expect(liteItems[1].logoUrl).toBe(
      "https://www.google.com/s2/favicons?domain=ecofuel.in&sz=128"
    );
    expect(liteItems[2].logoUrl).toBeUndefined();
  });
});

describe("logoOverrides carry-over & syncRunner integration", () => {
  it("applies logos on catalog run, logs logo_summary, and preserves/overrides logoUrl on subscription run", async () => {
    const initialRecords: RawIpoRecord[] = [
      {
        companyName: "Eco Fuel Systems",
        boardType: "SME",
        openDate: "09 Dec 2026",
        closeDate: "11 Dec 2026",
        listingDate: "15 Dec 2026",
        priceLow: 100,
        priceHigh: 108,
        lotSize: 1200,
        issueSizeCr: 64.83,
        source: "nse_ipo_list"
      },
      {
        companyName: "Missing Logo Tech Ltd",
        boardType: "MAINBOARD",
        openDate: "09 Dec 2026",
        closeDate: "11 Dec 2026",
        listingDate: "15 Dec 2026",
        priceLow: 200,
        priceHigh: 210,
        lotSize: 70,
        issueSizeCr: 400,
        source: "nse_ipo_list"
      },
      {
        companyName: "Recent Listed Co Ltd",
        boardType: "MAINBOARD",
        statusHint: "LISTED",
        openDate: "01 Dec 2026",
        closeDate: "03 Dec 2026",
        listingDate: "05 Dec 2026",
        priceLow: 95,
        priceHigh: 100,
        listingPrice: 120,
        lotSize: 150,
        issueSizeCr: 300,
        source: "nse_ipo_list"
      }
    ];

    const store = createMemoryStore();
    const catalogLogs: string[] = [];

    // 1. Catalog run with overrides (including 1 invalid HTTP entry)
    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      logoOverrides: {
        "Eco Fuel Systems (India) Limited": { domain: "ecofuel.in" },
        "Recent Listed Co Limited": { logoUrl: "https://cdn.recentlisted.com/logo.png" },
        "Rejected Logo Co": { logoUrl: "http://example.com/bad.png" }
      },
      documentOverrides: {},
      registrarOverrides: {},
      log: (line) => catalogLogs.push(line),
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "nse_ipo_list",
          kind: "catalog",
          ok: true,
          ipoRecords: initialRecords,
          subscriptionRecords: []
        }
      ]
    });

    const afterCatalog = store.savedBundle!.ipos;
    const ecoAfterCatalog = afterCatalog.find((i) => i.companyName.includes("Eco Fuel"));
    const missingAfterCatalog = afterCatalog.find((i) => i.companyName.includes("Missing Logo"));
    const listedAfterCatalog = afterCatalog.find((i) => i.companyName.includes("Recent Listed"));

    expect(ecoAfterCatalog?.logoUrl).toBe(
      "https://www.google.com/s2/favicons?domain=ecofuel.in&sz=128"
    );
    expect(missingAfterCatalog?.logoUrl).toBeUndefined();
    expect(listedAfterCatalog?.logoUrl).toBe("https://cdn.recentlisted.com/logo.png");
    expect(isListedLiteItemShape(listedAfterCatalog!)).toBe(true);

    const catalogSummaryLog = catalogLogs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.event === "logo_summary");
    expect(catalogSummaryLog).toEqual({
      event: "logo_summary",
      applied: [ecoAfterCatalog!.id, listedAfterCatalog!.id],
      rejected: 1,
      missingActive: [missingAfterCatalog!.companyName]
    });

    // 2. Subscription run WITHOUT overrides file: existing logoUrl MUST carry over
    const subRecords: RawSubscriptionRecord[] = [
      {
        companyName: "Eco Fuel Systems",
        boardType: "SME",
        qibSubX: 2.5,
        niiSubX: 4.1,
        retailSubX: 6.2,
        totalSubX: 4.5,
        subUpdatedAtMs: NOW_MS + 10 * 60 * 1000,
        source: "investorgain_subscription"
      }
    ];
    const subLogs: string[] = [];

    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: NOW_MS + 10 * 60 * 1000,
      logoOverridesPath: path.join(os.tmpdir(), "nonexistent-logos-overrides.json"),
      documentOverrides: {},
      registrarOverrides: {},
      log: (line) => subLogs.push(line),
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: subRecords
        }
      ]
    });

    const afterSub = store.savedBundle!.ipos;
    const ecoAfterSub = afterSub.find((i) => i.companyName.includes("Eco Fuel"));
    const listedAfterSub = afterSub.find((i) => i.companyName.includes("Recent Listed"));

    expect(ecoAfterSub?.totalSubX).toBe(4.5);
    expect(ecoAfterSub?.logoUrl).toBe(
      "https://www.google.com/s2/favicons?domain=ecofuel.in&sz=128"
    );
    expect(listedAfterSub?.logoUrl).toBe("https://cdn.recentlisted.com/logo.png");

    // 3. Subscription run WITH new override: logos/overrides.json takes precedence over stored logoUrl
    await runSyncPipeline({
      store,
      runMode: "subscription",
      nowMs: NOW_MS + 20 * 60 * 1000,
      logoOverrides: {
        "Eco Fuel Systems": { logoUrl: "https://cdn.ecofuel.in/new-logo.png" }
      },
      documentOverrides: {},
      registrarOverrides: {},
      log: () => {},
      fetchSources: async (): Promise<SourceFetchResult[]> => [
        {
          sourceName: "investorgain_subscription",
          kind: "subscription",
          ok: true,
          ipoRecords: [],
          subscriptionRecords: subRecords
        }
      ]
    });

    const ecoAfterOverrideSub = store.savedBundle!.ipos.find((i) =>
      i.companyName.includes("Eco Fuel")
    );
    expect(ecoAfterOverrideSub?.logoUrl).toBe("https://cdn.ecofuel.in/new-logo.png");
  });
});
