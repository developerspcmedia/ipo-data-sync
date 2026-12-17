import { describe, expect, it } from "vitest";
import type { SyncStore } from "../src/firestore.js";
import {
  applyRegistrarOverrides,
  canonicalizeOverridesOnLoad,
  mergeIpoCatalog
} from "../src/merge.js";
import { canonicalComparisonName } from "../src/normalize.js";
import { parseHtmlCatalogTables } from "../src/parsers/htmlTables.js";
import {
  DEFAULT_REGISTRAR_OVERRIDES_PATH,
  detectRegistrar,
  isBlockedRegistrarUrl,
  loadRegistrarOverridesFromFile,
  parseRegistrarOverrides,
  REGISTRAR_MAP,
  REGISTRARS,
  registrarByName,
  registrarFromUrl
} from "../src/registrars.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type {
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoLiveMetaDoc,
  IpoOverrideRecord,
  RawIpoRecord
} from "../src/types.js";

const NOW_MS = Date.parse("2026-11-26T05:00:00Z"); // 10:30 AM IST

class InMemoryOverrideStore implements SyncStore {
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
    this.bundle = { ...structuredClone(doc), updatedAt: "SERVER_TS" };
  }

  async writeMeta(doc: Omit<IpoLiveMetaDoc, "updatedAt">): Promise<void> {
    this.meta = {
      ...(this.meta ?? {}),
      ...structuredClone(doc),
      updatedAt: "SERVER_TS"
    } as IpoLiveMetaDoc;
  }
}

describe("Registrar map, detectRegistrar, and registrarFromUrl", () => {
  it("contains all 9 Indian IPO registrars with exact portal URLs", () => {
    expect(REGISTRARS.map((r) => [r.name, r.portalUrl])).toEqual([
      ["Link Intime (MUFG)", "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"],
      ["KFin Technologies", "https://ipostatus.kfintech.com/"],
      ["Bigshare Services", "https://www.bigshareonline.com/ipo_Allotment.html"],
      ["Skyline Financial Services Private Limited", "https://www.skylinerta.com/ipo.php"],
      ["Maashitla Securities", "https://maashitla.com/allotment-status/public-issues"],
      ["Cameo Corporate Services Limited", "https://ipo.cameoindia.com/"],
      ["Purva Sharegistry", "https://www.purvashare.com/investor-service/ipo-query"],
      ["MAS Services", "https://www.masserv.com/ipoallotment.asp"],
      [
        "Integrated Registry Management Services",
        "https://www.integratedregistry.in/RegistrarsToSTA.aspx?OD=1"
      ]
    ]);
  });

  it("ensures every portalUrl is https and its host is not chittorgarh, investorgain, or ipowatch", () => {
    expect(REGISTRARS.length).toBeGreaterThan(0);
    for (const entry of REGISTRARS) {
      const parsed = new URL(entry.portalUrl);
      expect(parsed.protocol).toBe("https:");
      const host = parsed.hostname.toLowerCase();
      expect(host).not.toContain("chittorgarh");
      expect(host).not.toContain("investorgain");
      expect(host).not.toContain("ipowatch");
      expect(isBlockedRegistrarUrl(entry.portalUrl)).toBe(false);
    }
  });

  it('detectRegistrar finds "Link Intime" and "MUFG" text case-insensitively on word boundaries', () => {
    const fromLinkIntime = detectRegistrar("Registrar: Link Intime India Pvt. Ltd.");
    expect(fromLinkIntime).not.toBeNull();
    expect(fromLinkIntime?.name).toBe("Link Intime (MUFG)");
    expect(fromLinkIntime?.portalUrl).toBe(
      "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"
    );

    const fromMufg = detectRegistrar("MUFG Intime India Private Limited");
    expect(fromMufg).not.toBeNull();
    expect(fromMufg?.name).toBe("Link Intime (MUFG)");
    expect(fromMufg?.portalUrl).toBe(
      "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"
    );

    const fromDomainAlias = detectRegistrar("Check status on in.mpms.mufg portal");
    expect(fromDomainAlias?.name).toBe("Link Intime (MUFG)");

    // Partial word without word boundary must NOT match
    expect(detectRegistrar("AMUFG Holdings Ltd")).toBeNull();
    expect(detectRegistrar("KFinancials Corp")).toBeNull();
  });

  it("detectRegistrar returns null for a company name alone", () => {
    expect(detectRegistrar("Acme Solar Holdings Limited")).toBeNull();
    expect(detectRegistrar("Tata Technologies Ltd")).toBeNull();
    expect(detectRegistrar("Skyline Builders & Developers Ltd")).toBeNull();
    expect(detectRegistrar("Purva Housing Finance Ltd")).toBeNull();
    expect(detectRegistrar("")).toBeNull();
  });

  it("registrarFromUrl matches exact portalUrl host and rejects unrelated or aggregator URLs", () => {
    expect(
      registrarFromUrl("https://in.mpms.mufg.com/Initial_Offer/public-issues.html")?.name
    ).toBe("Link Intime (MUFG)");
    expect(registrarFromUrl("https://ipostatus.kfintech.com/?ipo=123")?.name).toBe(
      "KFin Technologies"
    );
    expect(registrarFromUrl("https://www.bigshareonline.com/ipo_Allotment.html")?.name).toBe(
      "Bigshare Services"
    );
    expect(registrarFromUrl("https://www.skylinerta.com/ipo.php")?.name).toBe(
      "Skyline Financial Services Private Limited"
    );
    expect(registrarFromUrl("https://maashitla.com/allotment-status/public-issues")?.name).toBe(
      "Maashitla Securities"
    );
    expect(registrarFromUrl("https://ipo.cameoindia.com/")?.name).toBe(
      "Cameo Corporate Services Limited"
    );
    expect(registrarFromUrl("https://www.purvashare.com/investor-service/ipo-query")?.name).toBe(
      "Purva Sharegistry"
    );
    expect(registrarFromUrl("https://www.masserv.com/ipoallotment.asp")?.name).toBe("MAS Services");
    expect(
      registrarFromUrl("https://www.integratedregistry.in/RegistrarsToSTA.aspx?OD=1")?.name
    ).toBe("Integrated Registry Management Services");
    expect(detectRegistrar("Registrar: Integrated Registry Management Services Pvt Ltd")?.name).toBe(
      "Integrated Registry Management Services"
    );

    // Non-matching host / aggregator URLs / invalid URLs return null
    expect(registrarFromUrl("https://ris.kfintech.com/")).toBeNull();
    expect(registrarFromUrl("https://www.chittorgarh.com/registrar/link-intime/")).toBeNull();
    expect(registrarFromUrl("https://www.investorgain.com/ipo/acme/")).toBeNull();
    expect(registrarFromUrl("https://ipowatch.in/acme-ipo/")).toBeNull();
    expect(registrarFromUrl("not-a-url")).toBeNull();
  });

  it("detectRegistrar resolves Cameo and Skyline names and all required aliases", () => {
    for (const cameoText of [
      "Cameo Corporate Services Limited",
      "Cameo Corporate Services",
      "Cameo Corporate",
      "Registrar: Cameo Corporate Services Ltd"
    ]) {
      const resolved = detectRegistrar(cameoText);
      expect(resolved?.name).toBe("Cameo Corporate Services Limited");
      expect(resolved?.portalUrl).toBe("https://ipo.cameoindia.com/");
    }

    for (const skylineText of [
      "Skyline Financial Services Private Limited",
      "Skyline Financial Services",
      "Skyline Financial Services Pvt. Ltd.",
      "Registrar: Skyline Financial Services Pvt. Ltd."
    ]) {
      const resolved = detectRegistrar(skylineText);
      expect(resolved?.name).toBe("Skyline Financial Services Private Limited");
      expect(resolved?.portalUrl).toBe("https://www.skylinerta.com/ipo.php");
    }
  });

  it("isBlockedRegistrarUrl blocks chittorgarh.com, investorgain.com, and ipowatch.in", () => {
    expect(isBlockedRegistrarUrl("https://www.chittorgarh.com/ipo/test/")).toBe(true);
    expect(isBlockedRegistrarUrl("https://chittorgarh.com/registrar/1")).toBe(true);
    expect(isBlockedRegistrarUrl("https://www.investorgain.com/report/331/")).toBe(true);
    expect(isBlockedRegistrarUrl("https://ipowatch.in/upcoming-ipo-list/")).toBe(true);
    expect(isBlockedRegistrarUrl("https://in.mpms.mufg.com/Initial_Offer/public-issues.html")).toBe(
      false
    );
  });
});

describe("Registrar merge, ipo_overrides precedence, blocked URLs, and registrar_summary logging", () => {
  it("never writes a chittorgarh, investorgain, or ipowatch URL as registrarUrl", () => {
    const html = `
      <table>
        <thead>
          <tr>
            <th>Company Name</th>
            <th>IPO Dates</th>
            <th>Price Band</th>
            <th>Lot Size</th>
            <th>Registrar</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Acme Solar Ltd</td>
            <td>25-27 Nov 2026</td>
            <td>₹100 - ₹110</td>
            <td>100</td>
            <td><a href="https://www.chittorgarh.com/registrar/unknown-reg/99/">Unknown Local Registrar</a></td>
          </tr>
        </tbody>
      </table>
    `;
    const parsed = parseHtmlCatalogTables(html, "generic_catalog", "MAINBOARD", NOW_MS);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].registrarUrl).toBeUndefined();

    // Even if a RawIpoRecord directly carries a chittorgarh/investorgain/ipowatch registrarUrl
    const rawRecords: RawIpoRecord[] = [
      {
        companyName: "Chitto Link Co Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        priceLow: 100,
        priceHigh: 110,
        lotSize: 100,
        registrarName: "MUFG Intime India Pvt Ltd",
        registrarUrl: "https://www.chittorgarh.com/registrar/link-intime/"
      },
      {
        companyName: "Blocked Only Co Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        priceLow: 200,
        priceHigh: 210,
        lotSize: 70,
        registrarName: "Some Unknown Agent",
        registrarUrl: "https://www.chittorgarh.com/registrar/something/"
      },
      {
        companyName: "InvestorGain Url Co Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        priceLow: 300,
        priceHigh: 310,
        lotSize: 45,
        registrarUrl: "https://www.investorgain.com/ipo/123/"
      },
      {
        companyName: "IpoWatch Url Co Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        priceLow: 150,
        priceHigh: 160,
        lotSize: 90,
        registrarUrl: "https://ipowatch.in/some-ipo/"
      }
    ];

    const merged = mergeIpoCatalog([], rawRecords, [], NOW_MS);
    const chittoLink = merged.find((i) => i.companyName === "Chitto Link Co Ltd")!;
    // Name detected MUFG -> writes canonical map pair (NOT chittorgarh URL!)
    expect(chittoLink.registrarName).toBe("Link Intime (MUFG)");
    expect(chittoLink.registrarUrl).toBe(
      "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"
    );

    for (const company of ["Blocked Only Co Ltd", "InvestorGain Url Co Ltd", "IpoWatch Url Co Ltd"]) {
      const item = merged.find((i) => i.companyName === company)!;
      expect(item.registrarName).toBe("");
      expect(item.registrarUrl).toBe("");
    }
  });

  it("writes registrarName and registrarUrl as empty when no registrar is detected and never guesses from company name", () => {
    const rawRecords: RawIpoRecord[] = [
      {
        // Even if the company name contains a word like "Link Intime" or "MUFG", never guess from companyName!
        companyName: "MUFG Partner Logistics Ltd",
        boardType: "MAINBOARD",
        source: "nse_current",
        isAuthoritative: true,
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        priceLow: 100,
        priceHigh: 110,
        lotSize: 100
      }
    ];

    const merged = mergeIpoCatalog([], rawRecords, [], NOW_MS);
    expect(merged).toHaveLength(1);
    expect(merged[0].registrarName).toBe("");
    expect(merged[0].registrarUrl).toBe("");
  });

  it("keeps an admin-set registrarUrl from ipo_overrides when detection is empty (overrides always win)", async () => {
    const store = new InMemoryOverrideStore();
    store.overrides = [
      {
        id: "acme-solar-mainboard",
        targetIpoId: "acme-solar-mainboard",
        normalizedKey: "acme solar",
        companyName: "Acme Solar Ltd",
        published: true,
        registrarName: "Cameo Corporate Services Limited",
        registrarUrl: "https://ipo.cameoindia.com/"
      },
      {
        id: "admin-custom-url",
        targetIpoId: "beta-tech-mainboard",
        normalizedKey: "beta tech",
        companyName: "Beta Tech Ltd",
        published: true,
        registrarUrl: "https://www.purvashare.com/investor-service/ipo-query"
      }
    ];

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Acme Solar Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 275,
              priceHigh: 289,
              lotSize: 51
              // No registrar detected!
            },
            {
              companyName: "Beta Tech Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100,
              // Even if source mentions Link Intime, admin override must win!
              registrarName: "Link Intime India Pvt Ltd"
            },
            {
              companyName: "Gamma Infra Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 150,
              priceHigh: 160,
              lotSize: 80
              // No registrar and no override
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const written = store.bundle?.ipos ?? [];
    const acme = written.find((i) => i.companyName === "Acme Solar Ltd")!;
    expect(acme.registrarName).toBe("Cameo Corporate Services Limited");
    expect(acme.registrarUrl).toBe("https://ipo.cameoindia.com/");

    const beta = written.find((i) => i.companyName === "Beta Tech Ltd")!;
    expect(beta.registrarUrl).toBe("https://www.purvashare.com/investor-service/ipo-query");
    expect(beta.registrarName).toBe("Purva Sharegistry");

    const gamma = written.find((i) => i.companyName === "Gamma Infra Ltd")!;
    expect(gamma.registrarName).toBe("");
    expect(gamma.registrarUrl).toBe("");

    // Verify ONE registrar_summary event was logged with accurate counts & missing company names
    const regSummaries = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((obj): obj is Record<string, unknown> => obj?.event === "registrar_summary");

    expect(regSummaries).toHaveLength(1);
    expect(regSummaries[0]).toEqual({
      event: "registrar_summary",
      overridesApplied: 2,
      resolvedCount: 2,
      missingCompanies: ["Gamma Infra Ltd"]
    });
  });

  it("caps registrar_summary missingCompanies at 30 entries and never writes blocked override URLs", async () => {
    const blockedOverrideItems: IpoBundleItem[] = [
      {
        id: "blocked-ov-mainboard",
        companyName: "Blocked Ov Ltd",
        normalizedKey: "blocked ov",
        boardType: "MAINBOARD",
        status: "LIVE",
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        allotmentDate: "",
        listingDate: "",
        priceLow: 100,
        priceHigh: 110,
        lotSize: 100,
        issueSizeCr: 100,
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
        sources: ["nse_current"]
      }
    ];

    const out = applyRegistrarOverrides(blockedOverrideItems, [
      {
        id: "blocked-ov-mainboard",
        targetIpoId: "blocked-ov-mainboard",
        registrarUrl: "https://www.chittorgarh.com/registrar/bad/"
      }
    ]);
    expect(out[0].registrarUrl).toBe("");

    // Verify registrar_summary caps missingCompanies at 30 when >30 IPOs lack a registrar
    const store = new InMemoryOverrideStore();
    const logs: string[] = [];
    const manyRecords: RawIpoRecord[] = Array.from({ length: 35 }, (_, idx) => ({
      companyName: `Missing Reg Company ${String(idx + 1).padStart(2, "0")} Ltd`,
      boardType: "MAINBOARD" as const,
      source: "nse_current",
      isAuthoritative: true,
      openDate: "25 Nov 2026",
      closeDate: "27 Nov 2026",
      priceLow: 100,
      priceHigh: 110,
      lotSize: 100
    }));

    await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      maxIposActive: 40,
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: manyRecords,
          subscriptionRecords: []
        }
      ]
    });

    const regSummaries = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((obj): obj is Record<string, unknown> => obj?.event === "registrar_summary");

    expect(regSummaries).toHaveLength(1);
    expect(regSummaries[0].overridesApplied).toBe(0);
    expect(regSummaries[0].resolvedCount).toBe(0);
    expect(Array.isArray(regSummaries[0].missingCompanies)).toBe(true);
    expect((regSummaries[0].missingCompanies as string[]).length).toBe(30);
  });

  it('canonicalizes human company name override keys on load so "Foodlink F&B Holdings" matches "Foodlink F&B Holdings (India) Limited"', async () => {
    expect(canonicalComparisonName("Foodlink F&B Holdings")).toBe(
      canonicalComparisonName("Foodlink F&B Holdings (India) Limited")
    );

    const humanKeyOverride: IpoOverrideRecord = {
      id: "Foodlink F&B Holdings",
      published: true,
      registrarName: "KFin Technologies",
      registrarUrl: "https://ipostatus.kfintech.com/"
    };

    const canonicalized = canonicalizeOverridesOnLoad([humanKeyOverride]);
    expect(canonicalized[0].canonicalKey).toBe(
      canonicalComparisonName("Foodlink F&B Holdings (India) Limited")
    );

    const directItems: IpoBundleItem[] = [
      {
        id: "foodlink-fb-holdings-india-mainboard",
        companyName: "Foodlink F&B Holdings (India) Limited",
        normalizedKey: "foodlink fb holdings india",
        boardType: "MAINBOARD",
        status: "LIVE",
        openDate: "25 Nov 2026",
        closeDate: "27 Nov 2026",
        allotmentDate: "",
        listingDate: "",
        priceLow: 100,
        priceHigh: 110,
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
        sources: ["nse_current"]
      }
    ];

    const overridden = applyRegistrarOverrides(directItems, [humanKeyOverride]);
    expect(overridden[0].registrarName).toBe("KFin Technologies");
    expect(overridden[0].registrarUrl).toBe("https://ipostatus.kfintech.com/");

    // End-to-end through runSyncPipeline when override key is only the human name
    const store = new InMemoryOverrideStore();
    store.overrides = [humanKeyOverride];

    const logs: string[] = [];
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      registrarOverrides: {},
      log: (line) => logs.push(line),
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Foodlink F&B Holdings (India) Limited",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const foodlink = store.bundle?.ipos.find(
      (i) => i.companyName === "Foodlink F&B Holdings (India) Limited"
    );
    expect(foodlink).toBeDefined();
    expect(foodlink?.registrarName).toBe("KFin Technologies");
    expect(foodlink?.registrarUrl).toBe("https://ipostatus.kfintech.com/");

    const regSummary = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((obj) => obj?.event === "registrar_summary");
    expect(regSummary).toEqual({
      event: "registrar_summary",
      overridesApplied: 1,
      resolvedCount: 1,
      missingCompanies: []
    });
  });
});

describe("registrars/overrides.json file overrides", () => {
  it("loads registrars/overrides.json from repo root cleanly and exposes REGISTRAR_MAP keys", () => {
    const loaded = loadRegistrarOverridesFromFile(DEFAULT_REGISTRAR_OVERRIDES_PATH);
    expect(loaded.byCanonicalName).toBeInstanceOf(Map);
    expect(loaded.unknownEntries).toEqual([]);

    expect(Object.keys(REGISTRAR_MAP)).toEqual([
      "Link Intime (MUFG)",
      "KFin Technologies",
      "Bigshare Services",
      "Skyline Financial Services Private Limited",
      "Maashitla Securities",
      "Cameo Corporate Services Limited",
      "Purva Sharegistry",
      "MAS Services",
      "Integrated Registry Management Services"
    ]);
    expect(registrarByName("Link Intime (MUFG)")?.portalUrl).toBe(
      "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"
    );
    expect(registrarByName("Unknown Registrar")).toBeNull();
    expect(registrarByName("toString")).toBeNull();
  });

  it("resolves Alps Digital Devices to Cameo and Ecofuel Systems India to Skyline via registrars/overrides.json", async () => {
    const store = new InMemoryOverrideStore();
    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: () => {},
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Alps Digital Devices Limited",
              boardType: "SME",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 1000
            },
            {
              companyName: "Ecofuel Systems India Limited",
              boardType: "SME",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 90,
              priceHigh: 95,
              lotSize: 1200
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const alps = store.bundle?.ipos.find((i) => i.companyName.startsWith("Alps Digital Devices"))!;
    expect(alps.registrarName).toBe("Cameo Corporate Services Limited");
    expect(alps.registrarUrl).toBe("https://ipo.cameoindia.com/");

    const ecofuel = store.bundle?.ipos.find((i) =>
      i.companyName.startsWith("Ecofuel Systems India")
    )!;
    expect(ecofuel.registrarName).toBe("Skyline Financial Services Private Limited");
    expect(ecofuel.registrarUrl).toBe("https://www.skylinerta.com/ipo.php");
  });

  it('matches "Foodlink F&B Holdings" override to "Foodlink F&B Holdings (India) Limited", beats text detection, skips+logs unknown registrar keys, and leaves unmatched IPOs empty', async () => {
    const store = new InMemoryOverrideStore();
    const logs: string[] = [];

    const summary = await runSyncPipeline({
      store,
      runMode: "catalog",
      nowMs: NOW_MS,
      log: (line) => logs.push(line),
      registrarOverrides: {
        // Human company name must canonicalize to match "Foodlink F&B Holdings (India) Limited"
        "Foodlink F&B Holdings": { registrar: "Link Intime (MUFG)" },
        // Override must beat text detection ("Link Intime India Pvt Ltd")
        "Override Beats Text": { registrar: "KFin Technologies" },
        // Unknown registrar key must be skipped and logged as registrarOverrideUnknown
        "Bad Override Corp": { registrar: "Not In Registrar Map Ltd" },
        // Non-map raw URL as registrar value must also be rejected and logged
        "Bad Url Override": { registrar: "https://example.com/custom-registrar" }
      },
      fetchSources: async () => [
        {
          sourceName: "nse_current",
          kind: "catalog",
          ok: true,
          ipoRecords: [
            {
              companyName: "Foodlink F&B Holdings (India) Limited",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 100,
              priceHigh: 110,
              lotSize: 100
              // No text detection
            },
            {
              companyName: "Override Beats Text (India) Pvt. Ltd. IPO",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 200,
              priceHigh: 210,
              lotSize: 70,
              // Source text names Link Intime, but override pins KFin Technologies
              registrarName: "Link Intime India Pvt Ltd",
              registrarUrl: "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"
            },
            {
              companyName: "Bad Override Corp Limited",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 120,
              priceHigh: 130,
              lotSize: 100
            },
            {
              companyName: "Bad Url Override SME Ltd",
              boardType: "SME",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 80,
              priceHigh: 85,
              lotSize: 1600
            },
            {
              companyName: "No Match Company Ltd",
              boardType: "MAINBOARD",
              source: "nse_current",
              isAuthoritative: true,
              openDate: "25 Nov 2026",
              closeDate: "27 Nov 2026",
              priceLow: 150,
              priceHigh: 160,
              lotSize: 90
            }
          ],
          subscriptionRecords: []
        }
      ]
    });

    expect(summary.wroteBundle).toBe(true);
    const ipos = store.bundle?.ipos ?? [];

    // 1. Human name override matches "Foodlink F&B Holdings (India) Limited"
    const foodlink = ipos.find((i) => i.companyName === "Foodlink F&B Holdings (India) Limited")!;
    expect(foodlink.registrarName).toBe("Link Intime (MUFG)");
    expect(foodlink.registrarUrl).toBe("https://in.mpms.mufg.com/Initial_Offer/public-issues.html");

    // 2. Override beats text detection
    const beatsText = ipos.find((i) => i.companyName.startsWith("Override Beats Text"))!;
    expect(beatsText).toBeDefined();
    expect(beatsText.registrarName).toBe("KFin Technologies");
    expect(beatsText.registrarUrl).toBe("https://ipostatus.kfintech.com/");

    // 3. Unknown registrar keys are skipped (never write non-map URLs)
    const badOverride = ipos.find((i) => i.companyName === "Bad Override Corp Limited")!;
    expect(badOverride).toBeDefined();
    expect(badOverride.registrarName).toBe("");
    expect(badOverride.registrarUrl).toBe("");

    const badUrlOverride = ipos.find((i) => i.companyName.startsWith("Bad Url Override"))!;
    expect(badUrlOverride).toBeDefined();
    expect(badUrlOverride.registrarName).toBe("");
    expect(badUrlOverride.registrarUrl).toBe("");

    // 4. Company with no override and no text match gets empty registrar
    const noMatch = ipos.find((i) => i.companyName === "No Match Company Ltd")!;
    expect(noMatch).toBeDefined();
    expect(noMatch.registrarName).toBe("");
    expect(noMatch.registrarUrl).toBe("");

    // Verify parsed log events
    const parsedLogs = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((obj): obj is Record<string, unknown> => obj !== null);

    // Unknown registrar values logged with registrarOverrideUnknown
    const unknownEvents = parsedLogs.filter((e) => e.event === "registrarOverrideUnknown");
    expect(unknownEvents).toEqual([
      {
        event: "registrarOverrideUnknown",
        companyKey: "Bad Override Corp",
        value: "Not In Registrar Map Ltd"
      },
      {
        event: "registrarOverrideUnknown",
        companyKey: "Bad Url Override",
        value: "https://example.com/custom-registrar"
      }
    ]);

    // ONE registrar_summary event per run with overridesApplied, resolvedCount, and missingCompanies
    const regSummaries = parsedLogs.filter((e) => e.event === "registrar_summary");
    expect(regSummaries).toHaveLength(1);
    expect(regSummaries[0]).toEqual({
      event: "registrar_summary",
      overridesApplied: 2,
      resolvedCount: 2,
      missingCompanies: [
        badOverride.companyName,
        badUrlOverride.companyName,
        noMatch.companyName
      ]
    });
  });

  it("parseRegistrarOverrides skips unknown values and never resolves non-map URLs in applyRegistrarOverrides", () => {
    const logged: string[] = [];
    const parsed = parseRegistrarOverrides(
      {
        "Foodlink F&B Holdings": { registrar: "Bigshare Services" },
        "Unknown Co": { registrar: "Fake Registrar" }
      },
      (line) => logged.push(line)
    );

    expect(parsed.byCanonicalName.size).toBe(1);
    expect(
      parsed.byCanonicalName.get(canonicalComparisonName("Foodlink F&B Holdings (India) Limited"))
        ?.name
    ).toBe("Bigshare Services");
    expect(parsed.unknownEntries).toEqual([
      { companyKey: "Unknown Co", value: "Fake Registrar" }
    ]);
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0])).toEqual({
      event: "registrarOverrideUnknown",
      companyKey: "Unknown Co",
      value: "Fake Registrar"
    });

    // Even a Firestore override with a non-map URL must never write a URL outside REGISTRAR_MAP
    const out = applyRegistrarOverrides(
      [
        {
          id: "custom-url-mainboard",
          companyName: "Custom Url Ltd",
          normalizedKey: "custom url",
          boardType: "MAINBOARD",
          status: "LIVE",
          openDate: "25 Nov 2026",
          closeDate: "27 Nov 2026",
          allotmentDate: "",
          listingDate: "",
          priceLow: 100,
          priceHigh: 110,
          lotSize: 100,
          issueSizeCr: 100,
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
          sources: ["nse_current"]
        }
      ],
      [
        {
          id: "Custom Url Ltd",
          registrarUrl: "https://not-in-registrar-map.example.com/status"
        }
      ]
    );
    expect(out[0].registrarName).toBe("");
    expect(out[0].registrarUrl).toBe("");
  });
});
