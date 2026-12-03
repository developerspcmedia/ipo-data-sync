import { normalizeDateString, parseNseUpdateTimeIstMs } from "../dates.js";
import {
  cleanCompanyName,
  detectBoardType,
  isPlaceholderCompanyName,
  isWithdrawnOrCancelled
} from "../normalize.js";
import type {
  BoardType,
  IpoStatus,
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

/**
 * Parses NSE `GET /api/ipo-bid-details?symbol=<SYMBOL>&series=<SERIES>` JSON:
 * `{ "data": [ headerRow, { category, noOfSharesOffered, noOfTime, noOfsharesBid, srNo }, ... ],
 *    "updateTime": "Updated as on 02-Dec-2026 10:20:11 hrs" }`
 *
 * - Always skips the FIRST element of `data` (header row of strings).
 * - Uses `Number()` for numeric values (supports scientific notation like `"3.3902247E7"`).
 * - Identifies rows by `srNo` first ("1"=QIB, "2"=NII, "2.1"=bNII, "2.2"=sNII, "3"=Retail,
 *   null/"" + category "Total"=Total), with category text fallback.
 * - Ignores sub-rows like `1(a)`, `2.1(a)`, `3(a)` and empty `noOfTime` rows.
 * - Rounds `noOfTime` to 2 decimals and parses `updateTime` as IST.
 */
export function parseNseBidDetailsPayload(
  jsonText: string,
  target: { symbol: string; companyName: string; boardType?: BoardType; smeExchange?: SmeExchange },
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
  let totalSharesOffered: number | undefined;
  let totalSharesBid: number | undefined;
  let matchedCategories = 0;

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

    // Ignore sub-rows such as "1(a)", "2.1(a)", "3(a)"
    if (/\([^)]*\)/.test(rawSrNo)) continue;

    const offered = parseNseNumericString(
      row.noOfSharesOffered ?? row.sharesOffered ?? row.offeredShares
    );
    const bid = parseNseNumericString(
      row.noOfsharesBid ?? row.noOfSharesBid ?? row.sharesBid ?? row.cumBidQuantity ?? row.bidQuantity
    );
    const rawTimes = parseNseNumericString(
      row.noOfTime ?? row.noOfTimes ?? row.times ?? row.subscription ?? row.bidTimes
    );

    const isTotalRow =
      rawSrNo === "" && /^\s*(?:grand\s+)?total\b|\boverall\b/i.test(rawCat);

    // Record Total row share counts (including scientific notation like "3.3902247E7")
    if (isTotalRow) {
      if (offered !== undefined) totalSharesOffered = offered;
      if (bid !== undefined) totalSharesBid = bid;
    }

    // Use noOfTime rounded to 2 decimals; for Total row also support bid / offered if noOfTime is blank
    let subVal: number | undefined;
    if (rawTimes !== undefined) {
      subVal = roundTo2(rawTimes);
    } else if (isTotalRow && offered !== undefined && offered > 0 && bid !== undefined) {
      subVal = roundTo2(bid / offered);
    }

    if (subVal === undefined) continue;

    // 1. Primary identification by srNo
    if (rawSrNo === "1") {
      if (qibSubX === undefined) {
        qibSubX = subVal;
        matchedCategories += 1;
      }
      continue;
    }
    if (rawSrNo === "2") {
      if (niiSubX === undefined) {
        niiSubX = subVal;
        matchedCategories += 1;
      }
      continue;
    }
    if (rawSrNo === "2.1") {
      if (bNiiSubX === undefined) {
        bNiiSubX = subVal;
        matchedCategories += 1;
      }
      continue;
    }
    if (rawSrNo === "2.2") {
      if (sNiiSubX === undefined) {
        sNiiSubX = subVal;
        matchedCategories += 1;
      }
      continue;
    }
    if (rawSrNo === "3") {
      if (retailSubX === undefined) {
        retailSubX = subVal;
        matchedCategories += 1;
      }
      continue;
    }
    if (isTotalRow) {
      if (totalSubX === undefined) {
        totalSubX = subVal;
      }
      continue;
    }

    // 2. Fallback identification by category text
    if (!rawCat) continue;
    const lower = rawCat.toLowerCase();
    if (/\bqib\b|qualified\s+institutional/i.test(lower)) {
      if (qibSubX === undefined) {
        qibSubX = subVal;
        matchedCategories += 1;
      }
    } else if (
      /\bsnii\b|\bshni\b|small\s+nii|below\s*10|<\s*10|2\s*(?:lakh|lac).*10\s*(?:lakh|lac)|up\s*to\s*10/i.test(
        lower
      )
    ) {
      if (sNiiSubX === undefined) {
        sNiiSubX = subVal;
        matchedCategories += 1;
      }
    } else if (
      /\bbnii\b|\bbhni\b|big\s+nii|above\s*(?:rs\.?\s*)?10|>\s*10|more\s+than\s*10/i.test(lower)
    ) {
      if (bNiiSubX === undefined) {
        bNiiSubX = subVal;
        matchedCategories += 1;
      }
    } else if (/\bnii\b|non[\s-]+institutional|\bhni\b/i.test(lower)) {
      if (niiSubX === undefined) {
        niiSubX = subVal;
        matchedCategories += 1;
      }
    } else if (/\bretail\b|\brii\b/i.test(lower)) {
      if (retailSubX === undefined) {
        retailSubX = subVal;
        matchedCategories += 1;
      }
    } else if (/\bemployee\b|\bemp\b/i.test(lower)) {
      if (employeeSubX === undefined) {
        employeeSubX = subVal;
      }
    } else if (/^\s*(?:grand\s+)?total\b|\boverall\b/i.test(lower)) {
      if (totalSubX === undefined) {
        totalSubX = subVal;
      }
    }
  }

  // Require at least 2 recognized category rows (or 1 category row + total) to qualify as valid bid details JSON
  const hasValidCategoryPayload =
    matchedCategories >= 2 || (matchedCategories >= 1 && totalSubX !== undefined);
  if (!hasValidCategoryPayload) return null;

  const parsedUpdateMs = updateTimeRaw ? parseNseUpdateTimeIstMs(updateTimeRaw, nowMs) : null;
  const companyName = cleanCompanyName(target.companyName || target.symbol);
  if (isPlaceholderCompanyName(companyName)) return null;

  const boardType: BoardType = target.boardType ?? "MAINBOARD";
  const smeExchange: SmeExchange | undefined =
    target.smeExchange ?? (boardType === "SME" ? "NSE_SME" : undefined);

  const record: RawSubscriptionRecord = {
    companyName,
    boardType,
    ...(smeExchange !== undefined ? { smeExchange } : {}),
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

  return {
    record,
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
