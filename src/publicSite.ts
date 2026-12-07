import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isIpoListed, parseFlexibleDateMs } from "./dates.js";
import { sanitizeSourceName } from "./merge.js";
import type { BoardType, IpoBundleItem, IpoStatus } from "./types.js";

export const PUBLIC_DISCLAIMER =
  "Aggregated from public sources. Not investment advice. Verify on NSE/BSE.";

/** Strict 500 KB byte cap for public/data.json (500,000 bytes). */
export const MAX_PUBLIC_DATA_BYTES = 500_000;

export const DEFAULT_PUBLIC_DATA_PATH = fileURLToPath(
  new URL("../public/data.json", import.meta.url)
);

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30

export interface PublicIpoItem {
  companyName: string;
  boardType: BoardType;
  status: IpoStatus;
  openDate: string;
  closeDate: string;
  allotmentDate: string;
  listingDate: string;
  priceLow: number | null;
  priceHigh: number | null;
  lotSize: number | null;
  issueSizeCr: number | null;
  totalSubX: number | null;
  subscriptionAsOf: string | null;
  subscriptionSource: string | null;
  registrarName: string;
  sources: string[];
}

export interface PublicDataPayload {
  updatedAtIst: string;
  lastSuccessAt: string;
  disclaimer: string;
  sources: string[];
  ipos: PublicIpoItem[];
}

/**
 * Formats a UTC epoch millisecond timestamp as an ISO 8601 string in IST (+05:30),
 * e.g. "2026-12-06T20:45:00+05:30".
 */
export function formatIsoIst(ms: number): string {
  const ist = new Date(ms + IST_OFFSET_MS);
  const pad2 = (n: number): string => String(n).padStart(2, "0");
  const year = ist.getUTCFullYear();
  const month = pad2(ist.getUTCMonth() + 1);
  const day = pad2(ist.getUTCDate());
  const hour = pad2(ist.getUTCHours());
  const minute = pad2(ist.getUTCMinutes());
  const second = pad2(ist.getUTCSeconds());
  return `${year}-${month}-${day}T${hour}:${minute}:${second}+05:30`;
}

function sanitizePublicSources(rawSources: readonly string[]): string[] {
  const cleaned = rawSources
    .map((s) => sanitizeSourceName(s).trim())
    .filter((s) => s.length > 0 && !/gmp/i.test(s));
  return Array.from(new Set(cleaned)).sort();
}

/**
 * Projects an internal IpoBundleItem onto the strict public schema.
 * - Never includes any GMP field or internal merge/debug field.
 * - When `priceBandIncomplete` is true (or no valid band), writes `priceLow` and `priceHigh` as `null`.
 */
export function toPublicIpoItem(item: IpoBundleItem): PublicIpoItem {
  const hasCompleteBand =
    !item.priceBandIncomplete &&
    typeof item.priceLow === "number" &&
    typeof item.priceHigh === "number" &&
    Number.isFinite(item.priceLow) &&
    Number.isFinite(item.priceHigh) &&
    item.priceLow > 0 &&
    item.priceHigh >= item.priceLow;

  const totalSubX =
    typeof item.totalSubX === "number" && Number.isFinite(item.totalSubX)
      ? item.totalSubX
      : null;

  const subscriptionAsOf =
    totalSubX !== null &&
    typeof item.subUpdatedAtMs === "number" &&
    Number.isFinite(item.subUpdatedAtMs) &&
    item.subUpdatedAtMs > 0
      ? formatIsoIst(item.subUpdatedAtMs)
      : null;

  const rawSubSource =
    totalSubX !== null && typeof item.subscriptionSource === "string"
      ? item.subscriptionSource.trim()
      : "";
  const subscriptionSource =
    rawSubSource.length > 0 && !/gmp/i.test(rawSubSource) ? rawSubSource : null;

  return {
    companyName: item.companyName,
    boardType: item.boardType,
    status: item.status,
    openDate: item.openDate,
    closeDate: item.closeDate,
    allotmentDate: item.allotmentDate,
    listingDate: item.listingDate,
    priceLow: hasCompleteBand ? item.priceLow : null,
    priceHigh: hasCompleteBand ? item.priceHigh : null,
    lotSize:
      typeof item.lotSize === "number" && Number.isFinite(item.lotSize) && item.lotSize > 0
        ? item.lotSize
        : null,
    issueSizeCr:
      typeof item.issueSizeCr === "number" &&
      Number.isFinite(item.issueSizeCr) &&
      item.issueSizeCr > 0
        ? item.issueSizeCr
        : null,
    totalSubX,
    subscriptionAsOf,
    subscriptionSource,
    registrarName: item.registrarName?.trim() ?? "",
    sources: sanitizePublicSources(item.sources)
  };
}

function measurePublicPayloadBytes(payload: PublicDataPayload): number {
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

/**
 * Builds the sanitized public/data.json payload from the selected Firestore bundle items,
 * enforcing the 500 KB maximum size by trimming oldest listed items first if needed.
 */
export function buildPublicDataPayload(params: {
  ipos: readonly IpoBundleItem[];
  sourcesUsed: readonly string[];
  nowMs: number;
  lastSuccessAt: string;
  maxBytes?: number;
}): PublicDataPayload {
  const maxBytes = params.maxBytes ?? MAX_PUBLIC_DATA_BYTES;
  const publicIpos = params.ipos.map(toPublicIpoItem);

  const primarySources = sanitizePublicSources(params.sourcesUsed);
  const sources =
    primarySources.length > 0
      ? primarySources
      : sanitizePublicSources(publicIpos.flatMap((item) => item.sources));

  const payload: PublicDataPayload = {
    updatedAtIst: formatIsoIst(params.nowMs),
    lastSuccessAt: params.lastSuccessAt,
    disclaimer: PUBLIC_DISCLAIMER,
    sources,
    ipos: publicIpos
  };

  if (measurePublicPayloadBytes(payload) <= maxBytes) {
    return payload;
  }

  // Trim oldest listed items first, then trailing items if still above maxBytes
  const indexed = publicIpos.map((item, idx) => ({ item, idx }));
  const listedOldestFirst = indexed
    .filter(({ item }) => isIpoListed(item, params.nowMs))
    .sort((a, b) => {
      const aMs =
        parseFlexibleDateMs(a.item.listingDate, params.nowMs) ??
        parseFlexibleDateMs(a.item.closeDate, params.nowMs) ??
        0;
      const bMs =
        parseFlexibleDateMs(b.item.listingDate, params.nowMs) ??
        parseFlexibleDateMs(b.item.closeDate, params.nowMs) ??
        0;
      return aMs !== bMs ? aMs - bMs : a.idx - b.idx;
    })
    .map(({ idx }) => idx);

  const dropped = new Set<number>();
  const currentIpos = (): PublicIpoItem[] =>
    publicIpos.filter((_, idx) => !dropped.has(idx));

  for (const dropIdx of listedOldestFirst) {
    dropped.add(dropIdx);
    const next: PublicDataPayload = { ...payload, ipos: currentIpos() };
    if (measurePublicPayloadBytes(next) <= maxBytes) {
      return next;
    }
  }

  for (let idx = publicIpos.length - 1; idx >= 0; idx -= 1) {
    if (dropped.has(idx)) continue;
    dropped.add(idx);
    const next: PublicDataPayload = { ...payload, ipos: currentIpos() };
    if (measurePublicPayloadBytes(next) <= maxBytes) {
      return next;
    }
  }

  return { ...payload, ipos: [] };
}

/**
 * Writes public/data.json to disk (creating parent directories if needed)
 * and returns the written payload and byte size.
 */
export function writePublicDataJson(
  filePath: string,
  payload: PublicDataPayload
): { filePath: string; bytes: number } {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  // If pretty-printed JSON exceeds MAX_PUBLIC_DATA_BYTES, fall back to compact JSON
  const output =
    Buffer.byteLength(serialized, "utf8") <= MAX_PUBLIC_DATA_BYTES
      ? serialized
      : JSON.stringify(payload);
  fs.writeFileSync(filePath, output, "utf8");
  return {
    filePath,
    bytes: Buffer.byteLength(output, "utf8")
  };
}
