import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { istDateToUtcMs } from "../src/dates.js";
import type { SyncStore } from "../src/firestore.js";
import {
  buildPublicDataPayload,
  formatIsoIst,
  MAX_PUBLIC_DATA_BYTES,
  PUBLIC_DISCLAIMER
} from "../src/publicSite.js";
import { runSyncPipeline } from "../src/syncRunner.js";
import type { IpoBundleItem, IpoLiveBundleDoc, IpoLiveMetaDoc } from "../src/types.js";

const DEC_06_2026_1530_IST = istDateToUtcMs(2026, 12, 6)! + (15 * 60 + 30) * 60 * 1000;

class InMemoryPublicStore implements SyncStore {
  bundle: IpoLiveBundleDoc | null = null;
  meta: IpoLiveMetaDoc | null = null;

  async readBundle(): Promise<IpoLiveBundleDoc | null> {
    return this.bundle ? structuredClone(this.bundle) : null;
  }

  async readMeta(): Promise<IpoLiveMetaDoc | null> {
    return this.meta ? structuredClone(this.meta) : null;
  }

  async writeBundle(doc: Omit<IpoLiveBundleDoc, "updatedAt">): Promise<void> {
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

function collectAllKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectAllKeys(item, out);
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      collectAllKeys(v, out);
    }
  }
  return out;
}

describe("Public GitHub Pages JSON (public/data.json) and static site", () => {
  it("contains no key that includes 'gmp', strips internal/debug fields, writes null band for priceBandIncomplete, and includes disclaimer + sources", async () => {
    const store = new InMemoryPublicStore();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipo-public-site-"));
    const tmpDataJson = path.join(tmpDir, "data.json");

    try {
      const summary = await runSyncPipeline({
        store,
        runMode: "catalog",
        nowMs: DEC_06_2026_1530_IST,
        publicDataPath: tmpDataJson,
        registrarOverrides: {
          "Matangi Rubber": { registrar: "Link Intime (MUFG)" }
        },
        fetchSources: async () => [
          {
            sourceName: "ipowatch_upcoming",
            kind: "catalog",
            ok: true,
            ipoRecords: [
              {
                companyName: "Matangi Rubber",
                boardType: "MAINBOARD",
                source: "ipowatch_upcoming",
                openDate: "05 Dec 2026",
                closeDate: "08 Dec 2026",
                allotmentDate: "09 Dec 2026",
                listingDate: "11 Dec 2026",
                priceLow: 163,
                priceHigh: 172,
                lotSize: 87
              }
            ],
            subscriptionRecords: []
          },
          {
            sourceName: "investorgain_catalog",
            kind: "catalog",
            ok: true,
            ipoRecords: [
              {
                companyName: "Matangi Rubber",
                boardType: "MAINBOARD",
                source: "investorgain_catalog",
                investorgainId: "9901",
                openDate: "05 Dec 2026",
                closeDate: "08 Dec 2026",
                allotmentDate: "09 Dec 2026",
                listingDate: "11 Dec 2026",
                priceHigh: 172,
                lotSize: 87,
                issueSizeCr: 360.76
              },
              {
                companyName: "Single Price Only Corp",
                boardType: "SME",
                source: "investorgain_catalog",
                investorgainId: "9902",
                openDate: "08 Dec 2026",
                closeDate: "10 Dec 2026",
                allotmentDate: "11 Dec 2026",
                listingDate: "15 Dec 2026",
                priceHigh: 180,
                lotSize: 800,
                issueSizeCr: 45.5
              }
            ],
            subscriptionRecords: []
          }
        ]
      });

      expect(summary.wroteBundle).toBe(true);
      expect(fs.existsSync(tmpDataJson)).toBe(true);

      const rawText = fs.readFileSync(tmpDataJson, "utf8");
      expect(Buffer.byteLength(rawText, "utf8")).toBeLessThanOrEqual(MAX_PUBLIC_DATA_BYTES);

      const parsed = JSON.parse(rawText) as Record<string, unknown>;

      // 1. No key anywhere in data.json includes "gmp" (case-insensitive)
      const allKeys = collectAllKeys(parsed);
      expect(allKeys.filter((k) => k.toLowerCase().includes("gmp"))).toEqual([]);

      // 2. Disclaimer, sources, updatedAtIst, lastSuccessAt are present
      expect(parsed.disclaimer).toBe(PUBLIC_DISCLAIMER);
      expect(parsed.updatedAtIst).toBe(formatIsoIst(DEC_06_2026_1530_IST));
      expect(String(parsed.updatedAtIst)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:30$/);
      expect(parsed.lastSuccessAt).toBe(new Date(DEC_06_2026_1530_IST).toISOString());
      expect(parsed.sources).toEqual(["investorgain_catalog", "ipowatch_upcoming"]);

      // 3. Same selection as Firestore bundle
      const publicIpos = parsed.ipos as Array<Record<string, unknown>>;
      expect(publicIpos).toHaveLength(store.bundle!.ipos.length);

      // 4. Only the exact 16 public fields exist on every IPO object (no internal/debug keys)
      const expectedKeys = [
        "allotmentDate",
        "boardType",
        "closeDate",
        "companyName",
        "issueSizeCr",
        "listingDate",
        "lotSize",
        "openDate",
        "priceHigh",
        "priceLow",
        "registrarName",
        "sources",
        "status",
        "subscriptionAsOf",
        "subscriptionSource",
        "totalSubX"
      ];
      for (const ipo of publicIpos) {
        expect(Object.keys(ipo).sort()).toEqual(expectedKeys);
      }

      // 5. Real band item preserves priceLow and priceHigh
      const matangi = publicIpos.find((i) => i.companyName === "Matangi Rubber")!;
      expect(matangi).toBeDefined();
      expect(matangi.priceLow).toBe(163);
      expect(matangi.priceHigh).toBe(172);
      expect(matangi.registrarName).toBe("Link Intime (MUFG)");

      // 6. priceBandIncomplete item has null priceLow and null priceHigh in data.json
      const singleOnly = publicIpos.find((i) => i.companyName === "Single Price Only Corp")!;
      expect(singleOnly).toBeDefined();
      expect(singleOnly.priceLow).toBeNull();
      expect(singleOnly.priceHigh).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("strips any legacy gmp properties/sources, formats subscriptionAsOf in IST, and stays under 500 KB", () => {
    const noisyItem = {
      id: "acme-mainboard",
      companyName: "Acme Energy Ltd",
      normalizedKey: "acme energy",
      boardType: "MAINBOARD",
      status: "LIVE",
      openDate: "05 Dec 2026",
      closeDate: "08 Dec 2026",
      allotmentDate: "09 Dec 2026",
      listingDate: "11 Dec 2026",
      priceLow: 250,
      priceHigh: 250,
      priceBandIncomplete: true,
      lotSize: 60,
      issueSizeCr: 500,
      qibSubX: 3.2,
      bNiiSubX: 2.1,
      sNiiSubX: 1.9,
      niiSubX: 2.0,
      retailSubX: 4.1,
      employeeSubX: null,
      totalSubX: 3.15,
      subUpdatedAtMs: DEC_06_2026_1530_IST,
      subscriptionSource: "investorgain",
      subscriptionScope: "COMBINED_NSE_BSE",
      registrarName: "KFin Technologies",
      registrarUrl: "https://ipostatus.kfintech.com/",
      sources: ["investorgain_catalog", "investorgain_gmp_html", "ipowatch_gmp"],
      gmpRupees: 55,
      gmpPercent: 22
    } as unknown as IpoBundleItem;

    const payload = buildPublicDataPayload({
      ipos: [noisyItem],
      sourcesUsed: ["investorgain_catalog", "investorgain_gmp_html"],
      nowMs: DEC_06_2026_1530_IST,
      lastSuccessAt: new Date(DEC_06_2026_1530_IST).toISOString()
    });

    const allKeys = collectAllKeys(payload);
    expect(allKeys.filter((k) => k.toLowerCase().includes("gmp"))).toEqual([]);
    expect(payload.sources.every((s) => !/gmp/i.test(s))).toBe(true);
    expect(payload.ipos[0].sources.every((s) => !/gmp/i.test(s))).toBe(true);
    expect(payload.ipos[0].priceLow).toBeNull();
    expect(payload.ipos[0].priceHigh).toBeNull();
    expect(payload.ipos[0].totalSubX).toBe(3.15);
    expect(payload.ipos[0].subscriptionAsOf).toBe(formatIsoIst(DEC_06_2026_1530_IST));
    expect(payload.ipos[0].subscriptionSource).toBe("investorgain");
    expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBeLessThanOrEqual(
      MAX_PUBLIC_DATA_BYTES
    );
  });

  it("public/index.html is a static file that fetches relative data.json, displays Price band TBA, and contains no GMP or grey-market links", () => {
    const htmlPath = fileURLToPath(new URL("../public/index.html", import.meta.url));
    expect(fs.existsSync(htmlPath)).toBe(true);
    const html = fs.readFileSync(htmlPath, "utf8");
    expect(html).toContain('fetch("data.json"');
    expect(html).toContain("Price band TBA");
    expect(html).toContain(PUBLIC_DISCLAIMER);
    expect(html.toLowerCase()).not.toContain("gmp");
    expect(html.toLowerCase()).not.toContain("grey market");
    expect(html.toLowerCase()).not.toContain("grey-market");
    expect(html.toLowerCase()).not.toContain("chittorgarh.com");
    expect(html.toLowerCase()).not.toContain("investorgain.com");
    expect(html.toLowerCase()).not.toContain("ipowatch.in");
  });
});
