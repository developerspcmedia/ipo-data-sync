import { normalizeDateString, parseNseUpdateTimeIstMs } from "../dates.js";
import {
  cleanCompanyName,
  detectBoardType,
  isPlaceholderCompanyName,
  isWithdrawnOrCancelled
} from "../normalize.js";
import { detectRegistrar } from "../registrars.js";
import type {
  BoardType,
  IpoStatus,
  NseIpoDetailRecord,
  RawIpoRecord,
  RawSubscriptionRecord,
  SmeExchange
} from "../types.js";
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
      ...(boardType === "SME" ? { smeExchange: "NSE_SME" as SmeExchange } : {}),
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
      ...(boardType === "SME" ? { smeExchange: "NSE_SME" as SmeExchange } : {}),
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

export interface ParsedNseBidDetails {
  record: RawSubscriptionRecord;
  multiples: {
    qibSubX: number | null;
    niiSubX: number | null;
    bNiiSubX: number | null;
    sNiiSubX: number | null;
    retailSubX: number | null;
    employeeSubX: number | null;
    totalSubX: number | null;
  };
  bids: {
    qibBid: number | null;
    niiBid: number | null;
    bNiiBid: number | null;
    sNiiBid: number | null;
    totalBid: number | null;
  };
  totalSharesOffered?: number;
  totalSharesBid?: number;
  updateTimeRaw?: string;
}

/**
 * Parses numeric strings from NSE JSON including scientific notation (e.g. "3.3902247E7"),
 * trailing decimals ("5093891.0"), and commas. Returns undefined for "" / non-numeric strings.
 */
export function parseNseNumericString(val: unknown): number | undefined {
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 0 ? val : undefined;
  }
  if (typeof val !== "string") return undefined;
  const cleaned = val.replace(/,/g, "").replace(/\u00a0/g, " ").trim();
  if (!cleaned || cleaned === "-" || cleaned === "--" || /^n\/?a$/i.test(cleaned)) {
    return undefined;
  }
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function roundTo2(n: number): number {
  return Number(n.toFixed(2));
}

export interface NseBidDetailLayoutRow {
  srNo: string | null;
  category: string;
}

/**
 * Extracts `{ srNo, category }` for every row in `data[]` (without any numeric values)
 * for diagnostic SM layout logging.
 */
export function extractNseBidDetailsLayout(jsonText: string): NseBidDetailLayoutRow[] {
  if (!jsonText.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.data)) return [];

  const rows: NseBidDetailLayoutRow[] = [];
  for (const entry of root.data) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const srNo =
      row.srNo === null || row.srNo === undefined
        ? null
        : String(row.srNo).trim() || null;
    const category = (
      asStr(row.category) ||
      asStr(row.categoryName) ||
      asStr(row.catName) ||
      asStr(row.investorCategory) ||
      asStr(row.description) ||
      asStr(row.name)
    )
      .replace(/\s+/g, " ")
      .trim();
    rows.push({ srNo, category });
  }
  return rows;
}

type BidCategorySlot =
  | "qib"
  | "bNii"
  | "sNii"
  | "nii"
  | "retail"
  | "market_maker"
  | "employee"
  | "total"
  | "anchor"
  | "other_known";

function classifyNseBidCategory(rawCat: string): BidCategorySlot | null {
  if (!rawCat) return null;
  const lower = rawCat.toLowerCase();

  // Market Maker (common in SM layouts; must be recognized so it never falls through to srNo)
  if (/\bmarket\s*maker/i.test(lower)) {
    return "market_maker";
  }

  // Total / Overall row
  if (
    (/^\s*(?:grand\s+)?total\b/i.test(lower) || /\boverall\b/i.test(lower)) &&
    !/qualified|non[\s-]+institutional|retail|market\s*maker|employee/i.test(lower)
  ) {
    return "total";
  }

  // Qualified Institutional Buyers (QIB) — checked before anchor so "QIB (Excluding Anchor)" maps to QIB
  if (/\bqib\b|qualified\s+institutional/i.test(lower)) {
    return "qib";
  }

  // Anchor Investors (ignored, never falls through to srNo)
  if (/\banchor\b/i.test(lower)) {
    return "anchor";
  }

  // Non Institutional — Small HNI / sNII ("Two Lakh" / "2 Lakh" to "Ten Lakh" / "10 Lakh", below/up to 10L)
  // Checked BEFORE Ten Lakh alone because "Between Two Lakh and Ten Lakh" mentions both!
  if (
    /\bsnii\b|\bshni\b|small\s+nii|\btwo\s+lakh|\b2\s*(?:lakh|lac)|below\s*(?:rs\.?\s*)?(?:10|ten)\s*(?:lakh|lac)|up\s*to\s*(?:rs\.?\s*)?(?:10|ten)\s*(?:lakh|lac)|<\s*(?:rs\.?\s*)?10\b/i.test(
      lower
    )
  ) {
    return "sNii";
  }

  // Non Institutional — Big HNI / bNII ("More than Ten Lakh" / "Above Rs 10 Lakh" / "Ten Lakh")
  if (
    /\bbnii\b|\bbhni\b|big\s+nii|(?:above|more\s+than|exceeding|over|>=?)\s*(?:rs\.?\s*)?(?:10|ten)\s*(?:lakh|lac)|(?:10|ten)\s*(?:lakh|lac)/i.test(
      lower
    )
  ) {
    return "bNii";
  }

  // Non Institutional total (NII / HNI)
  if (/\bnii\b|non[\s-]+institutional|\bhni\b/i.test(lower)) {
    return "nii";
  }

  // Retail Individual Investors (RII)
  if (/retail\s+individual|\bretail\b|\brii\b/i.test(lower)) {
    return "retail";
  }

  // Employees
  if (/\bemployees?\b|\bemp\b/i.test(lower)) {
    return "employee";
  }

  // Other reserved categories (Shareholders, Policyholders, etc.) — prevent srNo mis-mapping
  if (/\bshareholders?\b|\bpolicyholders?\b/i.test(lower)) {
    return "other_known";
  }

  return null;
}

function classifyNseBidBySrNo(rawSrNo: string): BidCategorySlot | null {
  if (rawSrNo === "1") return "qib";
  if (rawSrNo === "2") return "nii";
  if (rawSrNo === "2.1") return "bNii";
  if (rawSrNo === "2.2") return "sNii";
  if (rawSrNo === "3") return "retail";
  return null;
}

/**
 * Parses NSE `GET /api/ipo-bid-details?symbol=<SYMBOL>&series=<SERIES>` JSON:
 * `{ "data": [ headerRow, { category, noOfSharesOffered, noOfTime, noOfsharesBid, srNo }, ... ],
 *    "updateTime": "Updated as on 02-Dec-2026 10:20:11 hrs" }`
 *
 * - Always skips the FIRST element of `data` (header row of strings).
 * - Uses `Number()` for numeric values (supports scientific notation like `"3.3902247E7"`, `"2.95176E7"`).
 * - Matches by category text FIRST (Qualified Institutional, Non Institutional with
 *   "Ten Lakh" and "Two Lakh" rows, Retail Individual, Market Maker, Employees, Total)
 *   and by `srNo` SECOND so it works reliably for both EQ and SM layouts.
 * - Ignores sub-rows like `1(a)`–`1(d)`, `2.1(a)`–`2.1(c)`, `2.2(a)`–`2.2(c)`, `3(a)`.
 * - A multiple is KNOWN ONLY when `noOfSharesOffered > 0`. If `noOfSharesOffered` is `""`, `"0"`,
 *   or `"0.0"` (<= 0 or missing), the multiple is UNKNOWN (`undefined` on `record`, `null` in `multiples`),
 *   even if `noOfTime` is `"0.00"` while `noOfsharesBid > 0`. Same rule applies to Total.
 * - A missing Retail row leaves `retailSubX` unknown (`undefined` / `null`).
 * - Captures raw bid counts (`qibBid`, `niiBid`, `bNiiBid`, `sNiiBid`, `totalBid`) for informational
 *   `NSE_BIDS_ONLY` storage and NSE validity checks.
 */
export function parseNseBidDetailsPayload(
  jsonText: string,
  target: {
    symbol: string;
    companyName: string;
    boardType?: BoardType;
    smeExchange?: SmeExchange;
    series?: string;
  },
  sourceName: string = "nse_bid_details",
  nowMs: number = Date.now()
): ParsedNseBidDetails | null {
  if (!jsonText.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const root = parsed as Record<string, unknown>;

  const updateTimeRaw =
    asStr(root.updateTime) ||
    asStr(root.lastUpdated) ||
    asStr(root.asOnDate) ||
    asStr(root.updatedTime);

  // Extract rows: for real NSE `{ data: [ headerRow, ... ] }`, ALWAYS skip index 0 (header row).
  let rows: Record<string, unknown>[] = [];
  if (Array.isArray(root.data)) {
    rows = root.data
      .slice(1)
      .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null);
  } else if (Array.isArray(root.dataList)) {
    rows = root.dataList.filter(
      (x): x is Record<string, unknown> => typeof x === "object" && x !== null
    );
  } else {
    return null;
  }

  let qibSubX: number | undefined;
  let sNiiSubX: number | undefined;
  let bNiiSubX: number | undefined;
  let niiSubX: number | undefined;
  let retailSubX: number | undefined;
  let employeeSubX: number | undefined;
  let totalSubX: number | undefined;
  let qibBid: number | undefined;
  let niiBid: number | undefined;
  let bNiiBid: number | undefined;
  let sNiiBid: number | undefined;
  let totalBid: number | undefined;
  let totalSharesOffered: number | undefined;
  let totalSharesBid: number | undefined;
  let matchedCategories = 0;
  let matchedBidCategories = 0;

  for (const row of rows) {
    const rawSrNo = row.srNo === null || row.srNo === undefined ? "" : String(row.srNo).trim();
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

    // Ignore sub-rows such as "1(a)", "1(b)", "2.1(a)", "2.2(a)", "3(a)"
    if (/\([^)]*\)/.test(rawSrNo)) continue;

    // 1. Match by category text FIRST; 2. Fall back to srNo SECOND
    const slot: BidCategorySlot | null =
      classifyNseBidCategory(rawCat) ?? classifyNseBidBySrNo(rawSrNo);

    if (!slot) continue;

    const offered = parseNseNumericString(
      row.noOfSharesOffered ?? row.sharesOffered ?? row.offeredShares
    );
    const bid = parseNseNumericString(
      row.noOfsharesBid ?? row.noOfSharesBid ?? row.sharesBid ?? row.cumBidQuantity ?? row.bidQuantity
    );
    const rawTimes = parseNseNumericString(
      row.noOfTime ?? row.noOfTimes ?? row.times ?? row.subscription ?? row.bidTimes
    );

    const isTotalRow = slot === "total";

    // Record Total row share counts (including scientific notation like "3.3902247E7" / "2.95176E7")
    if (isTotalRow) {
      if (offered !== undefined) totalSharesOffered = offered;
      if (bid !== undefined) {
        totalSharesBid = bid;
        if (totalBid === undefined) totalBid = bid;
      }
    }

    // Market Maker / Anchor / other reserved rows are recognized but not mapped to investor slots
    if (slot === "market_maker" || slot === "anchor" || slot === "other_known") {
      continue;
    }

    // Capture raw bid counts for investor categories (informational NSE_BIDS_ONLY + validity rule)
    if (bid !== undefined) {
      if (slot === "qib" && qibBid === undefined) {
        qibBid = bid;
        matchedBidCategories += 1;
      } else if (slot === "nii" && niiBid === undefined) {
        niiBid = bid;
        matchedBidCategories += 1;
      } else if (slot === "bNii" && bNiiBid === undefined) {
        bNiiBid = bid;
        matchedBidCategories += 1;
      } else if (slot === "sNii" && sNiiBid === undefined) {
        sNiiBid = bid;
        matchedBidCategories += 1;
      }
    }

    // Rule 1: A multiple is KNOWN ONLY when noOfSharesOffered > 0.
    // If noOfSharesOffered is "", "0", or "0.0" (undefined or <= 0), the multiple is UNKNOWN (null),
    // never converting "0.00" into 0. The same applies to Total.
    const hasPositiveOffered = offered !== undefined && offered > 0;
    let subVal: number | undefined;
    if (hasPositiveOffered) {
      if (rawTimes !== undefined) {
        // Also never treat "0.00" as 0 if noOfSharesOffered <= 0 (already guarded above)
        subVal = roundTo2(rawTimes);
      } else if (isTotalRow && bid !== undefined) {
        subVal = roundTo2(bid / offered);
      }
    }

    if (subVal === undefined) continue;

    if (slot === "qib") {
      if (qibSubX === undefined) {
        qibSubX = subVal;
        matchedCategories += 1;
      }
    } else if (slot === "nii") {
      if (niiSubX === undefined) {
        niiSubX = subVal;
        matchedCategories += 1;
      }
    } else if (slot === "bNii") {
      if (bNiiSubX === undefined) {
        bNiiSubX = subVal;
        matchedCategories += 1;
      }
    } else if (slot === "sNii") {
      if (sNiiSubX === undefined) {
        sNiiSubX = subVal;
        matchedCategories += 1;
      }
    } else if (slot === "retail") {
      if (retailSubX === undefined) {
        retailSubX = subVal;
        matchedCategories += 1;
      }
    } else if (slot === "employee") {
      if (employeeSubX === undefined) {
        employeeSubX = subVal;
      }
    } else if (slot === "total") {
      if (totalSubX === undefined) {
        totalSubX = subVal;
      }
    }
  }

  // Require at least 2 recognized category rows (or 1 category row + total) in either multiples or bids
  const hasValidMultiplesPayload =
    matchedCategories >= 2 || (matchedCategories >= 1 && totalSubX !== undefined);
  const hasValidBidsPayload =
    matchedBidCategories >= 2 || (matchedBidCategories >= 1 && totalBid !== undefined);
  if (!hasValidMultiplesPayload && !hasValidBidsPayload) return null;

  const parsedUpdateMs = updateTimeRaw ? parseNseUpdateTimeIstMs(updateTimeRaw, nowMs) : null;
  const companyName = cleanCompanyName(target.companyName || target.symbol);
  if (isPlaceholderCompanyName(companyName)) return null;

  const boardType: BoardType = target.boardType ?? "MAINBOARD";
  const smeExchange: SmeExchange | undefined =
    target.smeExchange ?? (boardType === "SME" ? "NSE_SME" : undefined);
  const normalizedSeries = target.series?.trim().toUpperCase() || undefined;

  const record: RawSubscriptionRecord = {
    companyName,
    boardType,
    ...(smeExchange !== undefined ? { smeExchange } : {}),
    source: sourceName,
    isAuthoritative: true,
    nseSymbol: sanitizeNseSymbol(target.symbol),
    ...(normalizedSeries ? { nseSeries: normalizedSeries } : {}),
    qibSubX,
    sNiiSubX,
    bNiiSubX,
    niiSubX,
    retailSubX,
    employeeSubX,
    totalSubX,
    ...(qibBid !== undefined ? { qibBid } : {}),
    ...(niiBid !== undefined ? { niiBid } : {}),
    ...(bNiiBid !== undefined ? { bNiiBid } : {}),
    ...(sNiiBid !== undefined ? { sNiiBid } : {}),
    ...(totalBid !== undefined ? { totalBid } : {}),
    subUpdatedAtMs: parsedUpdateMs ?? nowMs,
    hasExplicitTimestamp: parsedUpdateMs !== null
  };

  return {
    record,
    multiples: {
      qibSubX: qibSubX ?? null,
      niiSubX: niiSubX ?? null,
      bNiiSubX: bNiiSubX ?? null,
      sNiiSubX: sNiiSubX ?? null,
      retailSubX: retailSubX ?? null,
      employeeSubX: employeeSubX ?? null,
      totalSubX: totalSubX ?? null
    },
    bids: {
      qibBid: qibBid ?? null,
      niiBid: niiBid ?? null,
      bNiiBid: bNiiBid ?? null,
      sNiiBid: sNiiBid ?? null,
      totalBid: totalBid ?? null
    },
    ...(totalSharesOffered !== undefined ? { totalSharesOffered } : {}),
    ...(totalSharesBid !== undefined ? { totalSharesBid } : {}),
    ...(updateTimeRaw ? { updateTimeRaw } : {})
  };
}

export function parseNseBidDetailsJson(
  jsonText: string,
  target: { symbol: string; companyName: string; boardType?: BoardType; smeExchange?: SmeExchange },
  sourceName: string = "nse_bid_details",
  nowMs: number = Date.now()
): RawSubscriptionRecord | null {
  return parseNseBidDetailsPayload(jsonText, target, sourceName, nowMs)?.record ?? null;
}

const ALLOWED_NSE_ARCHIVE_HOST = "nsearchives.nseindia.com";

function normalizeTimeTo24h(hourStr: string, minStr: string, meridiemRaw: string): string | undefined {
  const hour12 = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minStr, 10);
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12) return undefined;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return undefined;
  const meridiem = meridiemRaw.replace(/[.\s]/g, "").toUpperCase();
  let hour24 = hour12;
  if (meridiem === "AM") {
    hour24 = hour12 === 12 ? 0 : hour12;
  } else if (meridiem === "PM") {
    hour24 = hour12 === 12 ? 12 : hour12 + 12;
  } else {
    return undefined;
  }
  return `${String(hour24).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function roundTo4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function parseAmountToCr(segment: string): number | null {
  const withCurrency = segment.match(
    /(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)\s*(lakhs?|lacs?|crores?|crs?|millions?|mn)\b/i
  );
  const match =
    withCurrency ??
    segment.match(/([\d,]+(?:\.\d+)?)\s*(lakhs?|lacs?|crores?|crs?|millions?|mn)\b/i);
  if (!match) return null;
  const rawNum = Number.parseFloat(match[1].replace(/,/g, ""));
  if (!Number.isFinite(rawNum) || rawNum <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit.startsWith("lakh") || unit.startsWith("lac")) {
    return roundTo4(rawNum / 100);
  }
  if (unit.startsWith("million") || unit === "mn") {
    return roundTo4(rawNum / 10);
  }
  if (unit.startsWith("crore") || unit.startsWith("cr")) {
    return roundTo4(rawNum);
  }
  return null;
}

function stripParentheticals(input: string): string {
  let prev = input;
  while (true) {
    const next = prev.replace(/\([^()]*\)/g, " ");
    if (next === prev) return next;
    prev = next;
  }
}

function parseSharesToCr(segmentWithoutParens: string, priceHigh?: number | null): number | null {
  if (typeof priceHigh !== "number" || !Number.isFinite(priceHigh) || priceHigh <= 0) {
    return null;
  }
  const withPrefix = segmentWithoutParens.match(
    /(?:aggregating\s+(?:up\s*to|upto)|up\s*to|upto|of)\s+([\d,]+)\s+equity\s+shares\b/i
  );
  const match =
    withPrefix ?? segmentWithoutParens.match(/([\d,]+)\s+equity\s+shares\b/i);
  if (!match) return null;
  const shares = Number.parseInt(match[1].replace(/,/g, ""), 10);
  if (!Number.isFinite(shares) || shares <= 0) return null;
  return roundTo4((shares * priceHigh) / 1e7);
}

export function parseNseIssueSizeSplit(
  rawValue: string,
  priceHigh?: number | null
): {
  freshIssueCr: number | null;
  ofsCr: number | null;
  parsed: boolean;
} {
  const text = rawValue.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return { freshIssueCr: null, ofsCr: null, parsed: false };

  const markers: Array<{ kind: "fresh" | "ofs"; index: number }> = [];
  const freshRegex = /\bfresh\s+issue\b/gi;
  const ofsRegex = /\boffer\s+for\s+sale\b|\bofs\b/gi;

  let m: RegExpExecArray | null;
  while ((m = freshRegex.exec(text)) !== null) {
    markers.push({ kind: "fresh", index: m.index });
  }
  while ((m = ofsRegex.exec(text)) !== null) {
    markers.push({ kind: "ofs", index: m.index });
  }

  if (markers.length === 0) {
    return { freshIssueCr: null, ofsCr: null, parsed: false };
  }

  markers.sort((a, b) => a.index - b.index);
  const hasFreshMarker = markers.some((mk) => mk.kind === "fresh");
  const hasOfsMarker = markers.some((mk) => mk.kind === "ofs");

  let freshIssueCr: number | null = null;
  let ofsCr: number | null = null;

  for (let i = 0; i < markers.length; i++) {
    const start = markers[i].index;
    const end = i + 1 < markers.length ? markers[i + 1].index : text.length;
    const slice = text.slice(start, end);
    const amountCr =
      parseAmountToCr(slice) ??
      parseSharesToCr(stripParentheticals(slice), priceHigh);
    if (amountCr === null) continue;
    if (markers[i].kind === "fresh" && freshIssueCr === null) {
      freshIssueCr = amountCr;
    } else if (markers[i].kind === "ofs" && ofsCr === null) {
      ofsCr = amountCr;
    }
  }

  if (freshIssueCr !== null && ofsCr === null && !hasOfsMarker) {
    ofsCr = 0;
  } else if (ofsCr !== null && freshIssueCr === null && !hasFreshMarker) {
    freshIssueCr = 0;
  }

  return {
    freshIssueCr,
    ofsCr,
    parsed: freshIssueCr !== null || ofsCr !== null
  };
}

function parseNseFaceValue(rawValue: string): number | undefined {
  const text = rawValue.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const match = text.match(/(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d+)?)/i);
  if (!match) return undefined;
  const parsed = Number.parseFloat(match[1].replace(/,/g, ""));
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function stripSurroundingQuotesAndSpaces(input: string): string {
  return input.replace(/^[\s"'“”]+|[\s"'“”]+$/g, "").trim();
}

export function parseNseBrlms(rawValue: string): string[] {
  const text = stripSurroundingQuotesAndSpaces(
    stripHtml(rawValue).replace(/\u00a0/g, " ").replace(/\s+/g, " ")
  );
  if (!text) return [];
  const parts = text.split(/[,;]|\s+and\s+/i);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const cleaned = stripSurroundingQuotesAndSpaces(
      stripSurroundingQuotesAndSpaces(part).replace(/\.+$/, "")
    );
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (lower === "-" || lower === "na" || lower === "n/a" || lower === "nil" || lower === "none") {
      continue;
    }
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
  }
  return out;
}

function parseNseBidCloseTimeIst(rawValue: string): string | undefined {
  const text = rawValue.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const match = text.match(
    /bidding\s+timings?\s+on\s+issue\s+closure\s+(?:up\s*to|upto|till|until)\s+(\d{1,2})\s*[:.]\s*(\d{2})\s*(a\.?\s*m\.?|p\.?\s*m\.?)/i
  );
  if (!match) return undefined;
  return normalizeTimeTo24h(match[1], match[2], match[3]);
}

function parseNseUpiCutoffTimeIst(rawValue: string): string | undefined {
  const text = rawValue.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const match = text.match(/(\d{1,2})\s*[:.]\s*(\d{2})\s*(a\.?\s*m\.?|p\.?\s*m\.?)/i);
  if (!match) return undefined;
  return normalizeTimeTo24h(match[1], match[2], match[3]);
}

function inspectNseRhpArchiveValue(rawValue: string): {
  rhpArchiveFound: boolean;
  rhpArchiveHost?: string;
} {
  const text = rawValue.replace(/\u00a0/g, " ").trim();
  if (!text) return { rhpArchiveFound: false };
  const urlMatch = text.match(/https?:\/\/[^\s"'<>]+/i);
  const candidate = urlMatch ? urlMatch[0] : text;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") {
      return { rhpArchiveFound: false, rhpArchiveHost: parsed.hostname.toLowerCase() };
    }
    if (parsed.username || parsed.password || parsed.port) {
      return { rhpArchiveFound: false, rhpArchiveHost: parsed.hostname.toLowerCase() };
    }
    const host = parsed.hostname.toLowerCase();
    if (host === ALLOWED_NSE_ARCHIVE_HOST) {
      return { rhpArchiveFound: true, rhpArchiveHost: host };
    }
    return { rhpArchiveFound: false, rhpArchiveHost: host };
  } catch {
    return { rhpArchiveFound: false };
  }
}

/**
 * Parses NSE `GET /api/ipo-detail?symbol=<SYMBOL>&series=<SERIES>` JSON (`issueInfo.dataList`).
 * Matches `title` by trim+lowercase, never throws on missing/null values, and NEVER returns the
 * raw Red Herring Prospectus URL (only host + boolean `rhpArchiveFound`).
 */
export function parseNseIpoDetailJson(
  jsonText: string,
  target: {
    symbol: string;
    series: string;
    companyName: string;
    boardType?: BoardType;
    smeExchange?: SmeExchange;
    priceHigh?: number | null;
  },
  log?: (line: string) => void
): NseIpoDetailRecord | null {
  if (!jsonText || !jsonText.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) return null;
  const root = parsed as Record<string, unknown>;
  const issueInfo =
    typeof root.issueInfo === "object" && root.issueInfo !== null
      ? (root.issueInfo as Record<string, unknown>)
      : null;
  const dataList = issueInfo && Array.isArray(issueInfo.dataList) ? issueInfo.dataList : null;
  if (!dataList || dataList.length === 0) return null;

  const symbol = sanitizeNseSymbol(target.symbol) ?? target.symbol.trim().toUpperCase();
  const series = target.series.trim().toUpperCase();
  if (!symbol || !series) return null;

  let faceValue: number | undefined;
  let issueSizeRaw: string | undefined;
  let issueSizeParsed = false;
  let freshIssueCr: number | null = null;
  let ofsCr: number | null = null;
  let brlms: string[] | undefined;
  let registrarRaw: string | undefined;
  let detectedRegistrarName: string | undefined;
  let bidCloseTimeIst: string | undefined;
  let upiCutoffTimeIst: string | undefined;
  let rhpArchiveFound = false;
  let rhpArchiveHost: string | undefined;
  let matchedAnyTitle = false;

  for (const entry of dataList) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const rawTitle = typeof row.title === "string" ? row.title.trim().toLowerCase() : "";
    const rawValue = typeof row.value === "string" ? row.value.trim() : "";
    if (!rawTitle || !rawValue) continue;

    if (rawTitle.includes("face value")) {
      matchedAnyTitle = true;
      const fv = parseNseFaceValue(rawValue);
      if (fv !== undefined) faceValue = fv;
      continue;
    }

    if (rawTitle.includes("issue size")) {
      matchedAnyTitle = true;
      issueSizeRaw = rawValue;
      const split = parseNseIssueSizeSplit(rawValue, target.priceHigh);
      freshIssueCr = split.freshIssueCr;
      ofsCr = split.ofsCr;
      issueSizeParsed = split.parsed;
      if (!split.parsed) {
        log?.(
          JSON.stringify({
            event: "nse_issue_size_unparsed",
            symbol,
            series,
            raw: rawValue.slice(0, 300)
          })
        );
      }
      continue;
    }

    if (rawTitle.includes("book running lead manager") || rawTitle === "brlm") {
      matchedAnyTitle = true;
      const parsedBrlms = parseNseBrlms(rawValue);
      if (parsedBrlms.length > 0) brlms = parsedBrlms;
      continue;
    }

    if (rawTitle.includes("name of the registrar") || rawTitle === "registrar") {
      matchedAnyTitle = true;
      const cleanedReg = stripHtml(rawValue).replace(/\s+/g, " ").trim();
      if (cleanedReg && cleanedReg !== "-" && cleanedReg.toLowerCase() !== "n/a") {
        registrarRaw = cleanedReg;
        const detected = detectRegistrar(cleanedReg);
        if (detected) {
          detectedRegistrarName = detected.name;
        }
      }
      continue;
    }

    if (rawTitle.includes("ipo market timings") || rawTitle.includes("market timings")) {
      matchedAnyTitle = true;
      const closeTime = parseNseBidCloseTimeIst(rawValue);
      if (closeTime) bidCloseTimeIst = closeTime;
      continue;
    }

    if (
      rawTitle.includes("cut-off time for upi mandate") ||
      rawTitle.includes("cutoff time for upi mandate") ||
      rawTitle.includes("upi mandate confirmation")
    ) {
      matchedAnyTitle = true;
      const upiTime = parseNseUpiCutoffTimeIst(rawValue);
      if (upiTime) upiCutoffTimeIst = upiTime;
      continue;
    }

    if (rawTitle.includes("red herring prospectus")) {
      matchedAnyTitle = true;
      const archive = inspectNseRhpArchiveValue(rawValue);
      rhpArchiveFound = archive.rhpArchiveFound;
      rhpArchiveHost = archive.rhpArchiveHost;
      continue;
    }
  }

  if (!matchedAnyTitle) return null;

  return {
    symbol,
    series,
    companyName: target.companyName,
    ...(target.boardType ? { boardType: target.boardType } : {}),
    ...(target.smeExchange ? { smeExchange: target.smeExchange } : {}),
    ...(faceValue !== undefined ? { faceValue } : {}),
    ...(issueSizeRaw !== undefined ? { issueSizeRaw } : {}),
    issueSizeParsed,
    freshIssueCr,
    ofsCr,
    ...(brlms !== undefined ? { brlms } : {}),
    ...(registrarRaw !== undefined ? { registrarRaw } : {}),
    ...(detectedRegistrarName !== undefined ? { detectedRegistrarName } : {}),
    ...(bidCloseTimeIst !== undefined ? { bidCloseTimeIst } : {}),
    ...(upiCutoffTimeIst !== undefined ? { upiCutoffTimeIst } : {}),
    rhpArchiveFound,
    ...(rhpArchiveHost !== undefined ? { rhpArchiveHost } : {})
  };
}
