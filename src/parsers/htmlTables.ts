import * as cheerio from "cheerio";
import {
  DAY_MS,
  formatIstShortDate,
  normalizeDateAfterAnchor,
  normalizeDateString,
  parseDateRange,
  parseFlexibleDateMs,
  parseOrdinalIstTimestampMs,
  splitConcatenatedSubTotalAndTimestamp,
  startOfIstDayMs
} from "../dates.js";
import {
  cleanCompanyName,
  decodeCfEmail,
  detectBoardType,
  detectExplicitBoardType,
  detectSmeExchange,
  hasUncleanNameArtifacts,
  inferBoardTypeFromMinApplication,
  isPlaceholderCompanyName,
  isWithdrawnOrCancelled,
  normalizeCompanyKey,
  parseInvestorGainNameBadge
} from "../normalize.js";
import { isBlockedRegistrarUrl } from "../registrars.js";
import type {
  AnchorInvestorEntry,
  BoardType,
  BoardTypeConfidence,
  DailySubscriptionEntry,
  IpoStatus,
  RawIpoRecord,
  RawSubscriptionRecord,
  SmeExchange,
  SubscriptionColumnsDebugInfo,
  SubscriptionDebugRow
} from "../types.js";
import {
  parseInteger,
  parseIssueSizeCr,
  parseLotSize,
  parseNumericValue,
  parsePriceBand,
  parseSubscriptionX,
  sanitizeHttpUrl
} from "./helpers.js";

export const RECENT_LISTING_FILTER_DAYS = 14;

const SORT_GLYPHS_REGEX = /[\u2190-\u21FF\u25B2-\u25BC\u25C0\u25B6\u25C4\u25BA\u2B05-\u2B07]+/g;

function normalizeHeader(text: string): string {
  return text
    .replace(SORT_GLYPHS_REGEX, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Normalizes a subscription table header per specification:
 * strips every character that is not a letter or digit (`[^A-Za-z0-9]`) and uppercases it.
 */
export function normalizeSubscriptionHeader(text: string): string {
  return text.replace(/[^A-Za-z0-9]+/g, "").toUpperCase();
}

/**
 * Extracts numeric InvestorGain report ID from an anchor href such as
 * "/subscription/foodlink-fb-ipo/1810/" or "/gmp/mahanadi-coalfields-ipo/2401/".
 */
export function extractInvestorGainIdFromHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed) return undefined;
  const match = trimmed.match(/\/(\d+)\/?(?:[?#].*)?$/);
  return match ? match[1] : undefined;
}

/**
 * Extracts a safe relative InvestorGain subscription detail path
 * (e.g. "/subscription/foodlink-fb-ipo/1810/"). Never accepts "/gmp/" paths or foreign origins.
 */
export function extractInvestorGainSubscriptionPathFromHref(
  href: string | undefined
): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed) return undefined;
  let pathOnly = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!/^(?:www\.)?investorgain\.com$/i.test(parsed.hostname)) return undefined;
      pathOnly = parsed.pathname;
    } catch {
      return undefined;
    }
  } else {
    pathOnly = trimmed.split(/[?#]/)[0] ?? "";
  }
  if (!/^\/subscription\/[a-z0-9-]+\/\d+\/?$/i.test(pathOnly)) {
    return undefined;
  }
  return pathOnly.endsWith("/") ? pathOnly : `${pathOnly}/`;
}

/**
 * Strips any GMP text snippets (e.g. "GMP:₹3 (1.57%)") so GMP values are never parsed or logged.
 * Uses word-boundary `\bgmp\b` so legacy InvestorGain status suffixes like "SMEGM"/"IPOGM" remain intact.
 */
function stripGmpText(raw: string): string {
  return raw
    .replace(/\bgmp\s*[:\-–—]?\s*(?:₹|Rs\.?)?\s*[+-]?\d*(?:\.\d+)?\s*(?:\([^)]*\))?/gi, " ")
    .replace(/\bgrey\s*market(?:\s*premium)?[^|,\n]*/gi, " ")
    .replace(/\bgray\s*market(?:\s*premium)?[^|,\n]*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Reads all nested text nodes inside a table cell while decoding any Cloudflare
 * `<a class="__cf_email__" data-cfemail="...">` elements into plaintext (e.g. "L@134").
 */
function extractCellTextWithCfEmail($: cheerio.CheerioAPI, cellEl: any): string {
  const $clone = $(cellEl).clone();
  const selfHex = $clone.attr("data-cfemail");
  if (selfHex) {
    const decoded = decodeCfEmail(selfHex);
    if (decoded !== null) {
      return decoded.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    }
  }
  $clone.find("[data-cfemail]").each((_, el) => {
    const hex = $(el).attr("data-cfemail");
    const decoded = decodeCfEmail(hex);
    if (decoded !== null) {
      $(el).replaceWith(decoded);
    }
  });
  $clone.find("br").replaceWith(" ");
  return $clone.text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Extracts visible text from a table cell while removing any `<small>` or inline GMP text
 * so GMP values are never parsed, logged, or stored.
 */
function extractCellTextWithoutGmp($: cheerio.CheerioAPI, cellEl: any): string {
  const $clone = $(cellEl).clone();
  $clone.find("small").each((_, el) => {
    const text = $(el).text();
    if (/\bgmp\b/i.test(text) || /grey\s*market|gray\s*market/i.test(text)) {
      $(el).remove();
    }
  });
  $clone.find("[data-cfemail]").each((_, el) => {
    const hex = $(el).attr("data-cfemail");
    const decoded = decodeCfEmail(hex);
    if (decoded !== null) {
      $(el).replaceWith(decoded);
    }
  });
  $clone.find("br").replaceWith(" ");
  return stripGmpText($clone.text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim());
}

/**
 * Extracts a date token from an InvestorGain catalog date cell such as
 * `<td data-label="Open">19-Nov<br><small>Thu</small></td>`, dropping non-year `<small>` notes.
 */
function extractDateCellText($: cheerio.CheerioAPI, cellEl: any): string {
  const $clone = $(cellEl).clone();
  $clone.find("small").each((_, el) => {
    const text = $(el).text().replace(/\u00a0/g, " ").trim();
    if (!/^20\d{2}$/.test(text)) {
      $(el).remove();
    }
  });
  $clone.find("br").replaceWith(" ");
  const primary = $clone.text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (primary) return primary;
  const $fallback = $(cellEl).clone();
  $fallback.find("br").replaceWith(" ");
  return $fallback.text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function mapStatusHint(raw: string): IpoStatus | undefined {
  const s = raw.toLowerCase().trim();
  if (!s) return undefined;
  if (s.includes("open") || s.includes("live")) return "LIVE";
  if (s.includes("pre")) return "PRE_APPLY";
  if (s.includes("upcoming") || s.includes("announce")) return "UPCOMING";
  if (s.includes("close") || s.includes("list") || s.includes("allot")) return "CLOSED";
  return undefined;
}

function mapInvestorGainStatusCode(raw: string): IpoStatus | undefined {
  const upper = raw.trim().toUpperCase();
  if (!upper) return undefined;
  if (upper === "O" || upper === "CT" || upper === "OPEN" || upper === "LIVE") return "LIVE";
  if (upper === "U" || upper === "UPCOMING") return "UPCOMING";
  if (
    upper === "C" ||
    upper === "L" ||
    upper === "LT" ||
    upper === "A" ||
    upper === "CLOSED" ||
    upper === "LISTED" ||
    upper === "ALLOTMENT"
  ) {
    return "CLOSED";
  }
  return mapStatusHint(raw);
}

/**
 * Extracts official listing price from Cloudflare-encoded `L@<price>` tokens (e.g. `data-cfemail`
 * decoding to `L@134.00`) or plaintext `L@134` inside an InvestorGain Name cell.
 */
function extractListingPriceFromCell($: cheerio.CheerioAPI, cellEl: any): number | undefined {
  let found: number | undefined;
  $(cellEl)
    .find("[data-cfemail]")
    .each((_, el) => {
      if (found !== undefined) return;
      const decoded = decodeCfEmail($(el).attr("data-cfemail"));
      if (!decoded) return;
      const m = decoded.match(/L\s*@\s*(?:₹|Rs\.?\s*)?(\d+(?:,\d+)*(?:\.\d+)?)/i);
      if (m) {
        const val = Number.parseFloat(m[1].replace(/,/g, ""));
        if (Number.isFinite(val) && val > 0) {
          found = val;
        }
      }
    });
  if (found !== undefined) return found;

  const textWithoutGmp = extractCellTextWithoutGmp($, cellEl);
  const m = textWithoutGmp.match(/L\s*@\s*(?:₹|Rs\.?\s*)?(\d+(?:,\d+)*(?:\.\d+)?)/i);
  if (m) {
    const val = Number.parseFloat(m[1].replace(/,/g, ""));
    if (Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  return undefined;
}

interface ParsedInvestorGainNameCell {
  companyName: string;
  boardType?: BoardType;
  smeExchange?: SmeExchange;
  statusHint?: IpoStatus;
  investorgainId?: string;
  subscriptionPagePath?: string;
  listingPrice?: number;
  rawNameForLog: string;
}

/**
 * Parses an InvestorGain Name `<td>` cell:
 * - Name = `title` attribute (or text) of the FIRST non-cfemail `<a>`, never full cell text
 *   (which also contains GMP text).
 * - `investorgainId` = numeric ID from the first `<a>` href (e.g. ".../1810/" -> "1810").
 * - `subscriptionPagePath` = safe `/subscription/<slug>/<id>/` path when present (never `/gmp/`).
 * - `boardType` = from first badge span: "IPO" -> MAINBOARD; any badge containing "SME" -> SME.
 * - `smeExchange` = "NSE_SME" or "BSE_SME" when the badge specifies NSE SME / BSE SME.
 * - Other badge (O, U, CT, L, ...) = `statusHint` only.
 * - Optional `listingPrice` decoded from Cloudflare `data-cfemail` (`L@<price>`) on catalog page.
 * - Falls back to cleaned cell text (with GMP stripped) when no `<a>` exists.
 */
function parseInvestorGainNameCell(
  $: cheerio.CheerioAPI,
  cellEl: any,
  options: { extractListingPrice: boolean }
): ParsedInvestorGainNameCell {
  const $cell = $(cellEl);
  const $firstLink = $cell.find("a:not(.__cf_email__)").first();
  const firstHref = $firstLink.attr("href");
  const investorgainId = extractInvestorGainIdFromHref(firstHref);
  const subscriptionPagePath = extractInvestorGainSubscriptionPathFromHref(firstHref);
  const listingPrice = options.extractListingPrice
    ? extractListingPriceFromCell($, cellEl)
    : undefined;

  // Read boardType from first badge span ("IPO" = MAINBOARD; contains "SME" = SME)
  // and statusHint from other badge spans (O, U, CT, L, ...).
  const badgeSpans = $cell.find("span.badge").toArray();
  const fallbackSpans =
    badgeSpans.length > 0
      ? badgeSpans
      : $cell
          .find("span")
          .filter(
            (_, el) =>
              $(el).closest("a").length === 0 &&
              $(el).find("small, [data-cfemail]").length === 0
          )
          .toArray();

  let badgeBoardType: BoardType | undefined;
  let badgeSmeExchange: SmeExchange | undefined;
  let statusHint: IpoStatus | undefined;

  for (const spanEl of fallbackSpans) {
    const text = $(spanEl).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    if (!text || /\bgmp\b/i.test(text)) continue;
    const upper = text.toUpperCase();
    if (badgeSmeExchange === undefined) {
      badgeSmeExchange = detectSmeExchange(text);
    }
    if (badgeBoardType === undefined) {
      if (upper.includes("SME")) {
        badgeBoardType = "SME";
        continue;
      }
      if (upper === "IPO" || upper === "MAINBOARD" || upper === "MAIN BOARD") {
        badgeBoardType = "MAINBOARD";
        continue;
      }
    }
    if (statusHint === undefined) {
      statusHint = mapInvestorGainStatusCode(text);
    }
  }

  if ($firstLink.length > 0) {
    const titleAttr = ($firstLink.attr("title") ?? "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const textAttr = $firstLink.text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    const rawAnchorName = titleAttr || textAttr;
    const parsedAnchor = parseInvestorGainNameBadge(rawAnchorName);
    const smeExchange = badgeSmeExchange ?? parsedAnchor.smeExchange;

    return {
      companyName: parsedAnchor.companyName,
      boardType: badgeBoardType ?? parsedAnchor.boardType,
      ...(smeExchange !== undefined ? { smeExchange } : {}),
      statusHint: statusHint ?? mapInvestorGainStatusCode(parsedAnchor.statusLetter ?? ""),
      investorgainId,
      ...(subscriptionPagePath !== undefined ? { subscriptionPagePath } : {}),
      listingPrice: listingPrice ?? (options.extractListingPrice ? parsedAnchor.listingPrice : undefined),
      rawNameForLog: stripGmpText(rawAnchorName)
    };
  }

  // Fallback when cell has no <a> link (plain text / legacy table rows)
  const rawCellText = extractCellTextWithoutGmp($, cellEl);
  const parsed = parseInvestorGainNameBadge(rawCellText);
  const smeExchange = badgeSmeExchange ?? parsed.smeExchange;
  return {
    companyName: parsed.companyName,
    boardType: badgeBoardType ?? parsed.boardType,
    ...(smeExchange !== undefined ? { smeExchange } : {}),
    statusHint: statusHint ?? mapInvestorGainStatusCode(parsed.statusLetter ?? ""),
    investorgainId,
    ...(subscriptionPagePath !== undefined ? { subscriptionPagePath } : {}),
    listingPrice: listingPrice ?? (options.extractListingPrice ? parsed.listingPrice : undefined),
    rawNameForLog: rawCellText
  };
}

function extractTableStructure(
  $: cheerio.CheerioAPI,
  $table: cheerio.Cheerio<any>
): { headers: string[]; bodyRows: any[] } | null {
  const rows = $table.find("tr").toArray();
  if (rows.length < 2) return null;

  let headerRowIndex = 0;
  let headers: string[] = [];

  const theadCells = $table.find("thead tr").first().find("th, td").toArray();
  if (theadCells.length >= 2) {
    headers = theadCells.map((el) => $(el).text().replace(/\s+/g, " ").trim());
    headerRowIndex = $table.find("thead tr").length;
  } else {
    for (let i = 0; i < Math.min(rows.length, 3); i++) {
      const cells = $(rows[i]).find("th, td").toArray();
      if (cells.length >= 2) {
        headers = cells.map((el) => $(el).text().replace(/\s+/g, " ").trim());
        headerRowIndex = i + 1;
        break;
      }
    }
  }

  if (headers.length < 2) return null;

  const bodyRows =
    $table.find("tbody tr").length > 0
      ? $table.find("tbody tr").toArray()
      : rows.slice(headerRowIndex);

  return { headers, bodyRows };
}

/**
 * Returns true ONLY if the HTML contains at least one <table> element.
 * Used to guarantee Gemini fallback is never called on Next.js/shell pages with zero tables.
 */
export function hasHtmlTable(html: string): boolean {
  if (!html.trim()) return false;
  const $ = cheerio.load(html);
  return $("table").length > 0;
}

/**
 * A) IPOWatch Upcoming: https://ipowatch.in/upcoming-ipo-list/
 * Two <table>s with header:
 *   Company | Dates | Price Band | Min Lot | Subscription | Status | Action
 * Example:
 *   "Matangi Rubber | 1 Dec 2026 – 3 Dec 2026 | ₹163.00 - ₹172.00 | 87 | — | Upcoming | —"
 */
export function parseIpoWatchUpcomingHtml(
  html: string,
  sourceName: string = "ipowatch_upcoming",
  nowMs: number = Date.now()
): { ipoRecords: RawIpoRecord[]; subscriptionRecords: RawSubscriptionRecord[] } {
  if (!html.trim()) return { ipoRecords: [], subscriptionRecords: [] };
  const $ = cheerio.load(html);

  const ipoRecords: RawIpoRecord[] = [];
  const subscriptionRecords: RawSubscriptionRecord[] = [];

  let tableIdx = 0;

  // NEVER inspect page headings (<h1>..<h6>) for boardType: page titles often contain both
  // "Mainboard" and "SME" and misclassify Mainboard IPOs as SME.
  $("table").each((_, el) => {
    const currentTableIdx = tableIdx;
    tableIdx += 1;

    const $table = $(el);
    const structure = extractTableStructure($, $table);
    if (!structure) return;

    const { headers, bodyRows } = structure;
    const normHeaders = headers.map(normalizeHeader);

    const colCompany = normHeaders.findIndex(
      (h) => h.includes("company") || h === "ipo" || h === "ipo name" || h === "name"
    );
    const colDates = normHeaders.findIndex(
      (h) => h === "dates" || h === "date" || h.includes("ipo date") || h.includes("issue date")
    );
    const colPrice = normHeaders.findIndex((h) => h.includes("price") || h.includes("band"));
    const colLot = normHeaders.findIndex((h) => h.includes("lot") || h.includes("min qty"));
    const colSub = normHeaders.findIndex((h) => h.includes("sub"));
    const colStatus = normHeaders.findIndex((h) => h.includes("status"));
    const colRegistrar = normHeaders.findIndex((h) => h.includes("registrar"));

    if (colCompany === -1 || (colDates === -1 && colPrice === -1)) return;

    for (const rowEl of bodyRows) {
      const cells = $(rowEl).find("td").toArray();
      if (cells.length < 2 || colCompany >= cells.length) continue;

      const rawName = $(cells[colCompany]).text().replace(/\s+/g, " ").trim();
      const companyName = cleanCompanyName(rawName);
      if (isPlaceholderCompanyName(companyName)) continue;

      const datesCell =
        colDates !== -1 && colDates < cells.length
          ? $(cells[colDates]).text().replace(/\s+/g, " ").trim()
          : "";
      const { openDate, closeDate } = parseDateRange(datesCell, nowMs);

      const priceCell =
        colPrice !== -1 && colPrice < cells.length
          ? $(cells[colPrice]).text().replace(/\s+/g, " ").trim()
          : "";
      const { priceLow, priceHigh } = parsePriceBand(priceCell);

      // Min Lot: a lot of 1 or "—" means unknown
      const lotCell =
        colLot !== -1 && colLot < cells.length
          ? $(cells[colLot]).text().replace(/\s+/g, " ").trim()
          : "";
      const lotSize = parseLotSize(lotCell, 2);

      // Board type trust order on IPOWatch upcoming:
      // 1. Explicit board marker in company name
      // 2. Check (c) minimum application = lotSize * priceHigh (<= 20,000 MAINBOARD, >= 80,000 SME)
      //    — overrides weak table-position hint (d). Skipped if lot is 1 or unknown.
      // 3. Weak hint (d): table 0 = MAINBOARD, table 1 = SME
      const explicitNameBoard = detectExplicitBoardType(rawName);
      const minAppBoard = inferBoardTypeFromMinApplication(lotSize, priceHigh);
      let boardType: BoardType;
      let boardTypeConfidence: BoardTypeConfidence;
      if (explicitNameBoard) {
        boardType = explicitNameBoard;
        boardTypeConfidence = "explicit";
      } else if (minAppBoard) {
        boardType = minAppBoard;
        boardTypeConfidence = "min_app";
      } else {
        boardType = currentTableIdx === 1 ? "SME" : "MAINBOARD";
        boardTypeConfidence = "weak_hint";
      }

      const statusCell =
        colStatus !== -1 && colStatus < cells.length
          ? $(cells[colStatus]).text().replace(/\s+/g, " ").trim()
          : "";
      const statusHint = mapStatusHint(statusCell);
      const isWithdrawn = isWithdrawnOrCancelled(rawName, statusCell) || undefined;

      let registrarName: string | undefined;
      let registrarUrl: string | undefined;
      if (colRegistrar !== -1 && colRegistrar < cells.length) {
        const $regCell = $(cells[colRegistrar]);
        const text = $regCell.text().replace(/\s+/g, " ").trim();
        if (text && !/^([\-–—]+|na|n\/a|tba)$/i.test(text)) {
          registrarName = text;
        }
        const href = $regCell.find("a").first().attr("href");
        const sanitized = sanitizeHttpUrl(href);
        if (sanitized && !isBlockedRegistrarUrl(sanitized)) {
          registrarUrl = sanitized;
        }
      }

      ipoRecords.push({
        companyName,
        boardType,
        boardTypeConfidence,
        source: sourceName,
        isAuthoritative: false,
        isWithdrawn,
        statusHint,
        openDate,
        closeDate,
        priceLow,
        priceHigh,
        lotSize,
        ...(registrarName ? { registrarName } : {}),
        ...(registrarUrl ? { registrarUrl } : {})
      });

      // Subscription: "—" means unknown, NOT 0
      if (colSub !== -1 && colSub < cells.length) {
        const subCell = $(cells[colSub]).text().replace(/\s+/g, " ").trim();
        const totalSubX = parseSubscriptionX(subCell);
        if (totalSubX !== undefined) {
          subscriptionRecords.push({
            companyName,
            boardType,
            source: sourceName,
            isAuthoritative: false,
            totalSubX,
            subUpdatedAtMs: nowMs
          });
        }
      }
    }
  });

  return { ipoRecords, subscriptionRecords };
}

function parseSingleListedPrice(raw: string): number | undefined {
  const cleaned = raw
    .replace(/\([^)]*\)/g, " ")
    .replace(/₹|Rs\.?/gi, " ")
    .replace(/,/g, "")
    .trim();
  if (!cleaned || /^([\-–—]+|na|n\/a|tba|nil|none)$/i.test(cleaned)) {
    return undefined;
  }
  const match = cleaned.match(/(\d+(?:\.\d+)?)/);
  if (!match) return undefined;
  const val = Number.parseFloat(match[1]);
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

/**
 * IPOWatch Listed IPOs table (table index 1) from:
 *   https://ipowatch.in/ipo-grey-market-premium-latest-ipo-gmp/
 * Columns read: ONLY Company | List Date | Issue Price | List Price.
 * Completely ignores table index 0 and all GMP / gain / return columns.
 * Keeps every listing within the last 14 days (IST).
 */
export function parseIpoWatchListedHtml(
  html: string,
  sourceName: string = "ipowatch_listed",
  nowMs: number = Date.now()
): { ipoRecords: RawIpoRecord[]; subscriptionRecords: RawSubscriptionRecord[] } {
  if (!html.trim()) return { ipoRecords: [], subscriptionRecords: [] };
  const $ = cheerio.load(html);

  const $table = $("table").eq(1);
  if ($table.length === 0) {
    return { ipoRecords: [], subscriptionRecords: [] };
  }

  const structure = extractTableStructure($, $table);
  if (!structure) {
    return { ipoRecords: [], subscriptionRecords: [] };
  }

  const { headers, bodyRows } = structure;
  const normHeaders = headers.map(normalizeHeader);

  const colCompany = normHeaders.findIndex(
    (h) =>
      !h.includes("gmp") &&
      (h.includes("company") || h === "ipo" || h === "ipo name" || h === "name")
  );
  const colListDate = normHeaders.findIndex(
    (h) =>
      h.includes("list date") ||
      h.includes("listing date") ||
      h.includes("listed on") ||
      h === "date"
  );
  const colIssuePrice = normHeaders.findIndex(
    (h) =>
      !h.includes("gmp") &&
      !h.includes("list") &&
      !h.includes("est") &&
      (h.includes("issue price") || h.includes("ipo price") || h === "price" || h.includes("price"))
  );
  const colListPrice = normHeaders.findIndex(
    (h) =>
      !h.includes("gmp") &&
      !h.includes("gain") &&
      (h.includes("list price") ||
        h.includes("listing price") ||
        h.includes("listed price") ||
        h.includes("listed at") ||
        h === "listing")
  );

  if (colCompany === -1 || colListDate === -1) {
    return { ipoRecords: [], subscriptionRecords: [] };
  }

  const todayIst = startOfIstDayMs(nowMs);
  const ipoRecords: RawIpoRecord[] = [];

  for (const rowEl of bodyRows) {
    const cells = $(rowEl).find("td").toArray();
    if (cells.length < 2 || colCompany >= cells.length || colListDate >= cells.length) continue;

    const rawName = $(cells[colCompany]).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    if (!rawName || normalizeHeader(rawName) === "company" || normalizeHeader(rawName) === "ipo") {
      continue;
    }
    const strippedBadgeName = rawName
      .replace(/\s*\((?:NSE\s+SME|BSE\s+SME|SME|IPO|Mainboard)\)\s*$/i, "")
      .replace(/\s+(?:NSE\s+SME|BSE\s+SME|SME|IPO|Mainboard)\s*$/i, "")
      .trim();
    const companyName = cleanCompanyName(strippedBadgeName || rawName);
    if (isPlaceholderCompanyName(companyName) || isWithdrawnOrCancelled(rawName)) {
      continue;
    }

    const listDateCell = $(cells[colListDate])
      .text()
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const listDateMs = parseFlexibleDateMs(listDateCell, nowMs);
    const listingDate = normalizeDateString(listDateCell, nowMs);
    if (listDateMs === null || !listingDate) continue;

    const daysSinceListing = Math.round((todayIst - listDateMs) / DAY_MS);
    if (daysSinceListing < 0 || daysSinceListing > RECENT_LISTING_FILTER_DAYS) {
      continue;
    }

    let priceLow: number | undefined;
    let priceHigh: number | undefined;
    if (colIssuePrice !== -1 && colIssuePrice < cells.length) {
      const issuePriceCell = $(cells[colIssuePrice])
        .text()
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const parsedBand = parsePriceBand(issuePriceCell);
      if (
        parsedBand.priceLow !== undefined &&
        parsedBand.priceHigh !== undefined &&
        parsedBand.priceHigh > parsedBand.priceLow
      ) {
        priceLow = parsedBand.priceLow;
        priceHigh = parsedBand.priceHigh;
      } else {
        // Single issue price fills priceHigh only (never sets priceLow = priceHigh)
        priceHigh = parseSingleListedPrice(issuePriceCell) ?? parsedBand.priceHigh;
      }
    }

    let listingPrice: number | undefined;
    if (colListPrice !== -1 && colListPrice < cells.length) {
      const listPriceCell = $(cells[colListPrice])
        .text()
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      listingPrice = parseSingleListedPrice(listPriceCell);
    }

    const explicitBoard = detectExplicitBoardType(rawName);
    const smeExchange = detectSmeExchange(rawName);
    const boardType: BoardType = explicitBoard ?? "MAINBOARD";
    const boardTypeConfidence: BoardTypeConfidence = explicitBoard ? "explicit" : "weak_hint";

    ipoRecords.push({
      companyName,
      boardType,
      ...(smeExchange ? { smeExchange } : {}),
      boardTypeConfidence,
      source: sourceName,
      isAuthoritative: false,
      statusHint: "CLOSED",
      listingDate,
      ...(priceLow !== undefined ? { priceLow } : {}),
      ...(priceHigh !== undefined ? { priceHigh } : {}),
      ...(listingPrice !== undefined ? { listingPrice } : {})
    });
  }

  return { ipoRecords, subscriptionRecords: [] };
}

/**
 * InvestorGain Catalog HTML table (report 331):
 *   https://www.investorgain.com/report/live-ipo-gmp/331/
 * Maps columns BY `data-label` first (keeping header-text matching only as fallback for
 * tables without `data-label`). Reads ONLY names, dates, lot, price, issue size,
 * investorgainId, and official listing price (decoded from Cloudflare `data-cfemail`).
 * Completely ignores GMP, Rating, and Sub columns.
 */
export function parseInvestorGainCatalogHtml(
  html: string,
  sourceName: string = "investorgain_catalog",
  nowMs: number = Date.now(),
  log: (line: string) => void = console.log
): { ipoRecords: RawIpoRecord[]; subscriptionRecords: RawSubscriptionRecord[] } {
  if (!html.trim()) return { ipoRecords: [], subscriptionRecords: [] };
  const $ = cheerio.load(html);

  const ipoRecords: RawIpoRecord[] = [];
  // Page B ignores GMP, Rating, and Sub columns completely
  const subscriptionRecords: RawSubscriptionRecord[] = [];

  const pushCatalogRow = (cellsByField: {
    nameEl?: any;
    priceEl?: any;
    sizeEl?: any;
    lotEl?: any;
    openEl?: any;
    closeEl?: any;
    boaEl?: any;
    listingEl?: any;
  }): void => {
    if (!cellsByField.nameEl) return;

    const parsedName = parseInvestorGainNameCell($, cellsByField.nameEl, {
      extractListingPrice: true
    });
    const { companyName, boardType: badgeBoard, smeExchange, statusHint, investorgainId, listingPrice } =
      parsedName;

    if (hasUncleanNameArtifacts(companyName)) {
      log(
        JSON.stringify({
          event: "nameCleanupFailed",
          source: sourceName,
          rawName: sanitizeLogCellText(parsedName.rawNameForLog),
          cleanedName: sanitizeLogCellText(companyName)
        })
      );
      return;
    }
    if (isPlaceholderCompanyName(companyName)) return;

    // Trust tier (b): InvestorGain name badge (contains "SME" = SME, otherwise MAINBOARD)
    const boardType: BoardType =
      badgeBoard ?? (/\bsme\b/i.test(parsedName.rawNameForLog) ? "SME" : "MAINBOARD");
    const boardTypeConfidence: BoardTypeConfidence = "badge";

    const priceCell = cellsByField.priceEl
      ? $(cellsByField.priceEl).text().replace(/\s+/g, " ").trim()
      : "";
    const { priceLow, priceHigh } = parsePriceBand(priceCell);

    const sizeCell = cellsByField.sizeEl
      ? $(cellsByField.sizeEl).text().replace(/\s+/g, " ").trim()
      : "";
    const issueSizeCr = parseIssueSizeCr(sizeCell);

    const lotCell = cellsByField.lotEl
      ? $(cellsByField.lotEl).text().replace(/\s+/g, " ").trim()
      : "";
    const lotSize = parseLotSize(lotCell, 1);

    const openCell = cellsByField.openEl ? extractDateCellText($, cellsByField.openEl) : "";
    const closeCell = cellsByField.closeEl ? extractDateCellText($, cellsByField.closeEl) : "";
    const boaCell = cellsByField.boaEl ? extractDateCellText($, cellsByField.boaEl) : "";
    const listingCell = cellsByField.listingEl
      ? extractDateCellText($, cellsByField.listingEl)
      : "";

    const openDate = normalizeDateString(openCell, nowMs);
    const openMs = openDate ? parseFlexibleDateMs(openDate, nowMs) : null;

    const closeDate = normalizeDateAfterAnchor(closeCell, openMs, nowMs);
    const closeMs = closeDate ? parseFlexibleDateMs(closeDate, nowMs) : null;

    const allotmentDate = normalizeDateAfterAnchor(boaCell, closeMs ?? openMs, nowMs);
    const allotMs = allotmentDate ? parseFlexibleDateMs(allotmentDate, nowMs) : null;

    const listingDate = normalizeDateAfterAnchor(
      listingCell,
      allotMs ?? closeMs ?? openMs,
      nowMs
    );

    const isWithdrawn = isWithdrawnOrCancelled(parsedName.rawNameForLog) || undefined;

    ipoRecords.push({
      companyName,
      boardType,
      ...(smeExchange !== undefined ? { smeExchange } : {}),
      boardTypeConfidence,
      source: sourceName,
      isAuthoritative: false,
      isWithdrawn,
      ...(statusHint !== undefined ? { statusHint } : {}),
      ...(investorgainId !== undefined ? { investorgainId } : {}),
      openDate,
      closeDate,
      allotmentDate,
      listingDate,
      priceLow,
      priceHigh,
      ...(listingPrice !== undefined && listingPrice > 0 ? { listingPrice } : {}),
      lotSize,
      issueSizeCr
    });
  };

  $("table").each((_, tableEl) => {
    const $table = $(tableEl);
    const allRows = $table.find("tr").toArray();
    const tbodyRows = $table.find("tbody tr").toArray();
    const dataLabelRows = (tbodyRows.length > 0 ? tbodyRows : allRows).filter(
      (rowEl) => $(rowEl).children("td[data-label]").length >= 2
    );

    if (dataLabelRows.length > 0) {
      // Primary: map columns BY data-label attribute (ignore GMP, Rating, Sub, Updated-On)
      for (const rowEl of dataLabelRows) {
        const directCells = $(rowEl).children("td").toArray();
        let nameEl: any;
        let priceEl: any;
        let sizeEl: any;
        let lotEl: any;
        let openEl: any;
        let closeEl: any;
        let boaEl: any;
        let listingEl: any;

        for (const tdEl of directCells) {
          const rawLabel = ($(tdEl).attr("data-label") ?? "").trim();
          if (!rawLabel) continue;
          const h = normalizeHeader(rawLabel);
          // Completely ignore GMP, Rating, Sub, and Updated-On columns
          if (
            h.includes("gmp") ||
            h.includes("rating") ||
            h === "sub" ||
            h.startsWith("sub ") ||
            h.includes("updated")
          ) {
            continue;
          }
          if (!nameEl && (h === "name" || h.includes("ipo name") || h.includes("company"))) {
            nameEl = tdEl;
          } else if (
            !priceEl &&
            (h === "price" || h.startsWith("price ")) &&
            !h.includes("list") &&
            !h.includes("est")
          ) {
            priceEl = tdEl;
          } else if (
            !sizeEl &&
            (h.includes("ipo size") || h.includes("issue size") || h === "size")
          ) {
            sizeEl = tdEl;
          } else if (!lotEl && (h === "lot" || h.includes("lot"))) {
            lotEl = tdEl;
          } else if (!openEl && (h === "open" || h.includes("open"))) {
            openEl = tdEl;
          } else if (!closeEl && (h === "close" || h.includes("close"))) {
            closeEl = tdEl;
          } else if (!boaEl && (h.includes("boa") || h.includes("allot"))) {
            boaEl = tdEl;
          } else if (
            !listingEl &&
            (h === "listing" ||
              (h.includes("listing") && !h.includes("gain") && !h.includes("price")))
          ) {
            listingEl = tdEl;
          }
        }

        if (!nameEl || (!openEl && !closeEl && !priceEl && !listingEl && !boaEl && !sizeEl && !lotEl)) {
          continue;
        }

        pushCatalogRow({
          nameEl,
          priceEl,
          sizeEl,
          lotEl,
          openEl,
          closeEl,
          boaEl,
          listingEl
        });
      }
      return;
    }

    // Fallback: header-text matching for tables without data-label attributes
    const structure = extractTableStructure($, $table);
    if (!structure) return;

    const { headers, bodyRows } = structure;
    const normHeaders = headers.map(normalizeHeader);

    const colName = normHeaders.findIndex(
      (h) => h === "name" || h.includes("ipo name") || h.includes("company")
    );
    const colPrice = normHeaders.findIndex(
      (h) => (h === "price" || h.startsWith("price ")) && !h.includes("list") && !h.includes("est")
    );
    const colSize = normHeaders.findIndex(
      (h) => h.includes("ipo size") || h.includes("issue size") || h === "size"
    );
    const colLot = normHeaders.findIndex((h) => h === "lot" || h.includes("lot"));
    const colOpen = normHeaders.findIndex((h) => h === "open" || h.includes("open"));
    const colClose = normHeaders.findIndex((h) => h === "close" || h.includes("close"));
    const colBoa = normHeaders.findIndex((h) => h.includes("boa") || h.includes("allot"));
    const colListing = normHeaders.findIndex(
      (h) => h === "listing" || (h.includes("listing") && !h.includes("gain") && !h.includes("price"))
    );

    if (
      colName === -1 ||
      (colOpen === -1 && colClose === -1 && colPrice === -1 && colListing === -1 && colBoa === -1)
    ) {
      return;
    }

    for (const rowEl of bodyRows) {
      const cells = $(rowEl).find("td").toArray();
      if (cells.length < 3 || colName >= cells.length) continue;

      pushCatalogRow({
        nameEl: cells[colName],
        priceEl: colPrice !== -1 && colPrice < cells.length ? cells[colPrice] : undefined,
        sizeEl: colSize !== -1 && colSize < cells.length ? cells[colSize] : undefined,
        lotEl: colLot !== -1 && colLot < cells.length ? cells[colLot] : undefined,
        openEl: colOpen !== -1 && colOpen < cells.length ? cells[colOpen] : undefined,
        closeEl: colClose !== -1 && colClose < cells.length ? cells[colClose] : undefined,
        boaEl: colBoa !== -1 && colBoa < cells.length ? cells[colBoa] : undefined,
        listingEl: colListing !== -1 && colListing < cells.length ? cells[colListing] : undefined
      });
    }
  });

  return { ipoRecords, subscriptionRecords };
}

interface GridCell {
  text: string;
  element: any | null;
}

function clampSpan(raw: string | undefined, max: number): number {
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, max);
}

/**
 * Builds a normalized table grid expanding both `colspan` and `rowspan` attributes.
 * Header cells and body rows are expanded independently so column counts match visual layout.
 */
function buildExpandedTableGrid(
  $: cheerio.CheerioAPI,
  $table: cheerio.Cheerio<any>
): { headers: string[]; bodyGrid: GridCell[][] } | null {
  const allRows = $table.find("tr").toArray();
  if (allRows.length < 2) return null;

  let headerRowEl: any | null = null;
  let bodyRowEls: any[] = [];

  const theadRows = $table.find("thead tr").toArray();
  if (theadRows.length > 0) {
    headerRowEl = theadRows[0];
    const tbodyRows = $table.find("tbody tr").toArray();
    bodyRowEls = tbodyRows.length > 0 ? tbodyRows : allRows.slice(theadRows.length);
  } else {
    for (let i = 0; i < Math.min(allRows.length, 3); i++) {
      const cells = $(allRows[i]).children("th, td").toArray();
      if (cells.length >= 2) {
        headerRowEl = allRows[i];
        bodyRowEls = allRows.slice(i + 1);
        break;
      }
    }
  }

  if (!headerRowEl) return null;

  const headers: string[] = [];
  for (const cellEl of $(headerRowEl).children("th, td").toArray()) {
    const text = $(cellEl).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    const colspan = clampSpan($(cellEl).attr("colspan"), 20);
    for (let c = 0; c < colspan; c++) {
      headers.push(c === 0 ? text : "");
    }
  }

  if (headers.length < 2) return null;

  const bodyGrid: GridCell[][] = [];
  const pendingRowSpans: Array<{ remaining: number; cell: GridCell } | undefined> = [];

  for (const rowEl of bodyRowEls) {
    const directCells = $(rowEl).children("td, th").toArray();
    if (directCells.length === 0) continue;

    const rowCells: GridCell[] = [];
    let col = 0;

    const consumePendingAtCol = (): void => {
      while (pendingRowSpans[col] && pendingRowSpans[col]!.remaining > 0) {
        const span = pendingRowSpans[col]!;
        rowCells.push(span.cell);
        span.remaining -= 1;
        if (span.remaining <= 0) {
          pendingRowSpans[col] = undefined;
        }
        col += 1;
      }
    };

    for (const cellEl of directCells) {
      consumePendingAtCol();

      const text = extractCellTextWithCfEmail($, cellEl);
      const colspan = clampSpan($(cellEl).attr("colspan"), 20);
      const rowspan = clampSpan($(cellEl).attr("rowspan"), 50);
      const primaryCell: GridCell = { text, element: cellEl };

      for (let c = 0; c < colspan; c++) {
        const slotCell: GridCell = c === 0 ? primaryCell : { text: "", element: null };
        rowCells.push(slotCell);
        if (rowspan > 1) {
          pendingRowSpans[col] = { remaining: rowspan - 1, cell: slotCell };
        }
        col += 1;
      }
    }

    // Drain any trailing active rowspans extending past the last explicit <td> in this row
    while (col < pendingRowSpans.length) {
      const span = pendingRowSpans[col];
      if (!span || span.remaining <= 0) break;
      rowCells.push(span.cell);
      span.remaining -= 1;
      if (span.remaining <= 0) {
        pendingRowSpans[col] = undefined;
      }
      col += 1;
    }

    if (rowCells.length > 0) {
      bodyGrid.push(rowCells);
    }
  }

  return { headers, bodyGrid };
}

/**
 * Extracts total subscription value and last-updated timestamp (IST) from InvestorGain's Total cell.
 * 1. Reads the first `<b>` (outside `<small>`) for `totalSubX` and `<small><b>` (or `<small>`) for
 *    `subUpdatedAtMs` parsed as IST with inferred year (not the run time).
 * 2. Falls back to `<small>` removal, child-node splitting (unwrapping a single wrapper `<div>`),
 *    and concatenated text splitting (`splitConcatenatedSubTotalAndTimestamp`).
 */
function parseInvestorGainTotalCell(
  $: cheerio.CheerioAPI,
  cell: GridCell,
  nowMs: number
): { totalSubX?: number; subUpdatedAtMs: number; hasExplicitTimestamp: boolean } {
  if (cell.element) {
    const $el = $(cell.element);

    const $smallEl = $el.find("small").first();
    const $smallBold = $smallEl.find("b").first();
    const smallTsText = ($smallBold.length > 0 ? $smallBold.text() : $smallEl.text())
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const parsedSmallTs = smallTsText ? parseOrdinalIstTimestampMs(smallTsText, nowMs) : null;

    const $valueBold = $el
      .find("b")
      .filter((_, bEl) => $(bEl).closest("small").length === 0)
      .first();

    if ($valueBold.length > 0) {
      const boldText = $valueBold.text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
      const boldVal = parseSubscriptionX(boldText);
      if (boldVal !== undefined || parsedSmallTs !== null) {
        return {
          totalSubX: boldVal,
          subUpdatedAtMs: parsedSmallTs ?? nowMs,
          hasExplicitTimestamp: parsedSmallTs !== null
        };
      }
    }

    if (parsedSmallTs !== null) {
      const $clone = $el.clone();
      $clone.find("small").remove();
      $clone.find("br").replaceWith(" ");
      const valueText = $clone.text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
      const totalSubX = parseSubscriptionX(valueText);
      return {
        totalSubX,
        subUpdatedAtMs: parsedSmallTs,
        hasExplicitTimestamp: true
      };
    }

    // Unwrap single wrapper <div> (e.g. <div class="mono-num">...</div>) if present
    let $container = $el;
    const directElements = $el.children().toArray();
    const hasDirectText = $el
      .contents()
      .toArray()
      .some((n: any) => n.type === "text" && (n.data ?? "").trim().length > 0);
    if (
      !hasDirectText &&
      directElements.length === 1 &&
      ((directElements[0] as any).tagName ?? "").toLowerCase() === "div"
    ) {
      $container = $(directElements[0]);
    }

    const contents = $container.contents().toArray();
    const segments: string[] = [];
    for (const node of contents) {
      const nodeAny = node as { type?: string; data?: string; tagName?: string };
      if (nodeAny.type === "text") {
        const t = (nodeAny.data ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
        if (t) segments.push(t);
      } else if (nodeAny.type === "tag") {
        if ((nodeAny.tagName ?? "").toLowerCase() === "br") continue;
        const t = $(node).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
        if (t) segments.push(t);
      }
    }

    if (segments.length >= 2) {
      const firstVal = parseSubscriptionX(segments[0]);
      const tsPart = segments.slice(1).join(" ").trim();
      const parsedTs = parseOrdinalIstTimestampMs(tsPart, nowMs);
      if (firstVal !== undefined && parsedTs !== null) {
        return { totalSubX: firstVal, subUpdatedAtMs: parsedTs, hasExplicitTimestamp: true };
      }
      if (firstVal === undefined && parsedTs !== null) {
        return { totalSubX: undefined, subUpdatedAtMs: parsedTs, hasExplicitTimestamp: true };
      }
    }
  }

  const split = splitConcatenatedSubTotalAndTimestamp(cell.text, nowMs);
  const totalSubX = parseSubscriptionX(split.valueText);
  return {
    totalSubX,
    subUpdatedAtMs: split.subUpdatedAtMs ?? nowMs,
    hasExplicitTimestamp: split.subUpdatedAtMs !== undefined
  };
}

function sanitizeLogCellText(raw: string, maxLen: number = 80): string {
  return stripGmpText(
    raw
      .replace(/<[^>]*>/g, " ")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  ).slice(0, maxLen);
}

/**
 * InvestorGain Live Subscription HTML page (with column-mapping debug metadata):
 *   https://www.investorgain.com/report/ipo-subscription-live/333/
 *
 * Primary mode: maps columns BY `<td data-label="...">` attribute
 * (`Name`, `Total`, `QIB`, `SHNI`, `BHNI`, `NII`, `RII`, `IPO Size`, `IPO Price`, `Closing Date`;
 * ignores `Anchor`, `P/E`, and any GMP text).
 *
 * Fallback mode: for tables with NO `data-label` attributes, normalizes header text by stripping
 * non-alphanumerics (`[^A-Za-z0-9]`), uppercasing, matching via `startsWith`, and expanding
 * `colspan`/`rowspan` with `rowShapeMismatch` safety.
 *
 * - Name = `title` (or text) of the first `<a>` in the Name cell (never full cell text).
 * - `investorgainId` = numeric ID from the first `<a>` href.
 * - `boardType` = first badge span (`IPO` -> MAINBOARD; contains `SME` -> SME); other badge is status hint only.
 * - Empty cells mean unknown (`undefined`), never `0`; literal `"0.00"` is `0`.
 * - GMP values are never parsed, logged, or stored.
 */
export function parseInvestorGainSubscriptionHtmlWithDebug(
  html: string,
  sourceName: string = "investorgain_subscription",
  nowMs: number = Date.now(),
  log: (line: string) => void = console.log
): {
  records: RawSubscriptionRecord[];
  debug?: SubscriptionColumnsDebugInfo;
} {
  if (!html.trim()) return { records: [] };
  const $ = cheerio.load(html);
  const results: RawSubscriptionRecord[] = [];
  let debugInfo: SubscriptionColumnsDebugInfo | undefined;

  $("table").each((_, tableEl) => {
    const $table = $(tableEl);
    const allRows = $table.find("tr").toArray();
    const tbodyRows = $table.find("tbody tr").toArray();
    const dataLabelRows = (tbodyRows.length > 0 ? tbodyRows : allRows).filter(
      (rowEl) => $(rowEl).children("td[data-label]").length >= 2
    );

    if (dataLabelRows.length > 0) {
      // PRIMARY: Map columns BY `data-label` attribute
      const seenLabelsOrder: string[] = [];
      const seenLabelsSet = new Set<string>();
      let tableHasName = false;
      let tableHasTotal = false;

      const parsedRowMaps: Array<{
        rawCells: string[];
        nameEl?: any;
        totalEl?: any;
        qibEl?: any;
        shniEl?: any;
        bhniEl?: any;
        niiEl?: any;
        riiEl?: any;
        ipoSizeEl?: any;
        ipoPriceEl?: any;
        closingDateEl?: any;
      }> = [];

      for (const rowEl of dataLabelRows) {
        const directCells = $(rowEl).children("td").toArray();
        const rawCells: string[] = [];
        let nameEl: any;
        let totalEl: any;
        let qibEl: any;
        let shniEl: any;
        let bhniEl: any;
        let niiEl: any;
        let riiEl: any;
        let ipoSizeEl: any;
        let ipoPriceEl: any;
        let closingDateEl: any;

        for (const tdEl of directCells) {
          const rawLabel = ($(tdEl).attr("data-label") ?? "").trim();
          const normLabel = normalizeSubscriptionHeader(rawLabel);
          if (!normLabel) continue;

          // Never parse or log any GMP column
          if (normLabel.includes("GMP") || normLabel.includes("GREYMARKET") || normLabel.includes("GRAYMARKET")) {
            continue;
          }

          if (!seenLabelsSet.has(normLabel)) {
            seenLabelsSet.add(normLabel);
            seenLabelsOrder.push(normLabel);
          }

          rawCells.push(sanitizeLogCellText(extractCellTextWithoutGmp($, tdEl), 60));

          if (
            !nameEl &&
            (normLabel.startsWith("NAME") ||
              normLabel.startsWith("IPONAME") ||
              normLabel.startsWith("COMPANY"))
          ) {
            nameEl = tdEl;
            tableHasName = true;
          } else if (!totalEl && normLabel.startsWith("TOTAL")) {
            totalEl = tdEl;
            tableHasTotal = true;
          } else if (!qibEl && normLabel.startsWith("QIB")) {
            qibEl = tdEl;
          } else if (!shniEl && (normLabel.startsWith("SHNI") || normLabel.startsWith("SNII"))) {
            shniEl = tdEl;
          } else if (!bhniEl && (normLabel.startsWith("BHNI") || normLabel.startsWith("BNII"))) {
            bhniEl = tdEl;
          } else if (!niiEl && normLabel.startsWith("NII")) {
            niiEl = tdEl;
          } else if (!riiEl && (normLabel.startsWith("RII") || normLabel.startsWith("RETAIL"))) {
            riiEl = tdEl;
          } else if (
            !ipoSizeEl &&
            (normLabel.startsWith("IPOSIZE") || normLabel.startsWith("ISSUESIZE"))
          ) {
            ipoSizeEl = tdEl;
          } else if (
            !ipoPriceEl &&
            (normLabel.startsWith("IPOPRICE") ||
              normLabel.startsWith("ISSUEPRICE") ||
              normLabel.startsWith("PRICE"))
          ) {
            ipoPriceEl = tdEl;
          } else if (
            !closingDateEl &&
            (normLabel.startsWith("CLOSINGDATE") || normLabel.startsWith("CLOSEDATE"))
          ) {
            closingDateEl = tdEl;
          }
          // Anchor and P/E are intentionally ignored
        }

        parsedRowMaps.push({
          rawCells,
          nameEl,
          totalEl,
          qibEl,
          shniEl,
          bhniEl,
          niiEl,
          riiEl,
          ipoSizeEl,
          ipoPriceEl,
          closingDateEl
        });
      }

      // Qualify as subscription table when Name and Total data-labels exist
      if (!tableHasName || !tableHasTotal) {
        return;
      }

      const hasLabel = (pred: (h: string) => boolean): boolean => seenLabelsOrder.some(pred);
      const expectedChecks: Array<[string, boolean]> = [
        ["NAME", hasLabel((h) => h.startsWith("NAME") || h.startsWith("IPONAME") || h.startsWith("COMPANY"))],
        ["TOTAL", hasLabel((h) => h.startsWith("TOTAL"))],
        ["QIB", hasLabel((h) => h.startsWith("QIB"))],
        ["SHNI", hasLabel((h) => h.startsWith("SHNI") || h.startsWith("SNII"))],
        ["BHNI", hasLabel((h) => h.startsWith("BHNI") || h.startsWith("BNII"))],
        ["NII", hasLabel((h) => h.startsWith("NII"))],
        ["RII", hasLabel((h) => h.startsWith("RII") || h.startsWith("RETAIL"))],
        ["IPOSIZE", hasLabel((h) => h.startsWith("IPOSIZE") || h.startsWith("ISSUESIZE"))],
        ["IPOPRICE", hasLabel((h) => h.startsWith("IPOPRICE") || h.startsWith("ISSUEPRICE") || h.startsWith("PRICE"))],
        ["CLOSINGDATE", hasLabel((h) => h.startsWith("CLOSINGDATE") || h.startsWith("CLOSEDATE"))]
      ];
      const missingHeaders = expectedChecks
        .filter(([, present]) => !present)
        .map(([label]) => label);

      const debugRows: SubscriptionDebugRow[] = [];

      for (const row of parsedRowMaps) {
        if (!row.nameEl) continue;

        const parsedName = parseInvestorGainNameCell($, row.nameEl, {
          extractListingPrice: false
        });
        const {
          companyName,
          boardType: badgeBoard,
          smeExchange,
          investorgainId,
          subscriptionPagePath
        } = parsedName;

        if (hasUncleanNameArtifacts(companyName)) {
          log(
            JSON.stringify({
              event: "nameCleanupFailed",
              source: sourceName,
              rawName: sanitizeLogCellText(parsedName.rawNameForLog),
              cleanedName: sanitizeLogCellText(companyName)
            })
          );
          continue;
        }
        if (isPlaceholderCompanyName(companyName)) continue;

        const boardType: BoardType = badgeBoard ?? "MAINBOARD";
        const normalizedKey = normalizeCompanyKey(companyName);

        const totalResult = row.totalEl
          ? parseInvestorGainTotalCell(
              $,
              { text: extractCellTextWithoutGmp($, row.totalEl), element: row.totalEl },
              nowMs
            )
          : { totalSubX: undefined, subUpdatedAtMs: nowMs, hasExplicitTimestamp: false };
        const { totalSubX, subUpdatedAtMs, hasExplicitTimestamp } = totalResult;

        const readSubEl = (el: any): number | undefined => {
          if (!el) return undefined;
          const text = $(el).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
          return parseSubscriptionX(text);
        };

        const qibSubX = readSubEl(row.qibEl);
        const sNiiSubX = readSubEl(row.shniEl);
        const bNiiSubX = readSubEl(row.bhniEl);
        const niiSubX = readSubEl(row.niiEl);
        const retailSubX = readSubEl(row.riiEl);

        const issueSizeCr = row.ipoSizeEl
          ? parseIssueSizeCr($(row.ipoSizeEl).text().replace(/\s+/g, " ").trim())
          : undefined;
        const priceHigh = row.ipoPriceEl
          ? parsePriceBand($(row.ipoPriceEl).text().replace(/\s+/g, " ").trim()).priceHigh
          : undefined;
        const closeDate = row.closingDateEl
          ? normalizeDateString($(row.closingDateEl).text().replace(/\s+/g, " ").trim(), nowMs)
          : undefined;

        debugRows.push({
          companyName,
          normalizedKey,
          boardType,
          ...(investorgainId !== undefined ? { investorgainId } : {}),
          ...(subscriptionPagePath !== undefined ? { subscriptionPagePath } : {}),
          rawCells: row.rawCells,
          parsed: {
            totalSubX,
            qibSubX,
            sNiiSubX,
            bNiiSubX,
            niiSubX,
            retailSubX,
            issueSizeCr,
            priceHigh,
            closeDate
          }
        });

        if (
          totalSubX === undefined &&
          qibSubX === undefined &&
          sNiiSubX === undefined &&
          bNiiSubX === undefined &&
          niiSubX === undefined &&
          retailSubX === undefined
        ) {
          continue;
        }

        results.push({
          companyName,
          boardType,
          ...(smeExchange !== undefined ? { smeExchange } : {}),
          source: sourceName,
          isAuthoritative: false,
          ...(investorgainId !== undefined ? { investorgainId } : {}),
          ...(subscriptionPagePath !== undefined ? { subscriptionPagePath } : {}),
          totalSubX,
          qibSubX,
          sNiiSubX,
          bNiiSubX,
          niiSubX,
          retailSubX,
          issueSizeCr,
          priceHigh,
          closeDate,
          subUpdatedAtMs,
          hasExplicitTimestamp
        });
      }

      if (!debugInfo) {
        debugInfo = {
          source: sourceName,
          mappingMode: "data-label",
          normalizedHeaders: seenLabelsOrder,
          missingHeaders,
          rows: debugRows
        };
      }
      return;
    }

    // FALLBACK: Header-text matching for tables without `data-label` attributes
    const grid = buildExpandedTableGrid($, $table);
    if (!grid) return;

    const { headers, bodyGrid } = grid;
    const normHeaders = headers.map(normalizeSubscriptionHeader);

    const colName = normHeaders.findIndex(
      (h) => h.startsWith("NAME") || h.startsWith("IPONAME") || h.startsWith("COMPANY")
    );
    const colTotal = normHeaders.findIndex((h) => h.startsWith("TOTAL"));
    const colQib = normHeaders.findIndex((h) => h.startsWith("QIB"));
    const colShni = normHeaders.findIndex((h) => h.startsWith("SHNI") || h.startsWith("SNII"));
    const colBhni = normHeaders.findIndex((h) => h.startsWith("BHNI") || h.startsWith("BNII"));
    const colNii = normHeaders.findIndex((h) => h.startsWith("NII"));
    const colRii = normHeaders.findIndex((h) => h.startsWith("RII") || h.startsWith("RETAIL"));
    const colAnchor = normHeaders.findIndex((h) => h.startsWith("ANCHOR"));
    const colIpoSize = normHeaders.findIndex(
      (h) => h.startsWith("IPOSIZE") || h.startsWith("ISSUESIZE")
    );
    const colIpoPrice = normHeaders.findIndex(
      (h) => h.startsWith("IPOPRICE") || h.startsWith("ISSUEPRICE") || h.startsWith("PRICE")
    );
    const colPe = normHeaders.findIndex((h) => h.startsWith("PE"));
    const colClosingDate = normHeaders.findIndex(
      (h) => h.startsWith("CLOSINGDATE") || h.startsWith("CLOSEDATE")
    );

    const expectedHeaderChecks: Array<[string, number]> = [
      ["NAME", colName],
      ["TOTAL", colTotal],
      ["QIB", colQib],
      ["SHNI", colShni],
      ["BHNI", colBhni],
      ["NII", colNii],
      ["RII", colRii],
      ["ANCHOR", colAnchor],
      ["IPOSIZE", colIpoSize],
      ["IPOPRICE", colIpoPrice],
      ["PE", colPe],
      ["CLOSINGDATE", colClosingDate]
    ];
    const missingHeaders = expectedHeaderChecks
      .filter(([, idx]) => idx === -1)
      .map(([name]) => name);

    // Qualify as subscription table when Name and Total exist
    if (colName === -1 || colTotal === -1) {
      return;
    }

    const debugRows: SubscriptionDebugRow[] = [];

    for (const rowCells of bodyGrid) {
      if (colName >= rowCells.length) continue;

      const nameCell = rowCells[colName];
      const parsedName = nameCell.element
        ? parseInvestorGainNameCell($, nameCell.element, { extractListingPrice: false })
        : (() => {
            const cleanedRaw = stripGmpText(nameCell.text);
            const p = parseInvestorGainNameBadge(cleanedRaw);
            return {
              companyName: p.companyName,
              boardType: p.boardType,
              ...(p.smeExchange !== undefined ? { smeExchange: p.smeExchange } : {}),
              investorgainId: undefined,
              subscriptionPagePath: undefined,
              rawNameForLog: cleanedRaw
            };
          })();

      const {
        companyName,
        boardType: badgeBoard,
        smeExchange,
        investorgainId,
        subscriptionPagePath
      } = parsedName;
      if (hasUncleanNameArtifacts(companyName)) {
        log(
          JSON.stringify({
            event: "nameCleanupFailed",
            source: sourceName,
            rawName: sanitizeLogCellText(parsedName.rawNameForLog),
            cleanedName: sanitizeLogCellText(companyName)
          })
        );
        continue;
      }
      if (isPlaceholderCompanyName(companyName)) continue;

      const boardType: BoardType = badgeBoard ?? "MAINBOARD";
      const normalizedKey = normalizeCompanyKey(companyName);
      const truncatedRawCells = rowCells.map((c) =>
        sanitizeLogCellText(c.element ? extractCellTextWithoutGmp($, c.element) : c.text, 60)
      );

      // Check row shape after colspan/rowspan expansion
      if (rowCells.length !== headers.length) {
        log(
          JSON.stringify({
            event: "rowShapeMismatch",
            source: sourceName,
            companyName,
            boardType,
            expectedCols: headers.length,
            actualCols: rowCells.length,
            cells: rowCells.map((c) =>
              sanitizeLogCellText(c.element ? extractCellTextWithoutGmp($, c.element) : c.text)
            )
          })
        );

        if (colTotal < rowCells.length) {
          const { totalSubX, subUpdatedAtMs } = parseInvestorGainTotalCell(
            $,
            rowCells[colTotal],
            nowMs
          );
          debugRows.push({
            companyName,
            normalizedKey,
            boardType,
            ...(investorgainId !== undefined ? { investorgainId } : {}),
            ...(subscriptionPagePath !== undefined ? { subscriptionPagePath } : {}),
            rawCells: truncatedRawCells,
            parsed: { totalSubX }
          });
          if (totalSubX !== undefined) {
            results.push({
              companyName,
              boardType,
              ...(smeExchange !== undefined ? { smeExchange } : {}),
              source: sourceName,
              isAuthoritative: false,
              ...(investorgainId !== undefined ? { investorgainId } : {}),
              totalSubX,
              subUpdatedAtMs
            });
          }
        }
        continue;
      }

      const { totalSubX, subUpdatedAtMs, hasExplicitTimestamp } = parseInvestorGainTotalCell(
        $,
        rowCells[colTotal],
        nowMs
      );
      const readSubCol = (idx: number): number | undefined =>
        idx !== -1 && idx < rowCells.length ? parseSubscriptionX(rowCells[idx].text) : undefined;

      const qibSubX = readSubCol(colQib);
      const sNiiSubX = readSubCol(colShni);
      const bNiiSubX = readSubCol(colBhni);
      const niiSubX = readSubCol(colNii);
      const retailSubX = readSubCol(colRii);

      const issueSizeCr =
        colIpoSize !== -1 && colIpoSize < rowCells.length
          ? parseIssueSizeCr(rowCells[colIpoSize].text)
          : undefined;
      const priceHigh =
        colIpoPrice !== -1 && colIpoPrice < rowCells.length
          ? parsePriceBand(rowCells[colIpoPrice].text).priceHigh
          : undefined;
      const closeDate =
        colClosingDate !== -1 && colClosingDate < rowCells.length
          ? normalizeDateString(rowCells[colClosingDate].text, nowMs)
          : undefined;

      debugRows.push({
        companyName,
        normalizedKey,
        boardType,
        ...(investorgainId !== undefined ? { investorgainId } : {}),
        ...(subscriptionPagePath !== undefined ? { subscriptionPagePath } : {}),
        rawCells: truncatedRawCells,
        parsed: {
          totalSubX,
          qibSubX,
          sNiiSubX,
          bNiiSubX,
          niiSubX,
          retailSubX,
          issueSizeCr,
          priceHigh,
          closeDate
        }
      });

      if (
        totalSubX === undefined &&
        qibSubX === undefined &&
        sNiiSubX === undefined &&
        bNiiSubX === undefined &&
        niiSubX === undefined &&
        retailSubX === undefined
      ) {
        continue;
      }

      results.push({
        companyName,
        boardType,
        ...(smeExchange !== undefined ? { smeExchange } : {}),
        source: sourceName,
        isAuthoritative: false,
        ...(investorgainId !== undefined ? { investorgainId } : {}),
        ...(subscriptionPagePath !== undefined ? { subscriptionPagePath } : {}),
        totalSubX,
        qibSubX,
        sNiiSubX,
        bNiiSubX,
        niiSubX,
        retailSubX,
        issueSizeCr,
        priceHigh,
        closeDate,
        subUpdatedAtMs,
        hasExplicitTimestamp
      });
    }

    if (!debugInfo) {
      debugInfo = {
        source: sourceName,
        mappingMode: "header-text",
        normalizedHeaders: normHeaders,
        missingHeaders,
        rows: debugRows
      };
    }
  });

  return { records: results, debug: debugInfo };
}

export function parseInvestorGainSubscriptionHtml(
  html: string,
  sourceName: string = "investorgain_subscription",
  nowMs: number = Date.now(),
  log: (line: string) => void = console.log
): RawSubscriptionRecord[] {
  return parseInvestorGainSubscriptionHtmlWithDebug(html, sourceName, nowMs, log).records;
}

interface TableColumnMap {
  name: number;
  category: number;
  openDate: number;
  closeDate: number;
  dateRange: number;
  allotmentDate: number;
  listingDate: number;
  price: number;
  lotSize: number;
  issueSize: number;
  registrar: number;
  status: number;
}

function mapIpoColumns(headers: string[]): TableColumnMap {
  const map: TableColumnMap = {
    name: -1,
    category: -1,
    openDate: -1,
    closeDate: -1,
    dateRange: -1,
    allotmentDate: -1,
    listingDate: -1,
    price: -1,
    lotSize: -1,
    issueSize: -1,
    registrar: -1,
    status: -1
  };

  headers.forEach((raw, idx) => {
    const h = normalizeHeader(raw);
    if (map.name === -1 && (h.includes("company") || h.includes("issuer") || h === "ipo" || h === "ipo name" || h === "name" || h.includes("stock"))) {
      map.name = idx;
    } else if (map.category === -1 && (h.includes("category") || h.includes("board") || h.includes("exchange") || h === "type" || h.includes("segment"))) {
      map.category = idx;
    } else if (map.openDate === -1 && (h.includes("open") || h.includes("start date"))) {
      map.openDate = idx;
    } else if (map.closeDate === -1 && (h.includes("close") || h.includes("end date"))) {
      map.closeDate = idx;
    } else if (map.allotmentDate === -1 && (h.includes("allot") || h.includes("boa"))) {
      map.allotmentDate = idx;
    } else if (map.listingDate === -1 && (h.includes("listing") || h === "list date") && !h.includes("gain") && !h.includes("price") && !h.includes("est")) {
      map.listingDate = idx;
    } else if (map.dateRange === -1 && (h === "date" || h === "dates" || h.includes("ipo date") || h.includes("issue date"))) {
      map.dateRange = idx;
    } else if (map.price === -1 && (h.includes("price") || h.includes("band")) && !h.includes("listing") && !h.includes("list price") && !h.includes("est")) {
      map.price = idx;
    } else if (map.lotSize === -1 && (h.includes("lot") || h.includes("min qty") || h.includes("shares"))) {
      map.lotSize = idx;
    } else if (map.issueSize === -1 && (h.includes("issue size") || h.includes("ipo size") || h === "size")) {
      map.issueSize = idx;
    } else if (map.registrar === -1 && h.includes("registrar")) {
      map.registrar = idx;
    } else if (map.status === -1 && h.includes("status")) {
      map.status = idx;
    }
  });

  return map;
}

/**
 * Generic HTML table parser retained for generic/fallback HTML IPO tables.
 * Extracts official dates, price band, lot size, issue size, and registrar only (never GMP).
 */
export function parseHtmlCatalogTables(
  html: string,
  sourceName: string,
  defaultBoardType: BoardType = "MAINBOARD",
  nowMs: number = Date.now()
): RawIpoRecord[] {
  if (!html.trim()) return [];
  const $ = cheerio.load(html);
  const results: RawIpoRecord[] = [];

  $("table").each((_, tableEl) => {
    const $table = $(tableEl);
    const structure = extractTableStructure($, $table);
    if (!structure) return;

    const { headers, bodyRows } = structure;
    const cols = mapIpoColumns(headers);
    if (cols.name === -1) return;

    const hasUsefulColumn =
      cols.openDate !== -1 ||
      cols.closeDate !== -1 ||
      cols.dateRange !== -1 ||
      cols.listingDate !== -1 ||
      cols.price !== -1 ||
      cols.issueSize !== -1;
    if (!hasUsefulColumn) return;

    for (const rowEl of bodyRows) {
      const cells = $(rowEl).find("td").toArray();
      if (cells.length < 2 || cols.name >= cells.length) continue;

      const rawNameCell = $(cells[cols.name]).text().replace(/\s+/g, " ").trim();
      const companyName = cleanCompanyName(rawNameCell);
      if (isPlaceholderCompanyName(companyName)) continue;

      const categoryText =
        cols.category !== -1 && cols.category < cells.length
          ? $(cells[cols.category]).text().trim()
          : "";
      const boardType = detectBoardType(rawNameCell, categoryText, defaultBoardType);

      let openDate =
        cols.openDate !== -1 && cols.openDate < cells.length
          ? normalizeDateString($(cells[cols.openDate]).text().trim(), nowMs)
          : undefined;
      let closeDate =
        cols.closeDate !== -1 && cols.closeDate < cells.length
          ? normalizeDateString($(cells[cols.closeDate]).text().trim(), nowMs)
          : undefined;

      if ((!openDate || !closeDate) && cols.dateRange !== -1 && cols.dateRange < cells.length) {
        const parsedRange = parseDateRange($(cells[cols.dateRange]).text().trim(), nowMs);
        openDate = openDate ?? parsedRange.openDate;
        closeDate = closeDate ?? parsedRange.closeDate;
      }

      const allotmentDate =
        cols.allotmentDate !== -1 && cols.allotmentDate < cells.length
          ? normalizeDateString($(cells[cols.allotmentDate]).text().trim(), nowMs)
          : undefined;

      const listingDate =
        cols.listingDate !== -1 && cols.listingDate < cells.length
          ? normalizeDateString($(cells[cols.listingDate]).text().trim(), nowMs)
          : undefined;

      const priceBand =
        cols.price !== -1 && cols.price < cells.length
          ? parsePriceBand($(cells[cols.price]).text().trim())
          : {};

      const lotSize =
        cols.lotSize !== -1 && cols.lotSize < cells.length
          ? parseInteger($(cells[cols.lotSize]).text().trim())
          : undefined;

      const issueSizeCr =
        cols.issueSize !== -1 && cols.issueSize < cells.length
          ? parseIssueSizeCr($(cells[cols.issueSize]).text().trim())
          : undefined;

      let registrarName: string | undefined;
      let registrarUrl: string | undefined;
      if (cols.registrar !== -1 && cols.registrar < cells.length) {
        const $regCell = $(cells[cols.registrar]);
        const text = $regCell.text().replace(/\s+/g, " ").trim();
        if (text && !/^([\-–—]+|na|n\/a|tba)$/i.test(text)) {
          registrarName = text;
        }
        const href = $regCell.find("a").first().attr("href");
        const sanitized = sanitizeHttpUrl(href);
        registrarUrl = sanitized && !isBlockedRegistrarUrl(sanitized) ? sanitized : undefined;
      }

      const statusText =
        cols.status !== -1 && cols.status < cells.length
          ? $(cells[cols.status]).text().replace(/\s+/g, " ").trim()
          : "";
      const isWithdrawn = isWithdrawnOrCancelled(rawNameCell, statusText) || undefined;

      results.push({
        companyName,
        boardType,
        source: sourceName,
        isAuthoritative: false,
        isWithdrawn,
        statusHint: mapStatusHint(statusText),
        openDate,
        closeDate,
        allotmentDate,
        listingDate,
        priceLow: priceBand.priceLow,
        priceHigh: priceBand.priceHigh,
        lotSize,
        issueSizeCr,
        registrarName,
        registrarUrl
      });
    }
  });

  return results;
}

interface SubColumnMap {
  name: number;
  category: number;
  qib: number;
  bNii: number;
  sNii: number;
  niiFallback: number;
  retail: number;
  employee: number;
  total: number;
}

function mapSubColumns(headers: string[]): SubColumnMap {
  const map: SubColumnMap = {
    name: -1,
    category: -1,
    qib: -1,
    bNii: -1,
    sNii: -1,
    niiFallback: -1,
    retail: -1,
    employee: -1,
    total: -1
  };

  headers.forEach((raw, idx) => {
    const h = normalizeHeader(raw);
    if (map.name === -1 && (h.includes("company") || h.includes("ipo") || h === "name")) {
      map.name = idx;
    } else if (map.category === -1 && (h.includes("category") || h.includes("board") || h.includes("type"))) {
      map.category = idx;
    } else if (map.qib === -1 && h.includes("qib")) {
      map.qib = idx;
    } else if (map.bNii === -1 && (h.includes("bnii") || h.includes("b nii") || h.includes("b hni") || h.includes("bhni") || (h.includes("nii") && h.includes("10")))) {
      map.bNii = idx;
    } else if (map.sNii === -1 && (h.includes("snii") || h.includes("s nii") || h.includes("s hni") || h.includes("shni"))) {
      map.sNii = idx;
    } else if (map.niiFallback === -1 && (h === "nii" || h.includes("nii") || h.includes("hni"))) {
      map.niiFallback = idx;
    } else if (map.retail === -1 && (h.includes("retail") || h === "rii" || h.includes("riis"))) {
      map.retail = idx;
    } else if (map.employee === -1 && h.includes("emp")) {
      map.employee = idx;
    } else if (map.total === -1 && h.includes("total")) {
      map.total = idx;
    }
  });

  return map;
}

/**
 * Parses HTML subscription tables using cheerio.
 */
export function parseHtmlSubscriptionTables(
  html: string,
  sourceName: string,
  defaultBoardType: BoardType = "MAINBOARD",
  nowMs: number = Date.now()
): RawSubscriptionRecord[] {
  if (!html.trim()) return [];
  const $ = cheerio.load(html);
  const results: RawSubscriptionRecord[] = [];

  $("table").each((_, tableEl) => {
    const $table = $(tableEl);
    const structure = extractTableStructure($, $table);
    if (!structure) return;

    const { headers, bodyRows } = structure;
    const cols = mapSubColumns(headers);
    if (cols.name === -1) return;
    if (cols.total === -1 && cols.qib === -1 && cols.retail === -1 && cols.niiFallback === -1) {
      return;
    }

    for (const rowEl of bodyRows) {
      const cells = $(rowEl).find("td").toArray();
      if (cells.length < 2 || cols.name >= cells.length) continue;

      const rawNameCell = $(cells[cols.name]).text().replace(/\s+/g, " ").trim();
      const companyName = cleanCompanyName(rawNameCell);
      if (isPlaceholderCompanyName(companyName)) continue;

      const categoryText =
        cols.category !== -1 && cols.category < cells.length
          ? $(cells[cols.category]).text().trim()
          : "";
      const boardType = detectBoardType(rawNameCell, categoryText, defaultBoardType);

      const readSub = (colIdx: number): number | undefined =>
        colIdx !== -1 && colIdx < cells.length
          ? parseSubscriptionX($(cells[colIdx]).text().trim())
          : undefined;

      const qibSubX = readSub(cols.qib);
      const bNiiSubX = readSub(cols.bNii) ?? readSub(cols.niiFallback);
      const sNiiSubX = readSub(cols.sNii);
      const retailSubX = readSub(cols.retail);
      const employeeSubX = readSub(cols.employee);
      const totalSubX = readSub(cols.total);

      if (
        qibSubX === undefined &&
        bNiiSubX === undefined &&
        sNiiSubX === undefined &&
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
        isAuthoritative: false,
        qibSubX,
        bNiiSubX,
        sNiiSubX,
        retailSubX,
        employeeSubX,
        totalSubX,
        subUpdatedAtMs: nowMs
      });
    }
  });

  return results;
}

/**
 * Extracts table text trimmed to maxChars (default 15,000) for optional Gemini HTML fallback.
 * Returns empty string if the HTML contains zero <table> elements so Gemini is never called
 * on JS-rendered shell pages (e.g. Next.js pages with no static tables).
 */
export function extractTrimmedTablesText(html: string, maxChars: number = 15_000): string {
  if (!html.trim()) return "";
  const $ = cheerio.load(html);
  if ($("table").length === 0) return "";
  $("script, style, noscript, svg, iframe, nav, footer").remove();

  const lines: string[] = [];
  $("table").each((idx, tableEl) => {
    const tableLines: string[] = [];
    $(tableEl)
      .find("tr")
      .each((_, tr) => {
        const cells = $(tr)
          .find("th, td")
          .toArray()
          .filter((c) => !/\bgmp\b/i.test($(c).attr("data-label") ?? ""))
          .map((c) => extractCellTextWithoutGmp($, c))
          .filter((t) => t.length > 0);
        if (cells.length > 0) {
          tableLines.push(cells.join(" | "));
        }
      });
    if (tableLines.length >= 2) {
      lines.push(`--- TABLE ${idx + 1} ---`, ...tableLines);
    }
  });

  const text = lines.join("\n").trim();
  if (!text) return "";

  if (text.length > maxChars) {
    return text.slice(0, maxChars);
  }
  return text;
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractTime12hFromText(raw: string): string | undefined {
  const m12 = raw.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)\b/i);
  if (m12) {
    const hh = Number(m12[1]);
    const mm = Number(m12[2]);
    if (hh >= 1 && hh <= 12 && mm >= 0 && mm <= 59) {
      return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")} ${m12[3].toUpperCase()}`;
    }
  }
  const m24 = raw.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::\d{2})?\b/);
  if (m24) {
    const h24 = Number(m24[1]);
    const mm = Number(m24[2]);
    const suffix = h24 >= 12 ? "PM" : "AM";
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${String(h12).padStart(2, "0")}:${String(mm).padStart(2, "0")} ${suffix}`;
  }
  return undefined;
}

function extractDateMsFromDayCell(raw: string, nowMs: number): number | null {
  const cleaned = raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const direct = parseFlexibleDateMs(cleaned, nowMs);
  if (direct !== null) return direct;

  // Match embedded date tokens like "01-12-26", "01-12-2026", "01 Dec 2026", "Dec 01, 2026", "01 Dec"
  const patterns = [
    /\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\b/,
    /\b\d{1,2}(?:st|nd|rd|th)?[\s\-,]+[A-Za-z]{3,9}(?:[\s\-,]+\d{2,4})?\b/,
    /\b[A-Za-z]{3,9}[\s\-]+\d{1,2}(?:st|nd|rd|th)?(?:[\s,]+\d{2,4})?\b/
  ];
  for (const regex of patterns) {
    const m = cleaned.match(regex);
    if (m) {
      const parsed = parseFlexibleDateMs(m[0], nowMs);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

type DailyColKind = "day" | "date" | "qib" | "nii" | "bnii" | "snii" | "retail" | "total";

function classifyDailySubHeader(rawHeader: string): DailyColKind | null {
  const norm = normalizeSubscriptionHeader(rawHeader);
  if (!norm || norm.includes("GMP") || norm.includes("ANCHOR") || norm.includes("APPLICATION")) {
    return null;
  }
  if (norm === "DAY" || norm === "ASON" || norm.startsWith("DAY") || norm.includes("SUBSCRIPTIONDAY")) {
    return "day";
  }
  if (norm === "DATE" || norm.includes("BIDDATE")) {
    return "date";
  }
  if (norm === "QIB" || norm.startsWith("QIB") || norm.includes("QUALIFIEDINSTITUTIONAL")) {
    return "qib";
  }
  if (
    norm === "BHNI" ||
    norm === "BNII" ||
    norm.startsWith("BHNI") ||
    norm.startsWith("BNII") ||
    norm.includes("BIGNII") ||
    norm.includes("ABOVE10L") ||
    norm.includes("TENLAKH")
  ) {
    return "bnii";
  }
  if (
    norm === "SHNI" ||
    norm === "SNII" ||
    norm.startsWith("SHNI") ||
    norm.startsWith("SNII") ||
    norm.includes("SMALLNII") ||
    norm.includes("BELOW10L")
  ) {
    return "snii";
  }
  if (
    norm === "NII" ||
    norm === "HNI" ||
    norm.startsWith("NII") ||
    norm.startsWith("HNI") ||
    norm.includes("NONINSTITUTIONAL")
  ) {
    return "nii";
  }
  if (norm === "RII" || norm === "RETAIL" || norm.startsWith("RII") || norm.startsWith("RETAIL")) {
    return "retail";
  }
  if (norm === "TOTAL" || norm.startsWith("TOTAL") || norm === "OVERALL") {
    return "total";
  }
  return null;
}

/**
 * Parses an InvestorGain per-IPO subscription page (`/subscription/<slug>/<id>/`)
 * to extract Day-Wise Subscription rows (Day 1, Day 2, Day 3, ...).
 * Strictly ignores any GMP column or GMP text.
 */
export function parseInvestorGainDetailDailySubscriptionHtml(
  html: string,
  nowMs: number = Date.now()
): DailySubscriptionEntry[] {
  if (!html || !html.trim()) return [];
  const $ = cheerio.load(html);

  let bestRows: DailySubscriptionEntry[] = [];

  $("table").each((_, tableEl) => {
    const $table = $(tableEl);
    const trs = $table.find("tr").toArray();
    if (trs.length < 2) return;

    // Try header mapping from the first 1..2 header rows
    let headerRowIdx = -1;
    let colMap: Partial<Record<DailyColKind, number>> = {};

    for (let r = 0; r < Math.min(2, trs.length); r += 1) {
      const cells = $(trs[r]).find("th, td").toArray();
      if (cells.length < 4) continue;
      const candidate: Partial<Record<DailyColKind, number>> = {};
      cells.forEach((cell, idx) => {
        const text = $(cell).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
        const kind = classifyDailySubHeader(text);
        if (kind && candidate[kind] === undefined) {
          candidate[kind] = idx;
        }
      });
      const subMetricCount = [
        candidate.qib,
        candidate.nii,
        candidate.bnii,
        candidate.snii,
        candidate.retail,
        candidate.total
      ].filter((v) => v !== undefined).length;
      if ((candidate.day !== undefined || candidate.date !== undefined) && subMetricCount >= 3) {
        headerRowIdx = r;
        colMap = candidate;
        break;
      }
    }

    // Fallback: check data-label attributes on first body row
    const bodyStart = headerRowIdx >= 0 ? headerRowIdx + 1 : 0;
    const byDayNum = new Map<number, DailySubscriptionEntry>();
    let sequentialDay = 0;

    for (let i = bodyStart; i < trs.length; i += 1) {
      const cells = $(trs[i]).find("td").toArray();
      if (cells.length < 4) continue;

      const rowMap: Partial<Record<DailyColKind, string>> = {};
      let usedDataLabels = false;

      cells.forEach((cell) => {
        const label = $(cell).attr("data-label")?.trim();
        if (!label) return;
        const kind = classifyDailySubHeader(label);
        if (kind && rowMap[kind] === undefined) {
          rowMap[kind] = extractCellTextWithoutGmp($, cell);
          usedDataLabels = true;
        }
      });

      if (!usedDataLabels) {
        if (headerRowIdx < 0) continue;
        for (const [kind, idx] of Object.entries(colMap) as [DailyColKind, number][]) {
          if (idx >= 0 && idx < cells.length) {
            rowMap[kind] = extractCellTextWithoutGmp($, cells[idx]);
          }
        }
      }

      const dayText = (rowMap.day ?? "").trim();
      const dateText = (rowMap.date ?? "").trim();
      const combinedDayDate = `${dayText} ${dateText}`.trim();
      if (!combinedDayDate) continue;

      // Skip summary / footer rows (e.g. "Total", "Shares Offered", "Applications")
      if (/^(total|overall|shares\s+offered|applications|anchor|qib|nii|rii|retail)\b/i.test(dayText)) {
        continue;
      }

      const explicitDayMatch = combinedDayDate.match(/\bday\s*(\d{1,2})\b/i);
      const parsedDateMs =
        extractDateMsFromDayCell(dateText, nowMs) ?? extractDateMsFromDayCell(dayText, nowMs);

      if (!explicitDayMatch && parsedDateMs === null) {
        continue;
      }

      const qibX = parseSubscriptionX(rowMap.qib ?? "") ?? 0;
      const bNiiX = parseSubscriptionX(rowMap.bnii ?? "") ?? 0;
      const sNiiX = parseSubscriptionX(rowMap.snii ?? "") ?? 0;
      let niiX = parseSubscriptionX(rowMap.nii ?? "") ?? 0;
      if (niiX === 0 && (bNiiX > 0 || sNiiX > 0)) {
        niiX = roundTwoDecimals((bNiiX * 2 + sNiiX) / 3);
      }
      const retailX = parseSubscriptionX(rowMap.retail ?? "") ?? 0;
      const totalX = parseSubscriptionX(rowMap.total ?? "") ?? 0;

      // Ignore empty/placeholder rows where all multiples are zero
      if (totalX <= 0 && qibX <= 0 && niiX <= 0 && bNiiX <= 0 && sNiiX <= 0 && retailX <= 0) {
        continue;
      }

      sequentialDay += 1;
      const dayNum = explicitDayMatch ? Number(explicitDayMatch[1]) : sequentialDay;
      if (!Number.isFinite(dayNum) || dayNum < 1 || dayNum > 10) continue;

      const dateLabel = parsedDateMs !== null ? formatIstShortDate(parsedDateMs) : "";
      const timeLabel = extractTime12hFromText(combinedDayDate);

      byDayNum.set(dayNum, {
        dayLabel: `Day ${dayNum}`,
        dateLabel,
        ...(timeLabel ? { timeLabel } : {}),
        qibX: roundTwoDecimals(qibX),
        niiX: roundTwoDecimals(niiX),
        bNiiX: roundTwoDecimals(bNiiX),
        sNiiX: roundTwoDecimals(sNiiX),
        retailX: roundTwoDecimals(retailX),
        totalX: roundTwoDecimals(totalX)
      });
    }

    const parsed = Array.from(byDayNum.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, 5)
      .map(([, entry]) => entry);

    if (parsed.length > bestRows.length) {
      bestRows = parsed;
    }
  });

  return bestRows;
}

export const MAX_ANCHOR_INVESTORS = 60;

export interface InvestorGainDetailEmpResult {
  empFound: boolean;
  empSubX: number | null;
  empShares: number | null;
  empLots: number | null;
  empPctOfTotal: number | null;
}

export interface AnchorInvestorParseResult {
  found: boolean;
  anchorInvestors: AnchorInvestorEntry[];
  anchorTotalCr: number;
  anchorCount: number;
}

export interface InvestorGainDetailPageParseResult {
  dailySubscriptions: DailySubscriptionEntry[];
  empFound: boolean;
  empSubX: number | null;
  empShares: number | null;
  empLots: number | null;
  empPctOfTotal: number | null;
  anchorFound: boolean;
  anchorInvestors: AnchorInvestorEntry[];
  anchorTotalCr: number;
  anchorCount: number;
}

function parseDetailCountValue(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || /^([\-–—]+|na|n\/a|tba|nil|none)$/i.test(cleaned)) return null;
  if (cleaned.includes("%")) return null;
  const num = parseNumericValue(cleaned);
  if (num === undefined || !Number.isFinite(num) || num < 0) return null;
  if (/\bcr(?:ore)?s?\b/i.test(cleaned)) {
    return Math.round(num * 10_000_000);
  }
  if (/\blakh?s?\b/i.test(cleaned)) {
    return Math.round(num * 100_000);
  }
  return Math.round(num);
}

function parseDetailPercentValue(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || /^([\-–—]+|na|n\/a|tba|nil|none)$/i.test(cleaned)) return null;
  const num = parseNumericValue(cleaned.replace(/%/g, ""));
  if (num === undefined || !Number.isFinite(num) || num < 0) return null;
  return roundTwoDecimals(num);
}

function parseDetailAmountCrValue(raw: string | undefined, headerText: string = ""): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || /^([\-–—]+|na|n\/a|tba|nil|none)$/i.test(cleaned)) return null;
  const parsed = parseIssueSizeCr(cleaned);
  if (parsed === undefined || !Number.isFinite(parsed) || parsed < 0) return null;
  if (!/\b(?:cr|crore|lakh)\b/i.test(cleaned) && /\blakh/i.test(headerText) && !/\bcr\b/i.test(headerText)) {
    return roundTwoDecimals(parsed / 100);
  }
  return roundTwoDecimals(parsed);
}

function isGmpHeaderOrLabel(raw: string): boolean {
  const norm = normalizeSubscriptionHeader(raw);
  return norm.includes("GMP") || norm.includes("GREYMARKET") || norm.includes("GRAYMARKET");
}

function isEmpCategoryLabel(raw: string): boolean {
  const cleaned = raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return false;
  if (
    /\b(?:total|grand\s*total|qib|nii|b?nii|s?nii|s?hni|b?hni|retail|rii|anchor|market\s*maker)\b/i.test(
      cleaned
    )
  ) {
    return false;
  }
  return /\b(?:emp|employees?)\b/i.test(cleaned);
}

const OTHER_CATEGORY_LABEL_REGEX =
  /\b(?:qib|nii|b?nii|s?nii|s?hni|b?hni|retail|rii|anchor|market\s*maker)\b/i;

type EmpColKind = "category" | "totalX" | "sharesBid" | "sharesOffered" | "lots" | "pctOfTotal";

function classifyEmpTableHeader(rawHeader: string): EmpColKind | null {
  if (isGmpHeaderOrLabel(rawHeader)) return null;
  const rawLower = rawHeader.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  const norm = normalizeSubscriptionHeader(rawHeader);
  if (!norm && !rawLower.includes("%")) return null;
  if (norm.includes("ANCHOR") || norm.includes("DAY") || norm.includes("DATE")) return null;

  // Check % of total FIRST so "Total %" never collides with "totalX"
  if (
    norm === "OFTOTAL" ||
    norm === "PCTOFTOTAL" ||
    norm === "PERCENTOFTOTAL" ||
    norm === "TOTALPCT" ||
    norm === "TOTALPERCENT" ||
    norm === "PERCENTAGE" ||
    norm === "SHARESOFTOTAL" ||
    ((rawLower.includes("%") || norm.includes("PCT") || norm.includes("PERCENT")) &&
      (norm.includes("TOTAL") || norm.includes("SHARE") || norm.includes("SUB") || rawLower.trim() === "%"))
  ) {
    return "pctOfTotal";
  }

  if (
    norm === "CATEGORY" ||
    norm === "INVESTOR" ||
    norm === "QUOTA" ||
    norm === "SEGMENT" ||
    norm === "PARTICULARS" ||
    norm.includes("INVESTORCATEGORY") ||
    norm.includes("BIDDERCATEGORY")
  ) {
    return "category";
  }

  if (
    norm === "LOT" ||
    norm === "LOTS" ||
    norm === "NOOFLOTS" ||
    norm === "TOTALLOTS" ||
    norm === "BIDLOTS" ||
    norm.includes("LOTS")
  ) {
    return "lots";
  }

  if (
    norm === "SHARES" ||
    norm === "NOOFSHARES" ||
    norm === "TOTALSHARES" ||
    norm.includes("SHARESBID") ||
    norm.includes("SHARESAPPLIED") ||
    norm.includes("SHARESSUBSCRIBED")
  ) {
    return "sharesBid";
  }

  if (
    norm.includes("SHARESOFFERED") ||
    norm.includes("SHARESALLOTTED") ||
    norm.includes("SHARES")
  ) {
    return "sharesOffered";
  }

  if (
    !norm.includes("APPLICATION") &&
    !norm.includes("AMOUNT") &&
    !norm.includes("OFFER") &&
    (norm === "TOTAL" ||
      norm === "TOTALX" ||
      norm === "SUB" ||
      norm === "SUBX" ||
      norm === "SUBSCRIPTION" ||
      norm === "SUBSCRIPTIONX" ||
      norm === "SUBSCRIPTIONTIMES" ||
      norm === "TIMES" ||
      norm === "MULTIPLE" ||
      norm.startsWith("TOTAL") ||
      norm.startsWith("SUBSCRIPTION") ||
      /\(\s*x\s*\)/i.test(rawLower))
  ) {
    return "totalX";
  }

  return null;
}

function parseNonNegativeSubX(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const val = parseSubscriptionX(raw);
  if (val === undefined || !Number.isFinite(val) || val < 0) return null;
  return roundTwoDecimals(val);
}

interface EmpKvPair {
  label: string;
  value: string;
}

function extractEmpFromKvAndText(
  pairs: EmpKvPair[],
  cleanText: string
): InvestorGainDetailEmpResult | null {
  let empSubX: number | null = null;
  let sharesBidVal: number | null = null;
  let sharesOtherVal: number | null = null;
  let empLots: number | null = null;
  let empPctOfTotal: number | null = null;

  for (const pair of pairs) {
    const label = pair.label.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    const val = pair.value.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    if (!label || !val || isGmpHeaderOrLabel(label) || isGmpHeaderOrLabel(val)) continue;
    if (OTHER_CATEGORY_LABEL_REGEX.test(label)) continue;

    const kind = classifyEmpTableHeader(label);
    if (kind === "totalX" || /\b(?:sub|subscription|multiple|times)\b/i.test(label) || isEmpCategoryLabel(label)) {
      if (empSubX === null) {
        const parsed = parseNonNegativeSubX(val);
        if (parsed !== null) {
          empSubX = parsed;
          continue;
        }
      }
    }
    if (kind === "sharesBid" || /\bshares?\s*(?:bid(?:\s*for)?|applied|subscribed)\b/i.test(label)) {
      if (sharesBidVal === null) {
        const parsed = parseDetailCountValue(val);
        if (parsed !== null) {
          sharesBidVal = parsed;
          continue;
        }
      }
    }
    if (kind === "sharesOffered" || /\bshares?\b/i.test(label)) {
      if (sharesOtherVal === null) {
        const parsed = parseDetailCountValue(val);
        if (parsed !== null) {
          sharesOtherVal = parsed;
          continue;
        }
      }
    }
    if (kind === "lots" || /\blots?\b/i.test(label)) {
      if (empLots === null) {
        const parsed = parseDetailCountValue(val);
        if (parsed !== null) {
          empLots = parsed;
          continue;
        }
      }
    }
    if (kind === "pctOfTotal" || /(?:%|pct|percent).*total/i.test(label)) {
      if (empPctOfTotal === null) {
        const parsed = parseDetailPercentValue(val);
        if (parsed !== null) {
          empPctOfTotal = parsed;
          continue;
        }
      }
    }
  }

  // Fallback text-pattern extraction on the EMP card block text
  if (empSubX === null) {
    const xMatch = cleanText.match(/\b(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:x|times)\b/i);
    if (xMatch) {
      empSubX = parseNonNegativeSubX(xMatch[1]);
    } else {
      const lblSubMatch = cleanText.match(
        /\b(?:sub(?:scription)?|multiple|times)\s*[:\-]?\s*(\d+(?:,\d+)*(?:\.\d+)?)\b/i
      );
      if (lblSubMatch) {
        empSubX = parseNonNegativeSubX(lblSubMatch[1]);
      }
    }
  }

  let empShares = sharesBidVal ?? sharesOtherVal;
  if (empShares === null) {
    const bidSharesMatch = cleanText.match(
      /\bshares?\s*(?:bid(?:\s*for)?|applied|subscribed)\s*[:\-]?\s*([\d,]+(?:\.\d+)?(?:\s*(?:cr(?:ore)?s?|lakh?s?))?)/i
    );
    if (bidSharesMatch) {
      empShares = parseDetailCountValue(bidSharesMatch[1]);
    }
  }
  if (empShares === null) {
    const sharesLabelMatch = cleanText.match(
      /\bshares?(?:\s*(?:offered|reserved|allotted))?\s*[:\-]?\s*([\d,]+(?:\.\d+)?(?:\s*(?:cr(?:ore)?s?|lakh?s?))?)/i
    );
    const sharesSuffixMatch = cleanText.match(
      /\b([\d,]+(?:\.\d+)?(?:\s*(?:cr(?:ore)?s?|lakh?s?))?)\s*shares?\b/i
    );
    empShares = parseDetailCountValue(sharesLabelMatch?.[1] ?? sharesSuffixMatch?.[1]);
  }

  if (empLots === null) {
    const lotsLabelMatch = cleanText.match(/\blots?\s*[:\-]?\s*([\d,]+(?:\.\d+)?)\b/i);
    const lotsSuffixMatch = cleanText.match(/\b([\d,]+(?:\.\d+)?)\s*lots?\b/i);
    empLots = parseDetailCountValue(lotsLabelMatch?.[1] ?? lotsSuffixMatch?.[1]);
  }

  if (empPctOfTotal === null) {
    const pctLabelMatch = cleanText.match(
      /(?:%\s*of\s*total|\bpct\s*of\s*total|\bpercent(?:age)?\s*of\s*total)\s*[:\-]?\s*([\d,.]+\s*%?)/i
    );
    const pctSuffixMatch = cleanText.match(/\b([\d,.]+)\s*%\s*(?:of\s*total)?/i);
    empPctOfTotal = parseDetailPercentValue(pctLabelMatch?.[1] ?? pctSuffixMatch?.[1]);
  }

  if (empSubX === null && empShares === null && empLots === null && empPctOfTotal === null) {
    return null;
  }

  return {
    empFound: true,
    empSubX,
    empShares,
    empLots,
    empPctOfTotal
  };
}

/**
 * Parses the EMP / Employees row or card from an InvestorGain per-IPO live subscription detail page.
 * Supports:
 * 1. `data-label` responsive table rows
 * 2. Standard horizontal category tables (scanning up to 4 header rows)
 * 3. 2-column vertical key-value EMP tables inside an EMP card/section
 * 4. "EMP" card / div / flex / list stat blocks (multiple, shares, lots, optional % of total)
 * When the EMP row/card is absent, returns empFound=false with all 4 numeric fields set to null (never 0).
 */
export function parseInvestorGainDetailEmpHtml(html: string): InvestorGainDetailEmpResult {
  const empty: InvestorGainDetailEmpResult = {
    empFound: false,
    empSubX: null,
    empShares: null,
    empLots: null,
    empPctOfTotal: null
  };
  if (!html || !html.trim()) return empty;
  const $ = cheerio.load(html);

  let foundResult: InvestorGainDetailEmpResult | null = null;

  $("table").each((_, tableEl) => {
    if (foundResult) return;
    const $table = $(tableEl);
    const allRows = $table.find("tr").toArray();
    if (allRows.length < 2) return;

    // 1. Try data-label responsive rows
    const tbodyRows = $table.find("tbody tr").toArray();
    const dataLabelRows = (tbodyRows.length > 0 ? tbodyRows : allRows).filter(
      (rowEl) => $(rowEl).children("td[data-label]").length >= 2
    );

    if (dataLabelRows.length > 0) {
      for (const rowEl of dataLabelRows) {
        const directCells = $(rowEl).children("td").toArray();
        let catText = "";
        let totalText: string | undefined;
        let sharesBidText: string | undefined;
        let sharesOfferedText: string | undefined;
        let lotsText: string | undefined;
        let pctText: string | undefined;

        for (const cell of directCells) {
          const label = $(cell).attr("data-label")?.trim() ?? "";
          const kind = classifyEmpTableHeader(label);
          if (!kind) continue;
          const text = extractCellTextWithoutGmp($, cell);
          if (kind === "category" && !catText) catText = text;
          else if (kind === "totalX" && totalText === undefined) totalText = text;
          else if (kind === "sharesBid" && sharesBidText === undefined) sharesBidText = text;
          else if (kind === "sharesOffered" && sharesOfferedText === undefined) sharesOfferedText = text;
          else if (kind === "lots" && lotsText === undefined) lotsText = text;
          else if (kind === "pctOfTotal" && pctText === undefined) pctText = text;
        }

        if (!catText && directCells.length > 0) {
          catText = extractCellTextWithoutGmp($, directCells[0]);
        }

        if (
          isEmpCategoryLabel(catText) &&
          (totalText !== undefined ||
            sharesBidText !== undefined ||
            sharesOfferedText !== undefined ||
            lotsText !== undefined ||
            pctText !== undefined)
        ) {
          const empSubX = parseNonNegativeSubX(totalText);
          const empShares = parseDetailCountValue(sharesBidText ?? sharesOfferedText);
          const empLots = parseDetailCountValue(lotsText);
          const empPctOfTotal = parseDetailPercentValue(pctText);
          if (
            empSubX !== null ||
            empShares !== null ||
            empLots !== null ||
            empPctOfTotal !== null
          ) {
            foundResult = {
              empFound: true,
              empSubX,
              empShares,
              empLots,
              empPctOfTotal
            };
            return;
          }
        }
      }
    }

    // 2. Standard header-based table parsing
    let headerRowIdx = -1;
    let colMap: Partial<Record<EmpColKind, number>> = {};

    for (let r = 0; r < Math.min(4, allRows.length); r += 1) {
      const cells = $(allRows[r]).find("th, td").toArray();
      if (cells.length < 2) continue;
      const candidate: Partial<Record<EmpColKind, number>> = {};
      cells.forEach((cell, idx) => {
        const text = $(cell).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
        const kind = classifyEmpTableHeader(text);
        if (kind && candidate[kind] === undefined) {
          candidate[kind] = idx;
        }
      });
      const metricCols = [
        candidate.totalX,
        candidate.sharesBid ?? candidate.sharesOffered,
        candidate.lots,
        candidate.pctOfTotal
      ].filter((v) => v !== undefined).length;
      if (metricCols >= 2 || (candidate.category !== undefined && metricCols >= 1)) {
        headerRowIdx = r;
        colMap = candidate;
        break;
      }
    }

    if (headerRowIdx !== -1) {
      const categoryCol = colMap.category ?? 0;
      const sharesCol = colMap.sharesBid ?? colMap.sharesOffered;
      const bodyRows =
        $table.find("tbody tr").length > 0 && headerRowIdx < $table.find("thead tr").length
          ? $table.find("tbody tr").toArray()
          : allRows.slice(headerRowIdx + 1);

      for (const rowEl of bodyRows) {
        const cells = $(rowEl).find("th, td").toArray();
        if (cells.length < 2 || categoryCol >= cells.length) continue;

        const labelText = extractCellTextWithoutGmp($, cells[categoryCol]);
        if (!isEmpCategoryLabel(labelText)) continue;

        const readCol = (idx: number | undefined): string | undefined =>
          idx !== undefined && idx >= 0 && idx < cells.length
            ? extractCellTextWithoutGmp($, cells[idx])
            : undefined;

        const empSubX = parseNonNegativeSubX(readCol(colMap.totalX));
        const empShares = parseDetailCountValue(readCol(sharesCol));
        const empLots = parseDetailCountValue(readCol(colMap.lots));
        const empPctOfTotal = parseDetailPercentValue(readCol(colMap.pctOfTotal));

        if (
          empSubX !== null ||
          empShares !== null ||
          empLots !== null ||
          empPctOfTotal !== null
        ) {
          foundResult = {
            empFound: true,
            empSubX,
            empShares,
            empLots,
            empPctOfTotal
          };
          return;
        }
      }
    }

    // 3. 2-column vertical key-value table inside an EMP card/section
    const captionText = $table.find("caption").text().trim();
    const firstRowCells = $(allRows[0]).find("th, td").toArray();
    const firstRowSingleHeader =
      firstRowCells.length === 1 ? extractCellTextWithoutGmp($, firstRowCells[0]) : "";
    const tableContextText = [captionText, firstRowSingleHeader, getPrecedingTableContextText($, $table)]
      .filter(Boolean)
      .join(" ");
    if (isEmpCategoryLabel(tableContextText)) {
      const kvPairs: EmpKvPair[] = [];
      for (const rowEl of allRows) {
        const cells = $(rowEl).find("th, td").toArray();
        if (cells.length !== 2) continue;
        const label = extractCellTextWithoutGmp($, cells[0]);
        const value = extractCellTextWithoutGmp($, cells[1]);
        if (label && value) {
          kvPairs.push({ label, value });
        }
      }
      if (kvPairs.length > 0) {
        const kvText = kvPairs.map((p) => `${p.label}: ${p.value}`).join("\n");
        const parsedKv = extractEmpFromKvAndText(kvPairs, kvText);
        if (parsedKv) {
          foundResult = parsedKv;
        }
      }
    }
  });

  if (foundResult) return foundResult;

  // 4. "EMP" Card / div / flex / list block fallback
  const titleSelector =
    "h1, h2, h3, h4, h5, h6, strong, b, span, p, div, th, .card-header, .card-title, .badge";
  $(titleSelector).each((_, el) => {
    if (foundResult) return;
    const $el = $(el);
    if ($el.children("table, ul, ol").length > 0) return;

    const titleText = extractCellTextWithoutGmp($, el);
    if (!titleText || titleText.length > 50 || !isEmpCategoryLabel(titleText)) return;

    // Walk up 0..4 ancestor containers to locate the enclosing EMP card
    let $current = $el;
    for (let depth = 0; depth <= 4; depth += 1) {
      if (depth > 0) {
        const $parent = $current.parent();
        if ($parent.length === 0) break;
        const tagName = (($parent.get(0) as { tagName?: string } | undefined)?.tagName ?? "").toLowerCase();
        if (tagName === "body" || tagName === "html") break;
        $current = $parent;
      }

      const $clone = $current.clone();
      $clone.find("small").each((_, sEl) => {
        const t = $(sEl).text();
        if (/\bgmp\b/i.test(t) || /grey\s*market|gray\s*market/i.test(t)) {
          $(sEl).remove();
        }
      });
      $clone.find("br, li, p, div, tr, dt, dd").after("\n");
      const rawCardText = stripGmpText(
        $clone.text().replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trim()
      );
      if (!rawCardText || rawCardText.length > 600) {
        if (rawCardText.length > 600) break;
        continue;
      }
      if (OTHER_CATEGORY_LABEL_REGEX.test(rawCardText)) {
        break;
      }
      if (!/\b(?:\d+(?:\.\d+)?\s*(?:x|times)|shares?|lots?)\b/i.test(rawCardText)) {
        continue;
      }

      const pairs: EmpKvPair[] = [];
      $current.find("li, tr, div, p").each((_, rowEl) => {
        const $row = $(rowEl);
        if ($row.find("li, tr, div, p").length > 2) return;
        const directChildren = $row.children().toArray();
        if (directChildren.length === 2) {
          const left = extractCellTextWithoutGmp($, directChildren[0]);
          const right = extractCellTextWithoutGmp($, directChildren[1]);
          if (left && right) {
            if (/^\d/.test(left) && !/^\d/.test(right)) {
              pairs.push({ label: right, value: left });
            } else {
              pairs.push({ label: left, value: right });
            }
            return;
          }
        }
        const rowText = extractCellTextWithoutGmp($, rowEl);
        const colonIdx = rowText.indexOf(":");
        if (colonIdx > 0 && colonIdx < rowText.length - 1) {
          pairs.push({
            label: rowText.slice(0, colonIdx).trim(),
            value: rowText.slice(colonIdx + 1).trim()
          });
        }
      });
      $current.find("dt").each((_, dtEl) => {
        const $dd = $(dtEl).next("dd");
        if ($dd.length > 0) {
          const label = extractCellTextWithoutGmp($, dtEl);
          const value = extractCellTextWithoutGmp($, $dd.get(0));
          if (label && value) {
            pairs.push({ label, value });
          }
        }
      });

      const parsedCard = extractEmpFromKvAndText(pairs, rawCardText);
      if (parsedCard) {
        foundResult = parsedCard;
        return;
      }
    }
  });

  return foundResult ?? empty;
}

type AnchorColKind =
  | "srNo"
  | "name"
  | "sharesAllotted"
  | "amountCr"
  | "pctAllocated"
  | "pctOfIssue";

function classifyAnchorTableHeader(
  rawHeader: string,
  hasAnchorContext: boolean
): AnchorColKind | null {
  if (isGmpHeaderOrLabel(rawHeader)) return null;
  const rawLower = rawHeader.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  const norm = normalizeSubscriptionHeader(rawHeader);
  if (!norm && !rawLower.includes("%")) return null;

  if (
    norm === "SRNO" ||
    norm === "SNO" ||
    norm === "SLNO" ||
    norm === "SERIALNO" ||
    norm === "NO" ||
    rawLower === "#"
  ) {
    return "srNo";
  }

  const hasPct = rawLower.includes("%") || norm.includes("PCT") || norm.includes("PERCENT");
  if (hasPct) {
    if (norm.includes("ISSUE") || norm.includes("OFFER") || norm.includes("IPO")) {
      return "pctOfIssue";
    }
    if (norm.includes("ALLOC") || norm.includes("ANCHOR") || norm.includes("PORTION")) {
      return "pctAllocated";
    }
    return null;
  }

  if (norm.includes("ALLOCATED") && !norm.includes("SHARE") && !norm.includes("AMOUNT")) {
    return "pctAllocated";
  }

  if (
    norm.includes("OFISSUE") &&
    !norm.includes("SHARE") &&
    !norm.includes("AMOUNT")
  ) {
    return "pctOfIssue";
  }

  if (
    norm.includes("ANCHORINVESTOR") ||
    norm.includes("INVESTORNAME") ||
    norm.includes("NAMEOFINVESTOR") ||
    norm.includes("NAMEOFANCHOR") ||
    norm === "INVESTOR" ||
    norm === "INVESTORS" ||
    norm === "ANCHORINVESTORS" ||
    norm === "ANCHORS" ||
    norm === "ANCHOR" ||
    (hasAnchorContext &&
      (norm === "NAME" || norm === "PARTICULARS" || norm === "MUTUALFUND" || norm.includes("FUNDNAME")))
  ) {
    return "name";
  }

  if (
    norm.includes("SHARE") ||
    norm.includes("ALLOTTED")
  ) {
    return "sharesAllotted";
  }

  if (
    (norm.includes("AMOUNT") ||
      norm.includes("VALUE") ||
      norm.includes("INCR") ||
      norm.includes("RSCR") ||
      norm.includes("CRORE") ||
      rawLower.includes("₹")) &&
    !norm.includes("PRICE")
  ) {
    return "amountCr";
  }

  return null;
}

function getPrecedingTableContextText($: cheerio.CheerioAPI, $table: cheerio.Cheerio<any>): string {
  const parts: string[] = [];
  const caption = $table.find("caption").text().trim();
  if (caption) parts.push(caption);

  const prev = $table.prevAll("h1, h2, h3, h4, h5, h6, p, strong, div.card-header, div.panel-heading").first();
  if (prev.length > 0) {
    parts.push(prev.text().trim());
  }
  const parentHeading = $table.parent().prevAll("h1, h2, h3, h4, h5, h6").first();
  if (parentHeading.length > 0) {
    parts.push(parentHeading.text().trim());
  }
  const cardHeading = $table
    .closest("div.card, section, div.panel")
    .find("h1, h2, h3, h4, h5, h6, .card-header, .panel-heading")
    .first();
  if (cardHeading.length > 0) {
    parts.push(cardHeading.text().trim());
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function isSkippedAnchorRowName(name: string): boolean {
  const trimmed = name.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!trimmed) return true;
  if (/^([\-–—]+|na|n\/a|tba|nil|none)$/i.test(trimmed)) return true;
  if (/^(?:total|grand\s*total|sub[\s\-]*total|summary)\b/i.test(trimmed)) return true;
  if (/^no\s+anchor\b/i.test(trimmed)) return true;
  const norm = normalizeSubscriptionHeader(trimmed);
  if (
    norm === "ANCHORINVESTOR" ||
    norm === "ANCHORINVESTORS" ||
    norm === "INVESTORNAME" ||
    norm === "NAMEOFANCHORINVESTOR"
  ) {
    return true;
  }
  return false;
}

/**
 * Parses the Anchor Investor table from an InvestorGain per-IPO subscription detail page.
 * Extracts up to MAX_ANCHOR_INVESTORS (60) rows: investor name, shares allotted,
 * amount in Cr, % allocated, % of issue, plus anchorTotalCr and anchorCount.
 * When missing, returns an empty list [] (never null), anchorTotalCr=0, anchorCount=0.
 */
export function parseInvestorGainDetailAnchorInvestorsHtml(
  html: string
): AnchorInvestorParseResult {
  const empty: AnchorInvestorParseResult = {
    found: false,
    anchorInvestors: [],
    anchorTotalCr: 0,
    anchorCount: 0
  };
  if (!html || !html.trim()) return empty;
  const $ = cheerio.load(html);

  let bestRows: AnchorInvestorEntry[] = [];

  $("table").each((_, tableEl) => {
    const $table = $(tableEl);
    const allRows = $table.find("tr").toArray();
    if (allRows.length < 2) return;

    const contextText = getPrecedingTableContextText($, $table);
    const hasAnchorContext = /\banchor\b/i.test(contextText);

    // 1. Check data-label rows
    const tbodyRows = $table.find("tbody tr").toArray();
    const dataLabelRows = (tbodyRows.length > 0 ? tbodyRows : allRows).filter(
      (rowEl) => $(rowEl).children("td[data-label]").length >= 2
    );

    if (dataLabelRows.length > 0) {
      const sampleLabels = $(dataLabelRows[0])
        .children("td[data-label]")
        .toArray()
        .map((c) => $(c).attr("data-label") ?? "");
      const looksLikeSubTable = sampleLabels.some((lbl) => {
        const n = normalizeSubscriptionHeader(lbl);
        return n === "DAY" || n === "QIB" || n === "SUBSCRIPTION" || n === "TOTALX";
      });
      if (!looksLikeSubTable) {
        const dlKinds = sampleLabels.map((lbl) => classifyAnchorTableHeader(lbl, hasAnchorContext));
        const hasName = dlKinds.includes("name");
        const hasMetric = dlKinds.includes("amountCr") || dlKinds.includes("sharesAllotted");
        if (hasName && hasMetric) {
          const parsedDlRows: AnchorInvestorEntry[] = [];
          for (const rowEl of dataLabelRows) {
            const cells = $(rowEl).children("td").toArray();
            let name = "";
            let sharesText: string | undefined;
            let amountText: string | undefined;
            let amountHeader = "";
            let pctAllocText: string | undefined;
            let pctIssueText: string | undefined;

            for (const cell of cells) {
              const rawLbl = $(cell).attr("data-label")?.trim() ?? "";
              const kind = classifyAnchorTableHeader(rawLbl, hasAnchorContext);
              if (!kind) continue;
              const text = extractCellTextWithoutGmp($, cell);
              if (kind === "name" && !name) name = text;
              else if (kind === "sharesAllotted" && sharesText === undefined) sharesText = text;
              else if (kind === "amountCr" && amountText === undefined) {
                amountText = text;
                amountHeader = rawLbl;
              } else if (kind === "pctAllocated" && pctAllocText === undefined) pctAllocText = text;
              else if (kind === "pctOfIssue" && pctIssueText === undefined) pctIssueText = text;
            }

            if (isSkippedAnchorRowName(name)) continue;
            const sharesAllotted = parseDetailCountValue(sharesText);
            const amountCr = parseDetailAmountCrValue(amountText, amountHeader);
            const pctAllocated = parseDetailPercentValue(pctAllocText);
            const pctOfIssue = parseDetailPercentValue(pctIssueText);
            if (
              sharesAllotted === null &&
              amountCr === null &&
              pctAllocated === null &&
              pctOfIssue === null
            ) {
              continue;
            }
            parsedDlRows.push({
              name,
              sharesAllotted,
              amountCr,
              pctAllocated,
              pctOfIssue
            });
          }
          if (parsedDlRows.length > bestRows.length) {
            bestRows = parsedDlRows;
          }
          return;
        }
      }
    }

    // 2. Standard header-row parsing
    let headerRowIdx = -1;
    let headerTexts: string[] = [];
    let colMap: Partial<Record<AnchorColKind, number>> = {};

    for (let r = 0; r < Math.min(2, allRows.length); r += 1) {
      const cells = $(allRows[r]).find("th, td").toArray();
      if (cells.length < 2) continue;
      const texts = cells.map((cell) =>
        $(cell).text().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
      );
      const looksLikeSubTable = texts.some((t) => {
        const n = normalizeSubscriptionHeader(t);
        return (
          n === "DAY" ||
          n === "QIB" ||
          n === "SUBSCRIPTION" ||
          n === "SUBSCRIPTIONTIMES" ||
          n === "GMP"
        );
      });
      if (looksLikeSubTable) continue;

      const candidate: Partial<Record<AnchorColKind, number>> = {};
      texts.forEach((t, idx) => {
        const kind = classifyAnchorTableHeader(t, hasAnchorContext);
        if (kind && candidate[kind] === undefined) {
          candidate[kind] = idx;
        }
      });

      const hasAnchorSpecificHeader = texts.some((t) => /\b(?:anchor|investor)\b/i.test(t));
      const hasNameCol = candidate.name !== undefined;
      const hasMetricCol =
        candidate.amountCr !== undefined || candidate.sharesAllotted !== undefined;

      if (hasNameCol && hasMetricCol && (hasAnchorSpecificHeader || hasAnchorContext || candidate.pctAllocated !== undefined)) {
        headerRowIdx = r;
        headerTexts = texts;
        colMap = candidate;
        break;
      }
    }

    if (headerRowIdx === -1 || colMap.name === undefined) return;

    const bodyRows =
      $table.find("tbody tr").length > 0 && headerRowIdx < $table.find("thead tr").length
        ? $table.find("tbody tr").toArray()
        : allRows.slice(headerRowIdx + 1);

    const parsedRows: AnchorInvestorEntry[] = [];
    const amountHeaderText =
      colMap.amountCr !== undefined ? headerTexts[colMap.amountCr] ?? "" : "";

    for (const rowEl of bodyRows) {
      const cells = $(rowEl).find("td, th").toArray();
      if (cells.length < 2 || colMap.name >= cells.length) continue;

      const name = extractCellTextWithoutGmp($, cells[colMap.name]);
      if (isSkippedAnchorRowName(name)) continue;

      const readCol = (idx: number | undefined): string | undefined =>
        idx !== undefined && idx >= 0 && idx < cells.length
          ? extractCellTextWithoutGmp($, cells[idx])
          : undefined;

      const sharesAllotted = parseDetailCountValue(readCol(colMap.sharesAllotted));
      const amountCr = parseDetailAmountCrValue(readCol(colMap.amountCr), amountHeaderText);
      const pctAllocated = parseDetailPercentValue(readCol(colMap.pctAllocated));
      const pctOfIssue = parseDetailPercentValue(readCol(colMap.pctOfIssue));

      if (
        sharesAllotted === null &&
        amountCr === null &&
        pctAllocated === null &&
        pctOfIssue === null
      ) {
        continue;
      }

      parsedRows.push({
        name,
        sharesAllotted,
        amountCr,
        pctAllocated,
        pctOfIssue
      });
    }

    if (parsedRows.length > bestRows.length) {
      bestRows = parsedRows;
    }
  });

  if (bestRows.length === 0) return empty;

  const capped = bestRows.slice(0, MAX_ANCHOR_INVESTORS);
  const anchorTotalCr = roundTwoDecimals(
    capped.reduce((sum, entry) => sum + (entry.amountCr ?? 0), 0)
  );
  return {
    found: true,
    anchorInvestors: capped,
    anchorTotalCr,
    anchorCount: capped.length
  };
}

/**
 * Parses an InvestorGain per-IPO subscription detail page (`/subscription/<slug>/<id>/`)
 * for Day-Wise subscriptions, EMP row metrics, and Anchor Investor table rows.
 */
export function parseInvestorGainDetailPageHtml(
  html: string,
  nowMs: number = Date.now()
): InvestorGainDetailPageParseResult {
  const dailySubscriptions = parseInvestorGainDetailDailySubscriptionHtml(html, nowMs);
  const emp = parseInvestorGainDetailEmpHtml(html);
  const anchor = parseInvestorGainDetailAnchorInvestorsHtml(html);
  return {
    dailySubscriptions,
    empFound: emp.empFound,
    empSubX: emp.empSubX,
    empShares: emp.empShares,
    empLots: emp.empLots,
    empPctOfTotal: emp.empPctOfTotal,
    anchorFound: anchor.found,
    anchorInvestors: anchor.anchorInvestors,
    anchorTotalCr: anchor.anchorTotalCr,
    anchorCount: anchor.anchorCount
  };
}

