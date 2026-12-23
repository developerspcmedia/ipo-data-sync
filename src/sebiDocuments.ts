import * as cheerio from "cheerio";
import { isListed } from "./dates.js";
import {
  deriveOfferDocumentSourceFromUrls,
  sanitizeAllowedOfferDocumentUrl
} from "./documentOverrides.js";
import type { HttpFetchOptions, HttpResponseResult } from "./http.js";
import { canonicalComparisonTokens } from "./normalize.js";
import type {
  IpoBundleItem,
  OfferDocumentField,
  OfferDocumentsFoundCounts,
  SebiListType,
  SebiOfferDocumentFetchResult,
  SebiOfferDocumentRecord
} from "./types.js";

export const SEBI_BASE_ORIGIN = "https://www.sebi.gov.in";

export const SEBI_DRAFT_LIST_URL =
  "https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=10";
export const SEBI_RHP_LIST_URL =
  "https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=11";
export const SEBI_FINAL_LIST_URL =
  "https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=12";

export const SEBI_TIMEOUT_MS = 15_000;
export const SEBI_MAX_RETRIES = 1;
export const SEBI_DEFAULT_MAX_DETAIL_PAGES_PER_LIST = 25;
export const SEBI_MAX_NOT_MATCHED_LOG = 20;

export const SEBI_LIST_CONFIGS: ReadonlyArray<{
  listType: SebiListType;
  url: string;
}> = [
  { listType: "draft", url: SEBI_DRAFT_LIST_URL },
  { listType: "rhp", url: SEBI_RHP_LIST_URL },
  { listType: "final", url: SEBI_FINAL_LIST_URL }
];

export interface SebiTextFetcher {
  fetchText(url: string, options?: HttpFetchOptions): Promise<HttpResponseResult>;
}

const REJECTED_TITLE_MODIFIER_REGEX =
  /\b(?:addendum|corrigendum|notice|price[\s-]+band)\b/i;

const DOC_TYPE_ONLY_REGEX =
  /^(?:(?:draft\s+red\s+herring|red\s+herring|draft\s+abridged|abridged|final|shelf|tranche|updated|pre-?filed|confidential)\s+)*(?:drhp|rhp|prospectus)$/i;

const GENERIC_SEBI_HEADINGS = new Set<string>([
  "sebi",
  "securities and exchange board of india",
  "public issues",
  "filings",
  "draft offer documents",
  "red herring documents",
  "final offer documents",
  "other documents",
  "home",
  "search",
  "menu",
  "navigation"
]);

const NON_HTML_EXTENSION_REGEX = /\.(?:pdf|zip|rar|doc|docx|xls|xlsx|csv|ppt|pptx|png|jpe?g|gif|svg|mp4)$/i;

/**
 * Validates that a URL is a strict `https://` URL on `sebi.gov.in` (or a subdomain like `www.sebi.gov.in`)
 * and does not point to a binary PDF download.
 */
export function isValidSebiHttpsUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== "sebi.gov.in" && !host.endsWith(".sebi.gov.in")) {
      return false;
    }
    if (NON_HTML_EXTENSION_REGEX.test(parsed.pathname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Sanitizes an offer document URL: returns the trimmed URL if it is a valid `https` `sebi.gov.in` URL,
 * otherwise returns empty string `""`.
 */
export function sanitizeSebiDocumentUrl(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  return isValidSebiHttpsUrl(trimmed) ? trimmed : "";
}

/**
 * Classifies a SEBI detail page title according to the official list type:
 * - `draft` (`smid=10`): contains "DRHP" or "Draft Red Herring" -> `drhpUrl`; else if "RHP" or "Red Herring" -> `rhpUrl` (SME RHPs appear in `smid=10`), excluding Addendum/Corrigendum/Notice/Price Band
 * - `rhp` (`smid=11`): contains "RHP" or "Red Herring" (not Draft/DRHP), excluding Addendum/Corrigendum/Notice/Price Band
 * - `final` (`smid=12`): contains "Prospectus" (not Draft/RHP/Red Herring), excluding Addendum/Corrigendum/Notice/Price Band
 */
export function classifySebiDocumentTitle(
  listType: SebiListType,
  rawTitle: string
): OfferDocumentField | null {
  const title = rawTitle
    .replace(/\u00a0/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!title) return null;
  if (REJECTED_TITLE_MODIFIER_REGEX.test(title)) {
    return null;
  }

  const hasDrhp = /\bdrhp\b/i.test(title) || /\bdraft\s+red\s+herring\b/i.test(title);
  const hasRhp = /\brhp\b/i.test(title) || /\bred\s+herring\b/i.test(title);
  const hasProspectus = /\bprospectus\b/i.test(title);

  if (listType === "draft") {
    if (hasDrhp) return "drhpUrl";
    return hasRhp ? "rhpUrl" : null;
  }

  if (listType === "rhp") {
    if (hasDrhp) return null;
    return hasRhp ? "rhpUrl" : null;
  }

  if (listType === "final") {
    if (hasDrhp || hasRhp) return null;
    return hasProspectus ? "prospectusUrl" : null;
  }

  return null;
}

/**
 * Extracts the issuer company name from a SEBI filing title:
 * 1. Takes the text before the first " - " or " – " (en dash) to handle repeated SEBI titles such as
 *    "TMC TRANSFORMERS (INDIA) LIMITED - RHP TMC TRANSFORMERS (INDIA) LIMITED - Abridged Prospectus".
 * 2. Removes any trailing document suffixes ("- DRHP", "- RHP", "– RHP", "- Prospectus",
 *    "- Abridged Prospectus", "- Draft Abridged Prospectus", etc.).
 * 3. Removes a trailing "_" + digits suffix if present.
 */
export function extractCompanyNameFromSebiTitle(rawTitle: string): string {
  let s = rawTitle
    .replace(/\u00a0/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading "SEBI |" if present
  s = s.replace(/^sebi\s*[|:-]\s*/i, "").trim();

  // Strip leading document-type prefix such as "DRHP - Company Ltd" or "Prospectus of Company Ltd"
  s = s
    .replace(
      /^(?:draft\s+red\s+herring\s+prospectus|red\s+herring\s+prospectus|draft\s+abridged\s+prospectus|abridged\s+prospectus|draft\s+red\s+herring|red\s+herring|final\s+prospectus|prospectus|drhp|rhp)\s*(?:[-–—:|]|\bof\b|\bfor\b)\s+/i,
      ""
    )
    .trim();

  // 1. Take text before the first " - " or " – " (or em dash " — "), or before a dash directly
  // preceding a document suffix (e.g. "Maharashtra State Electricity Distribution Company Limited- DRHP ...")
  const spacedDashMatch = s.match(/^(.*?)\s+[-–—]\s+/);
  const docDashMatch = s.match(
    /^(.*?)\s*[-–—]\s*(?:(?:draft\s+red\s+herring|red\s+herring|draft\s+abridged|abridged|final|shelf|tranche|updated|pre-?filed|confidential)\s+)*(?:drhp|rhp|prospectus)\b/i
  );
  const candidates: string[] = [];
  if (spacedDashMatch) {
    const before = spacedDashMatch[1].trim();
    if (before && !DOC_TYPE_ONLY_REGEX.test(before)) {
      candidates.push(before);
    }
  }
  if (docDashMatch) {
    const before = docDashMatch[1].trim();
    if (before && !DOC_TYPE_ONLY_REGEX.test(before)) {
      candidates.push(before);
    }
  }
  if (candidates.length > 0) {
    candidates.sort((a, b) => a.length - b.length);
    s = candidates[0];
  }

  // Strip trailing "_" + digits (e.g., "_12345") before and after suffix stripping
  s = s.replace(/_+\d+\s*$/, "").trim();

  // 2. Remove any trailing document suffixes (handles "– RHP", "- Prospectus", "- Abridged Prospectus",
  // "- Draft Abridged Prospectus", etc., with or without leading space before the dash)
  for (let pass = 0; pass < 3; pass++) {
    const prev = s;

    s = s
      .replace(
        /\s*[-–—:|]\s*(?:(?:draft\s+red\s+herring|red\s+herring|draft\s+abridged|abridged|final|shelf|tranche|updated|pre-?filed|confidential)\s+)*(?:drhp|rhp|prospectus)(?:\s*\([^)]*\))?(?:\s*[-–—:|].*)?$/i,
        ""
      )
      .trim();

    s = s
      .replace(
        /\s*\(\s*(?:draft\s+red\s+herring\s+prospectus|red\s+herring\s+prospectus|draft\s+abridged\s+prospectus|abridged\s+prospectus|final\s+prospectus|prospectus|drhp|rhp)\s*\)\s*$/i,
        ""
      )
      .trim();

    s = s
      .replace(
        /\s+(?:draft\s+red\s+herring\s+prospectus|red\s+herring\s+prospectus|draft\s+abridged\s+prospectus|abridged\s+prospectus|draft\s+red\s+herring|red\s+herring|final\s+prospectus|prospectus|drhp|rhp)\s*$/i,
        ""
      )
      .trim();

    s = s.replace(/_+\d+\s*$/, "").trim();
    if (s === prev) break;
  }

  // Strip stray trailing punctuation
  s = s.replace(/[\-–—:|•,_]+$/g, "").trim();
  return s;
}

/**
 * Produces the exact canonical comparison key used for strict SEBI offer-document matching.
 * Uses the exact same canonicalization pipeline as catalog merge (`canonicalComparisonTokens`),
 * joined compactly so "F&B" === "fandb" and "(India)" / trailing "Limited" / "India" normalize identically,
 * while partial names like "Shree Balajee" NEVER match "Shree Balajee Tapes and Packaging".
 */
export function canonicalOfferDocKey(raw: string): string {
  return canonicalComparisonTokens(raw).join("");
}

/**
 * Parses a SEBI public-issue listing HTML page (`smid=10`, `smid=11`, or `smid=12`)
 * and extracts candidate SEBI detail page links.
 * - Never includes `.pdf` or binary links.
 * - Never includes `smid=13` (Other Documents) or navigation/pagination links.
 * - Only returns valid `https://...sebi.gov.in` links.
 */
export function parseSebiListingPageLinks(
  html: string,
  baseUrl: string = SEBI_BASE_ORIGIN
): Array<{ url: string; anchorTitle: string }> {
  const $ = cheerio.load(html);
  const seen = new Set<string>();
  const links: Array<{ url: string; anchorTitle: string }> = [];

  const tableAnchors = $("table tbody tr td a[href], table tr td a[href]").toArray();
  const candidates =
    tableAnchors.length > 0 ? tableAnchors : $("a[href]").toArray();

  for (const el of candidates) {
    const href = ($(el).attr("href") ?? "").trim();
    if (!href) continue;
    if (/^(?:javascript:|mailto:|tel:|#)/i.test(href)) continue;

    let resolved: URL;
    try {
      resolved = new URL(href, baseUrl);
    } catch {
      continue;
    }

    // Reject explicit non-https absolute URLs (never accept http://)
    if (/^http:\/\//i.test(href)) {
      continue;
    }

    const fullUrl = resolved.toString();
    if (!isValidSebiHttpsUrl(fullUrl)) continue;

    const lowerPath = resolved.pathname.toLowerCase();
    const lowerSearch = resolved.search.toLowerCase();

    // Never follow Other Documents (smid=13) or listing/navigation action URLs
    if (lowerSearch.includes("smid=13") || lowerPath.includes("other-documents")) {
      continue;
    }
    if (lowerPath.includes("homeaction.do") && lowerSearch.includes("dolisting=yes")) {
      continue;
    }

    // Keep SEBI filing detail pages (typically /filings/public-issues/.../*.html)
    // or any explicit table link to a SEBI detail page
    const isFilingDetailPath =
      lowerPath.includes("/filings/") ||
      lowerPath.includes("/public-issues/") ||
      lowerPath.endsWith(".html") ||
      lowerPath.endsWith(".htm");
    if (!isFilingDetailPath) continue;

    if (seen.has(fullUrl)) continue;
    seen.add(fullUrl);

    const anchorTitle = (
      $(el).attr("title") ||
      $(el).text() ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();

    links.push({ url: fullUrl, anchorTitle });
  }

  return links;
}

function cleanSebiPageHeading(raw: string): string {
  return raw
    .replace(/\u00a0/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/^\s*sebi\s*[|:-]\s*/i, "")
    .replace(/\s*[|:-]\s*sebi\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isGenericHeading(text: string): boolean {
  const normalized = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  return !normalized || GENERIC_SEBI_HEADINGS.has(normalized);
}

/**
 * Extracts the document title from a SEBI filing detail HTML page.
 */
export function extractSebiDetailTitle(html: string, fallbackTitle: string = ""): string {
  const $ = cheerio.load(html);

  const headingSelectors = [
    ".main_section h1",
    ".main_section h2",
    ".detail_page h1",
    ".detail_page h2",
    ".page_title h1",
    ".page_title h2",
    "h1.title",
    "h2.title",
    "article h1",
    "h1",
    "h2"
  ];

  for (const selector of headingSelectors) {
    const elements = $(selector).toArray();
    for (const el of elements) {
      const candidate = cleanSebiPageHeading($(el).text());
      if (candidate.length >= 4 && !isGenericHeading(candidate)) {
        return candidate;
      }
    }
  }

  const metaTitle = cleanSebiPageHeading(
    $('meta[property="og:title"]').attr("content") ??
      $('meta[name="title"]').attr("content") ??
      ""
  );
  if (metaTitle.length >= 4 && !isGenericHeading(metaTitle)) {
    return metaTitle;
  }

  const docTitle = cleanSebiPageHeading($("title").first().text());
  if (docTitle.length >= 4 && !isGenericHeading(docTitle)) {
    return docTitle;
  }

  return cleanSebiPageHeading(fallbackTitle);
}

export interface FetchSebiOfferDocumentsOptions {
  maxDetailPagesPerList?: number;
  listTypes?: readonly SebiListType[];
}

/**
 * Fetches the 3 official SEBI public-issue lists (Draft smid=10, Red Herring smid=11, Final smid=12),
 * follows each detail page link to read its title, and classifies valid offer document links.
 * - Uses browser User-Agent, 15s timeout, 1 retry, and polite host delay via `PoliteHttpClient`.
 * - Never fetches `smid=13` (Other Documents).
 * - Never downloads or hosts any PDF.
 */
export async function fetchSebiOfferDocuments(
  httpClient: SebiTextFetcher,
  log: (line: string) => void = console.log,
  options: FetchSebiOfferDocumentsOptions = {}
): Promise<SebiOfferDocumentFetchResult> {
  const maxDetailPagesPerList =
    options.maxDetailPagesPerList ?? SEBI_DEFAULT_MAX_DETAIL_PAGES_PER_LIST;
  const allowedListTypes =
    options.listTypes !== undefined ? new Set<SebiListType>(options.listTypes) : null;

  const documents: SebiOfferDocumentRecord[] = [];
  const foundCounts: OfferDocumentsFoundCounts = {
    drhp: 0,
    rhp: 0,
    prospectus: 0
  };
  const listsOk: SebiListType[] = [];
  const listsFailed: Array<{ listType: SebiListType; error: string }> = [];

  const fetchOpts: HttpFetchOptions = {
    timeoutMs: SEBI_TIMEOUT_MS,
    maxRetries: SEBI_MAX_RETRIES,
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      Referer: `${SEBI_BASE_ORIGIN}/`
    }
  };

  for (const config of SEBI_LIST_CONFIGS) {
    if (allowedListTypes && !allowedListTypes.has(config.listType)) {
      continue;
    }
    const listRes = await httpClient.fetchText(config.url, fetchOpts);
    if (!listRes.ok || !listRes.body) {
      const error = listRes.error || `HTTP ${listRes.status || 0}`;
      listsFailed.push({ listType: config.listType, error });
      log(
        JSON.stringify({
          event: "sebi_list_fetch_failed",
          listType: config.listType,
          status: listRes.status,
          error
        })
      );
      continue;
    }

    listsOk.push(config.listType);
    const links = parseSebiListingPageLinks(listRes.body, config.url).slice(
      0,
      maxDetailPagesPerList
    );

    for (const link of links) {
      if (!isValidSebiHttpsUrl(link.url)) continue;

      const detailRes = await httpClient.fetchText(link.url, {
        ...fetchOpts,
        headers: {
          ...fetchOpts.headers,
          Referer: config.url
        }
      });

      if (!detailRes.ok || !detailRes.body) {
        continue;
      }

      // Never process binary PDF responses even if a URL lacked a .pdf extension
      if (/application\/pdf/i.test(detailRes.contentType)) {
        continue;
      }

      const title = extractSebiDetailTitle(detailRes.body, link.anchorTitle);
      if (!title) continue;

      const documentType = classifySebiDocumentTitle(config.listType, title);
      if (!documentType) continue;

      const companyName = extractCompanyNameFromSebiTitle(title);
      const canonicalKey = canonicalOfferDocKey(companyName);
      if (!canonicalKey) continue;

      documents.push({
        listType: config.listType,
        documentType,
        title,
        companyName,
        canonicalKey,
        url: link.url
      });

      if (documentType === "drhpUrl") foundCounts.drhp += 1;
      else if (documentType === "rhpUrl") foundCounts.rhp += 1;
      else if (documentType === "prospectusUrl") foundCounts.prospectus += 1;
    }
  }

  return {
    documents,
    foundCounts,
    listsOk,
    listsFailed
  };
}

export interface AmbiguousOfferDocumentNotice {
  title: string;
  url: string;
  documentType: OfferDocumentField;
  matchedIds: string[];
}

export interface ApplyOfferDocumentsResult {
  items: IpoBundleItem[];
  foundCounts: OfferDocumentsFoundCounts;
  matchedIds: string[];
  notMatchedTitles: string[];
  ambiguous: AmbiguousOfferDocumentNotice[];
  listedSkipped: number;
  listedSkippedIds: string[];
}

const DOC_FIELD_TO_SEBI_LIST_TYPE: Record<OfferDocumentField, SebiListType> = {
  drhpUrl: "draft",
  rhpUrl: "rhp",
  prospectusUrl: "final"
};

/**
 * Returns the SEBI offer document fields still missing for an item:
 * - Listed items (`isListed(item, nowMs) === true`) are always skipped (`[]`).
 * - SME items do not use the SEBI document scan (`[]`).
 * - Any type whose URL (`drhpUrl`, `rhpUrl`, or `prospectusUrl`) is already non-empty is skipped.
 * - Once `rhpUrl` or `prospectusUrl` is already stored, no further document scan is required (`[]`).
 */
export function getMissingOfferDocumentTypes(
  item: Pick<
    IpoBundleItem,
    "boardType" | "status" | "openDate" | "closeDate" | "listingDate" | "drhpUrl" | "rhpUrl" | "prospectusUrl"
  >,
  nowMs: number = Date.now()
): OfferDocumentField[] {
  if (isListed(item, nowMs)) return [];
  if (item.boardType !== "MAINBOARD") return [];

  const hasDrhp = Boolean(sanitizeAllowedOfferDocumentUrl(item.drhpUrl));
  const hasRhp = Boolean(sanitizeAllowedOfferDocumentUrl(item.rhpUrl));
  const hasProspectus = Boolean(sanitizeAllowedOfferDocumentUrl(item.prospectusUrl));

  // Already has RHP or final Prospectus stored -> skip document scan
  if (hasRhp || hasProspectus) return [];

  const missing: OfferDocumentField[] = [];
  if (!hasDrhp) missing.push("drhpUrl");
  missing.push("rhpUrl", "prospectusUrl");
  return missing;
}

/**
 * Returns true when an item needs a SEBI document scan (non-listed MAINBOARD with missing offer docs).
 */
export function needsOfferDocumentScan(
  item: Pick<
    IpoBundleItem,
    "boardType" | "status" | "openDate" | "closeDate" | "listingDate" | "drhpUrl" | "rhpUrl" | "prospectusUrl"
  >,
  nowMs: number = Date.now()
): boolean {
  return getMissingOfferDocumentTypes(item, nowMs).length > 0;
}

/**
 * Computes the unique SEBI list types ("draft" | "rhp" | "final") needed across all items.
 */
export function getNeededSebiListTypes(
  items: readonly IpoBundleItem[],
  nowMs: number = Date.now()
): SebiListType[] {
  const needed = new Set<SebiListType>();
  for (const item of items) {
    for (const field of getMissingOfferDocumentTypes(item, nowMs)) {
      needed.add(DOC_FIELD_TO_SEBI_LIST_TYPE[field]);
    }
  }
  return SEBI_LIST_CONFIGS.map((c) => c.listType).filter((t) => needed.has(t));
}

/**
 * Applies classified SEBI offer document links to bundle items:
 * - Skips every item where `isListed(item, nowMs)` is true (same definition as the lite-record rule).
 * - Only MAINBOARD IPOs use SEBI links; SME IPOs always keep empty strings & `documentsSource: ""`.
 * - Skips any document type (`drhpUrl`, `rhpUrl`, `prospectusUrl`) that is already non-empty on the item.
 * - Matches strictly by exact canonical company name (`canonicalOfferDocKey`). Never matches by partial name or first word.
 * - If two items match a document, skips it and logs `documentAmbiguous`.
 * - If no item matches, logs `documentNotMatched` with the title.
 * - Preserves any existing valid `https` `sebi.gov.in` URLs when the current run finds nothing.
 * - Stores only valid `https` `sebi.gov.in` URLs; writes `""` when missing.
 */
export function applyOfferDocumentsToBundle(
  items: IpoBundleItem[],
  docs: SebiOfferDocumentRecord[],
  nowMs: number,
  log?: (line: string) => void
): ApplyOfferDocumentsResult {
  const foundCounts: OfferDocumentsFoundCounts = {
    drhp: 0,
    rhp: 0,
    prospectus: 0
  };
  for (const doc of docs) {
    if (!sanitizeSebiDocumentUrl(doc.url)) continue;
    if (doc.documentType === "drhpUrl") foundCounts.drhp += 1;
    else if (doc.documentType === "rhpUrl") foundCounts.rhp += 1;
    else if (doc.documentType === "prospectusUrl") foundCounts.prospectus += 1;
  }

  const listedSkippedIds: string[] = [];

  // Clone items and normalize/preserve existing allowlisted offer document URLs (SEBI/NSE/BSE)
  // Listed IPOs are skipped completely and left untouched.
  const nextItems: IpoBundleItem[] = items.map((item) => {
    if (isListed(item, nowMs)) {
      listedSkippedIds.push(item.id);
      return item;
    }
    const existingDrhp = sanitizeAllowedOfferDocumentUrl(item.drhpUrl);
    const existingRhp = sanitizeAllowedOfferDocumentUrl(item.rhpUrl);
    const existingProspectus = sanitizeAllowedOfferDocumentUrl(item.prospectusUrl);
    const hasExistingValid = Boolean(existingDrhp || existingRhp || existingProspectus);
    const existingSource = hasExistingValid
      ? deriveOfferDocumentSourceFromUrls({
          drhpUrl: existingDrhp,
          rhpUrl: existingRhp,
          prospectusUrl: existingProspectus
        })
      : "";

    return {
      ...item,
      drhpUrl: existingDrhp,
      rhpUrl: existingRhp,
      prospectusUrl: existingProspectus,
      documentsSource: existingSource,
      documentsUpdatedAtMs: hasExistingValid
        ? typeof item.documentsUpdatedAtMs === "number" &&
          Number.isFinite(item.documentsUpdatedAtMs)
          ? item.documentsUpdatedAtMs
          : null
        : null
    };
  });

  // Build exact canonical key lookup index strictly over non-listed MAINBOARD items
  const mainboardByKey = new Map<string, number[]>();
  for (let i = 0; i < nextItems.length; i++) {
    const item = nextItems[i];
    if (item.boardType !== "MAINBOARD") continue;
    if (isListed(item, nowMs)) continue;
    const key = canonicalOfferDocKey(item.companyName || item.normalizedKey);
    if (!key) continue;
    const list = mainboardByKey.get(key) ?? [];
    list.push(i);
    mainboardByKey.set(key, list);
  }

  const matchedIdSet = new Set<string>();
  const notMatchedTitles: string[] = [];
  const ambiguous: AmbiguousOfferDocumentNotice[] = [];
  // Track fields already written during this run (SEBI lists newest first, so first valid match wins per field)
  const appliedThisRun = new Set<string>();

  for (const doc of docs) {
    const cleanUrl = sanitizeSebiDocumentUrl(doc.url);
    if (!cleanUrl) continue;

    // Re-verify classification & canonical key defensively in case caller constructed records directly
    const canonicalKey =
      doc.canonicalKey || canonicalOfferDocKey(doc.companyName || extractCompanyNameFromSebiTitle(doc.title));
    if (!canonicalKey) continue;

    const matchingIndices = mainboardByKey.get(canonicalKey) ?? [];

    if (matchingIndices.length === 0) {
      notMatchedTitles.push(doc.title);
      log?.(
        JSON.stringify({
          event: "documentNotMatched",
          title: doc.title,
          documentType: doc.documentType,
          url: cleanUrl
        })
      );
      continue;
    }

    if (matchingIndices.length > 1) {
      const matchedIds = matchingIndices.map((idx) => nextItems[idx].id);
      ambiguous.push({
        title: doc.title,
        url: cleanUrl,
        documentType: doc.documentType,
        matchedIds
      });
      log?.(
        JSON.stringify({
          event: "documentAmbiguous",
          title: doc.title,
          documentType: doc.documentType,
          url: cleanUrl,
          matchedIds
        })
      );
      continue;
    }

    const idx = matchingIndices[0];
    const target = nextItems[idx];
    const fieldKey = `${target.id}::${doc.documentType}`;
    if (appliedThisRun.has(fieldKey)) {
      continue;
    }
    appliedThisRun.add(fieldKey);

    // Skip any document type that is already non-empty on the item
    const prevUrl = (target[doc.documentType] ?? "").trim();
    if (prevUrl.length > 0) {
      continue;
    }

    target[doc.documentType] = cleanUrl;
    target.documentsSource = "SEBI";
    if (prevUrl !== cleanUrl || target.documentsUpdatedAtMs == null) {
      target.documentsUpdatedAtMs = nowMs;
    }
    matchedIdSet.add(target.id);
  }

  return {
    items: nextItems,
    foundCounts,
    matchedIds: Array.from(matchedIdSet),
    notMatchedTitles,
    ambiguous,
    listedSkipped: listedSkippedIds.length,
    listedSkippedIds
  };
}
