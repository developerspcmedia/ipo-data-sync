import { normalizeDateString, parseOrdinalIstTimestampMs } from "../dates.js";
import {
  cleanCompanyName,
  detectBoardType,
  isPlaceholderCompanyName,
  isWithdrawnOrCancelled
} from "../normalize.js";
import type { BoardType, IpoStatus, RawIpoRecord, RawSubscriptionRecord } from "../types.js";
import {
  parseInteger,
  parseIssueSizeCr,
  parseLotSize,
  parsePriceBand,
  parseSubscriptionX,
  stripHtml
} from "./helpers.js";

type NseRow = Record<string, unknown>;

function extractNseRows(jsonText: string): NseRow[] {
  if (!jsonText.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }

  if (Array.isArray(parsed)) {
    return parsed.filter((x): x is NseRow => typeof x === "object" && x !== null);
  }
  if (typeof parsed === "object" && parsed !== null) {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      return obj.data.filter((x): x is NseRow => typeof x === "object" && x !== null);
    }
  }
  return [];
}

function asStr(val: unknown): string {
  if (typeof val === "string") return stripHtml(val);
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return "";
}

function mapNseStatus(rawStatus: string): IpoStatus | undefined {
  const s = rawStatus.toLowerCase();
  if (s.includes("active") || s.includes("open") || s.includes("live")) return "LIVE";
  if (s.includes("forthcoming") || s.includes("upcoming") || s.includes("pre")) return "UPCOMING";
  if (s.includes("close") || s.includes("list")) return "CLOSED";
  return undefined;
}

function sanitizeNseSymbol(raw: string): string | undefined {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9&\-_]/g, "");
  return cleaned.length >= 2 ? cleaned : undefined;
}

/**
 * Ported from Android LiveGmpRepository.parseNseIpoJson.
 * Marks records with isAuthoritative = true (NSE exchange authority).
 */
export function parseNseIpoJson(
  jsonText: string,
  sourceName: string = "nse",
  referenceMs: number = Date.now()
): RawIpoRecord[] {
  const rows = extractNseRows(jsonText);
  const results: RawIpoRecord[] = [];

  for (const row of rows) {
    const rawName =
      asStr(row.companyName) ||
      asStr(row.company_name) ||
      asStr(row.issuerName) ||
      asStr(row.symbol);

    const companyName = cleanCompanyName(rawName);
    if (isPlaceholderCompanyName(companyName)) continue;

    const series = asStr(row.series) || asStr(row.subType) || asStr(row.category);
    const boardType = /^sm$/i.test(series.trim())
      ? "SME"
      : detectBoardType(rawName, series, "MAINBOARD");

    const openDate = normalizeDateString(
      asStr(row.issueStartDate) ||
        asStr(row.issue_start_date) ||
        asStr(row.biddingStartDate) ||
        asStr(row.openDate) ||
        asStr(row.startDate),
      referenceMs
    );
    const closeDate = normalizeDateString(
      asStr(row.issueEndDate) ||
        asStr(row.issue_end_date) ||
        asStr(row.biddingEndDate) ||
        asStr(row.closeDate) ||
        asStr(row.endDate),
      referenceMs
    );
    const listingDate = normalizeDateString(
      asStr(row.listingDate) || asStr(row.dateOfListing),
      referenceMs
    );

    const priceRaw =
      asStr(row.issuePrice) || asStr(row.priceRange) || asStr(row.priceBand);
    const { priceLow, priceHigh } = parsePriceBand(priceRaw);

    // NSE lotSize of 0 (or negative) means unknown — never emit 0 so it cannot override a real lot size
    const lotSize = parseLotSize(
      asStr(row.minBidQuantity) || asStr(row.lotSize) || asStr(row.marketLot),
      1
    );

    // NSE issueSize can be shares or Cr; only accept if explicitly labeled Cr or reasonable <= 100000
    const rawIssueSize = asStr(row.issueSizeCr) || asStr(row.issueSize);
    let issueSizeCr: number | undefined;
    if (/cr/i.test(rawIssueSize) || asStr(row.issueSizeCr)) {
      issueSizeCr = parseIssueSizeCr(rawIssueSize);
    } else if (rawIssueSize && priceHigh) {
      const shares = parseInteger(rawIssueSize);
      if (shares && shares > 10_000) {
        issueSizeCr = Number(((shares * priceHigh) / 1e7).toFixed(2));
      }
    }

    const registrarName = asStr(row.registrar) || asStr(row.registrarName) || undefined;
    const rawStatus = asStr(row.status);
    const statusHint = mapNseStatus(rawStatus);
    const isWithdrawn = isWithdrawnOrCancelled(rawName, rawStatus) || undefined;
    const nseSymbol = sanitizeNseSymbol(asStr(row.symbol));

    results.push({
      companyName,
      boardType,
      boardTypeConfidence: "explicit",
      source: sourceName,
      isAuthoritative: true,
      isWithdrawn,
      statusHint,
      nseSymbol,
      openDate,
      closeDate,
      listingDate,
      priceLow,
      priceHigh,
      lotSize,
      issueSizeCr,
      registrarName
    });
  }

  return results;
}

/**
 * Ported from Android LiveSubscriptionRepository.parseNseSubscriptionJson.
 */
export function parseNseSubscriptionJson(
  jsonText: string,
  sourceName: string = "nse_subscription",
  nowMs: number = Date.now()
): RawSubscriptionRecord[] {
  const rows = extractNseRows(jsonText);
  const results: RawSubscriptionRecord[] = [];

  for (const row of rows) {
    const rawName =
      asStr(row.companyName) ||
      asStr(row.company_name) ||
      asStr(row.issuerName) ||
      asStr(row.symbol);

    const companyName = cleanCompanyName(rawName);
    if (isPlaceholderCompanyName(companyName)) continue;

    const series = asStr(row.series) || asStr(row.subType) || asStr(row.category);
    const boardType = detectBoardType(rawName, series, "MAINBOARD");

    const qibSubX = parseSubscriptionX(asStr(row.qib) || asStr(row.qibSubX));
    const explicitBNii = parseSubscriptionX(asStr(row.bNii) || asStr(row.bnii));
    const combinedNii = parseSubscriptionX(asStr(row.nii) || asStr(row.hni));
    const bNiiSubX = explicitBNii ?? combinedNii;
    const niiSubX = combinedNii;
    const sNiiSubX = parseSubscriptionX(asStr(row.sNii) || asStr(row.snii));
    const retailSubX = parseSubscriptionX(
      asStr(row.retail) || asStr(row.rii) || asStr(row.retailSubX)
    );
    const employeeSubX = parseSubscriptionX(asStr(row.employee) || asStr(row.emp));
    const totalSubX = parseSubscriptionX(
      asStr(row.noOfTime) || asStr(row.total) || asStr(row.totalSubX)
    );
    const nseSymbol = sanitizeNseSymbol(asStr(row.symbol));

    if (
      qibSubX === undefined &&
      bNiiSubX === undefined &&
      sNiiSubX === undefined &&
      niiSubX === undefined &&
      retailSubX === undefined &&
      employeeSubX === undefined &&
      totalSubX === undefined
    ) {
      continue;
    }

    results.push({
      companyName,
      boardType,
      source: sourceName,
      isAuthoritative: true,
      nseSymbol,
      qibSubX,
      bNiiSubX,
      sNiiSubX,
      niiSubX,
      retailSubX,
      employeeSubX,
      totalSubX,
      subUpdatedAtMs: nowMs,
      hasExplicitTimestamp: false
    });
  }

  return results;
}

/**
 * Extracts sanitized category names from NSE's `GET /api/ipo-bid-details?symbol=<SYMBOL>` JSON response
 * for diagnostic logging. Never returns raw HTML or secrets.
 */
export function extractNseBidDetailCategories(jsonText: string): string[] {
  if (!jsonText.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }

  const arraysToScan: unknown[][] = [];
  const collectArrays = (node: unknown, depth: number): void => {
    if (depth > 3 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      arraysToScan.push(node);
      return;
    }
    if (typeof node === "object") {
      const obj = node as Record<string, unknown>;
      for (const val of Object.values(obj)) {
        if (Array.isArray(val) || (typeof val === "object" && val !== null)) {
          collectArrays(val, depth + 1);
        }
      }
    }
  };

  collectArrays(parsed, 0);

  const seen = new Set<string>();
  const categories: string[] = [];

  for (const arr of arraysToScan) {
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const rawCat =
        asStr(row.category) ||
        asStr(row.categoryName) ||
        asStr(row.catName) ||
        asStr(row.investorCategory) ||
        asStr(row.description) ||
        asStr(row.name);
      const cleaned = rawCat.replace(/\s+/g, " ").trim().slice(0, 80);
      if (cleaned && !seen.has(cleaned.toLowerCase())) {
        seen.add(cleaned.toLowerCase());
        categories.push(cleaned);
      }
    }
  }

  return categories;
}

/**
 * Parses NSE `/api/ipo-bid-details` JSON when it contains category rows
 * (QIB, NII / sNII / bNII, Retail, Employee, Total). Returns null if the response
 * is not JSON or does not contain recognizable category subscription rows.
 */
export function parseNseBidDetailsJson(
  jsonText: string,
  target: { symbol: string; companyName: string; boardType?: BoardType },
  sourceName: string = "nse_bid_details",
  nowMs: number = Date.now()
): RawSubscriptionRecord | null {
  if (!jsonText.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  const arraysToScan: unknown[][] = [];
  let updateTimeRaw = "";

  const collectArrays = (node: unknown, depth: number): void => {
    if (depth > 3 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      arraysToScan.push(node);
      return;
    }
    if (typeof node === "object") {
      const obj = node as Record<string, unknown>;
      if (!updateTimeRaw) {
        updateTimeRaw =
          asStr(obj.updateTime) ||
          asStr(obj.lastUpdated) ||
          asStr(obj.asOnDate) ||
          asStr(obj.updatedTime);
      }
      for (const val of Object.values(obj)) {
        if (Array.isArray(val) || (typeof val === "object" && val !== null)) {
          collectArrays(val, depth + 1);
        }
      }
    }
  };

  collectArrays(parsed, 0);

  let qibSubX: number | undefined;
  let sNiiSubX: number | undefined;
  let bNiiSubX: number | undefined;
  let niiSubX: number | undefined;
  let retailSubX: number | undefined;
  let employeeSubX: number | undefined;
  let totalSubX: number | undefined;
  let matchedCategories = 0;

  const readRowSubX = (row: Record<string, unknown>): number | undefined => {
    const direct = parseSubscriptionX(
      asStr(row.noOfTime) ||
        asStr(row.noOfTimes) ||
        asStr(row.times) ||
        asStr(row.subscription) ||
        asStr(row.sub) ||
        asStr(row.bidTimes)
    );
    if (direct !== undefined) return direct;

    const offered = parseInteger(
      asStr(row.noOfSharesOffered) || asStr(row.sharesOffered) || asStr(row.offeredShares)
    );
    const bid = parseInteger(
      asStr(row.noOfSharesBid) || asStr(row.sharesBid) || asStr(row.cumBidQuantity) || asStr(row.bidQuantity)
    );
    if (offered !== undefined && offered > 0 && bid !== undefined && bid >= 0) {
      return Number((bid / offered).toFixed(2));
    }
    return undefined;
  };

  for (const arr of arraysToScan) {
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const rawCat = (
        asStr(row.category) ||
        asStr(row.categoryName) ||
        asStr(row.catName) ||
        asStr(row.investorCategory) ||
        asStr(row.description) ||
        asStr(row.name)
      )
        .replace(/\s+/g, " ")
        .trim();
      if (!rawCat) continue;
      const lower = rawCat.toLowerCase();
      const val = readRowSubX(row);
      if (val === undefined) continue;

      if (/\bqib\b|qualified\s+institutional/i.test(lower)) {
        if (qibSubX === undefined) {
          qibSubX = val;
          matchedCategories += 1;
        }
      } else if (
        /\bsnii\b|\bshni\b|small\s+nii|below\s*10|<\s*10|2\s*lakh.*10\s*lakh|up\s*to\s*10/i.test(lower)
      ) {
        if (sNiiSubX === undefined) {
          sNiiSubX = val;
          matchedCategories += 1;
        }
      } else if (
        /\bbnii\b|\bbhni\b|big\s+nii|above\s*10|>\s*10|more\s+than\s*10/i.test(lower)
      ) {
        if (bNiiSubX === undefined) {
          bNiiSubX = val;
          matchedCategories += 1;
        }
      } else if (/\bnii\b|non[\s-]+institutional|\bhni\b/i.test(lower)) {
        if (niiSubX === undefined) {
          niiSubX = val;
          matchedCategories += 1;
        }
      } else if (/\bretail\b|\brii\b/i.test(lower)) {
        if (retailSubX === undefined) {
          retailSubX = val;
          matchedCategories += 1;
        }
      } else if (/\bemployee\b|\bemp\b/i.test(lower)) {
        if (employeeSubX === undefined) {
          employeeSubX = val;
        }
      } else if (/^\s*(?:grand\s+)?total\b|\boverall\b/i.test(lower)) {
        if (totalSubX === undefined) {
          totalSubX = val;
        }
      }
    }
  }

  // Require at least 2 recognized category rows (or 1 category row + total) to qualify as category JSON
  const hasValidCategoryPayload =
    matchedCategories >= 2 || (matchedCategories >= 1 && totalSubX !== undefined);
  if (!hasValidCategoryPayload) return null;

  const parsedUpdateMs = updateTimeRaw ? parseOrdinalIstTimestampMs(updateTimeRaw, nowMs) : null;
  const companyName = cleanCompanyName(target.companyName || target.symbol);
  if (isPlaceholderCompanyName(companyName)) return null;

  return {
    companyName,
    boardType: target.boardType ?? "MAINBOARD",
    source: sourceName,
    isAuthoritative: true,
    nseSymbol: sanitizeNseSymbol(target.symbol),
    qibSubX,
    sNiiSubX,
    bNiiSubX,
    niiSubX,
    retailSubX,
    employeeSubX,
    totalSubX,
    subUpdatedAtMs: parsedUpdateMs ?? nowMs,
    hasExplicitTimestamp: parsedUpdateMs !== null
  };
}
