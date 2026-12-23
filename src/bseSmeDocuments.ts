import * as cheerio from "cheerio";
import { isListed } from "./dates.js";
import type { HttpFetchOptions, HttpResponseResult } from "./http.js";
import { canonicalOfferDocKey } from "./sebiDocuments.js";
import type {
  BseSmeDocumentFetchResult,
  BseSmeDocumentRecord,
  IpoBundleItem,
  OfferDocumentField,
  OfferDocumentFormat
} from "./types.js";

export const BSE_SME_BASE_ORIGIN = "https://www.bsesme.com";
export const BSE_SME_IPO_LIST_URL =
  "https://www.bsesme.com/markets/PublicIssues/IPOIssues_new.aspx";

export const BSE_ALLOWED_DOCUMENT_HOSTS: ReadonlySet<string> = new Set<string>([
  "bsesme.com",
  "www.bsesme.com",
  "bseindia.com",
  "www.bseindia.com"
]);

export const BSE_ZIP_REQUIRED_PATH_PREFIX = "/downloads/ipo/";
export const BSE_TIMEOUT_MS = 15_000;

export interface BseTextFetcher {
  fetchText(url: string, options?: HttpFetchOptions): Promise<HttpResponseResult>;
}

const REJECTED_MODIFIER_REGEX =
  /\b(?:addendum|corrigendum|notice|price[\s_-]*band)\b/i;

const BOT_CHALLENGE_REGEX =
  /(?:cf-browser-verification|just\s+a\s+moment|attention\s+required!?\s*\|\s*cloudflare|checking\s+your\s+browser|access\s+denied|errors\.edgesuite\.net|incapsula|_incapsula_resource|request\s+unsuccessful|captcha|bot\s+protection|reference\s*#\s*[\da-f.]+)/i;

export type BseDocumentUrlValidationResult =
  | { ok: true; url: string; docFormat: OfferDocumentFormat }
  | { ok: false; reason: string };

/**
 * Validates a BSE SME offer document anchor href:
 * - Resolves relative URLs against `baseUrl`.
 * - Requires `https:` with no userinfo and no explicit/custom port.
 * - Host must be strictly in `bsesme.com`, `www.bsesme.com`, `bseindia.com`, `www.bseindia.com`.
 * - Path extension must be `.pdf` or `.zip`.
 * - For `.zip`, path must strictly start with `/downloads/ipo/` (no `..` / `%2e%2e` traversal).
 */
export function validateBseDocumentUrl(
  rawHref: string | null | undefined,
  baseUrl: string = BSE_SME_BASE_ORIGIN
): BseDocumentUrlValidationResult {
  if (typeof rawHref !== "string") {
    return { ok: false, reason: "not_a_string" };
  }
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#") || /^javascript:/i.test(trimmed)) {
    return { ok: false, reason: "empty_or_non_http" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "non_https" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "userinfo_not_allowed" };
  }
  if (parsed.port !== "" || /^https:\/\/[^/?#]*:\d+(?:[/?#]|$)/i.test(parsed.href)) {
    return { ok: false, reason: "custom_port_not_allowed" };
  }

  const host = parsed.hostname.toLowerCase();
  if (!BSE_ALLOWED_DOCUMENT_HOSTS.has(host)) {
    return { ok: false, reason: "disallowed_host" };
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.endsWith(".pdf")) {
    return { ok: true, url: parsed.toString(), docFormat: "pdf" };
  }
  if (lowerPath.endsWith(".zip")) {
    if (
      !lowerPath.startsWith(BSE_ZIP_REQUIRED_PATH_PREFIX) ||
      lowerPath.includes("..") ||
      /%2e%2e/i.test(trimmed)
    ) {
      return { ok: false, reason: "disallowed_zip_path" };
    }
    return { ok: true, url: parsed.toString(), docFormat: "zip" };
  }

  return { ok: false, reason: "unsupported_extension" };
}

/**
 * Classifies a BSE SME document link as `drhpUrl`, `rhpUrl`, or `prospectusUrl`.
 * Handles combined BSE filenames such as `RHPANDGID_171220262003.zip` (no word boundary after RHP).
 */
export function classifyBseDocument(
  labelText: string,
  urlOrFilename: string
): OfferDocumentField | null {
  const filename = (() => {
    try {
      const p = new URL(urlOrFilename).pathname;
      return decodeURIComponent(p.split("/").pop() ?? p);
    } catch {
      return urlOrFilename.split("/").pop() ?? urlOrFilename;
    }
  })();

  const combined = `${labelText} ${filename}`
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!combined) return null;
  if (REJECTED_MODIFIER_REGEX.test(combined)) {
    return null;
  }

  const checkText = (input: string): OfferDocumentField | null => {
    const lower = input.toLowerCase();
    if (/draft[\s_-]*red[\s_-]*herring/.test(lower) || /(?<![a-z])drhp/.test(lower)) {
      return "drhpUrl";
    }
    if (/red[\s_-]*herring/.test(lower) || /(?<![a-z])rhp/.test(lower)) {
      return "rhpUrl";
    }
    if (/prospectus/.test(lower)) {
      return "prospectusUrl";
    }
    return null;
  };

  return checkText(filename) ?? checkText(labelText) ?? checkText(combined);
}

/** Detects common bot-protection / WAF challenge HTML bodies. */
export function isBseBotChallengeHtml(html: string): boolean {
  if (!html || !html.trim()) return false;
  return BOT_CHALLENGE_REGEX.test(html);
}

function cleanCellText(raw: string): string {
  return raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function looksLikeDateOrNumericOnly(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^[\d\s,./:%₹-]+$/.test(t)) return true;
  if (/^\d{1,2}[-\s/][a-z]{3,9}[-\s/]\d{2,4}$/i.test(t)) return true;
  if (/^(?:open|close|closed|upcoming|live|listed|active|download|pdf|zip|view|rhp|drhp|prospectus)$/i.test(t)) {
    return true;
  }
  return false;
}

/**
 * Parses BSE SME public-issue listing table HTML and extracts validated `.pdf` / `.zip` links.
 * Never downloads or unzips any linked file.
 */
export function parseBseSmeDocumentTableHtml(
  html: string,
  baseUrl: string = BSE_SME_BASE_ORIGIN
): BseSmeDocumentRecord[] {
  if (!html || !html.trim()) return [];
  const $ = cheerio.load(html);
  const documents: BseSmeDocumentRecord[] = [];
  const seen = new Set<string>();

  const rows = $("table tbody tr, table tr").toArray();
  for (const row of rows) {
    const $row = $(row);
    const cells = $row.find("td").toArray();
    if (cells.length === 0) continue;

    // Identify column headers if present on the parent table
    const $table = $row.closest("table");
    const headerTexts = $table
      .find("tr")
      .first()
      .find("th")
      .toArray()
      .map((th) => cleanCellText($(th).text()));

    // Find company name cell (prefer header containing company/issuer/security/name)
    let companyName = "";
    const companyColIdx = headerTexts.findIndex((h) =>
      /\b(?:company|issuer|security|ipo|name)\b/i.test(h)
    );
    if (companyColIdx >= 0 && cells[companyColIdx]) {
      const candidate = cleanCellText($(cells[companyColIdx]).text());
      if (candidate && !looksLikeDateOrNumericOnly(candidate)) {
        companyName = candidate;
      }
    }
    if (!companyName) {
      for (const cell of cells) {
        const $cellClone = $(cell).clone();
        $cellClone.find("img").remove();
        const candidate = cleanCellText($cellClone.text());
        if (candidate && !looksLikeDateOrNumericOnly(candidate)) {
          companyName = candidate;
          break;
        }
      }
    }
    if (!companyName) continue;

    const canonicalKey = canonicalOfferDocKey(companyName);
    if (!canonicalKey) continue;

    // Scan every anchor inside the row for valid .pdf or .zip document hrefs
    const anchors = $row.find("a[href]").toArray();
    for (const anchor of anchors) {
      const $a = $(anchor);
      const href = $a.attr("href");
      const validated = validateBseDocumentUrl(href, baseUrl);
      if (!validated.ok) continue;

      const cellIdx = cells.findIndex((c) => c === $a.closest("td").get(0));
      const colHeader = cellIdx >= 0 && headerTexts[cellIdx] ? headerTexts[cellIdx] : "";
      const imgAlt = cleanCellText(
        $a
          .find("img")
          .toArray()
          .map((img) => `${$(img).attr("alt") ?? ""} ${$(img).attr("title") ?? ""}`)
          .join(" ")
      );
      const anchorText = cleanCellText(`${$a.text()} ${$a.attr("title") ?? ""} ${imgAlt}`);
      const label = cleanCellText(`${colHeader} ${anchorText}`);

      const documentType = classifyBseDocument(label, validated.url);
      if (!documentType) continue;

      const dedupeKey = `${canonicalKey}::${documentType}::${validated.url}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      documents.push({
        documentType,
        docFormat: validated.docFormat,
        title: anchorText || `${companyName} - ${documentType}`,
        companyName,
        canonicalKey,
        url: validated.url
      });
    }
  }

  return documents;
}

function extractFetchErrorSummary(err: unknown): string {
  if (err && typeof err === "object") {
    const record = err as { code?: unknown; cause?: unknown; message?: unknown };
    const cause =
      record.cause && typeof record.cause === "object"
        ? (record.cause as { code?: unknown; message?: unknown })
        : null;
    const code =
      typeof record.code === "string" && record.code.trim()
        ? record.code.trim()
        : typeof cause?.code === "string" && cause.code.trim()
          ? cause.code.trim()
          : "";
    const message =
      err instanceof Error
        ? err.message.trim()
        : typeof record.message === "string"
          ? record.message.trim()
          : String(err).trim();
    const causeMessage =
      typeof cause?.message === "string" && cause.message.trim()
        ? cause.message.trim()
        : "";
    const combined = code
      ? message && message !== code
        ? `${code}: ${message}`
        : code
      : causeMessage && causeMessage !== message
        ? `${message} (${causeMessage})`
        : message;
    return combined.slice(0, 120);
  }
  return String(err).slice(0, 120);
}

/**
 * Fetches BSE SME document links strictly via plain polite HTTP GET (no bypass, proxy, or spoofing).
 * Treats 403 / 429 / challenge pages / empty tables / network errors as bot-blocked,
 * logs `{ event: "bse_sme_documents", ok: false, status, first200chars }` (plus `error` on status 0),
 * and returns cleanly without throwing so the sync run continues safely.
 */
export async function fetchBseSmeDocuments(
  client: BseTextFetcher,
  log: (line: string) => void = console.log,
  options: { url?: string; baseUrl?: string; timeoutMs?: number } = {}
): Promise<BseSmeDocumentFetchResult> {
  const url = options.url ?? BSE_SME_IPO_LIST_URL;
  const baseUrl = options.baseUrl ?? BSE_SME_BASE_ORIGIN;
  const timeoutMs = options.timeoutMs ?? BSE_TIMEOUT_MS;

  let res: HttpResponseResult;
  try {
    res = await client.fetchText(url, {
      timeoutMs,
      maxRetries: 0,
      skipRetryOnAuthError: true
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error = extractFetchErrorSummary(err);
    const first200chars = message.slice(0, 200);
    log(
      JSON.stringify({
        event: "bse_sme_documents",
        ok: false,
        status: 0,
        first200chars,
        error
      })
    );
    return {
      ok: false,
      status: 0,
      documents: [],
      first200chars,
      reason: "fetch_error"
    };
  }

  const first200chars = (res.body ?? "").slice(0, 200);

  if (res.status === 403 || res.status === 429 || !res.ok || !res.body.trim()) {
    const error = res.status === 0 && res.error ? res.error.slice(0, 120) : undefined;
    log(
      JSON.stringify({
        event: "bse_sme_documents",
        ok: false,
        status: res.status,
        first200chars,
        ...(error ? { error } : {})
      })
    );
    return {
      ok: false,
      status: res.status,
      documents: [],
      first200chars,
      reason: res.status === 403 || res.status === 429 ? "bot_blocked" : "http_error"
    };
  }

  const documents = parseBseSmeDocumentTableHtml(res.body, baseUrl);
  if (documents.length === 0) {
    const reason = isBseBotChallengeHtml(res.body) ? "challenge_page" : "empty_table";
    log(
      JSON.stringify({
        event: "bse_sme_documents",
        ok: false,
        status: res.status,
        first200chars
      })
    );
    return {
      ok: false,
      status: res.status,
      documents: [],
      first200chars,
      reason
    };
  }

  const pdfCount = documents.filter((d) => d.docFormat === "pdf").length;
  const zipCount = documents.filter((d) => d.docFormat === "zip").length;
  log(
    JSON.stringify({
      event: "bse_sme_documents",
      ok: true,
      status: res.status,
      found: documents.length,
      pdfCount,
      zipCount
    })
  );

  return {
    ok: true,
    status: res.status,
    documents
  };
}

export interface ApplyBseSmeDocumentsResult {
  items: IpoBundleItem[];
  matchedIds: string[];
  notMatchedTitles: string[];
  ambiguousIds: string[];
}

/**
 * Applies validated BSE SME document links (`.pdf` or `.zip`) strictly to active (non-listed)
 * SME IPO items, matching by exact canonical company name.
 * - Stores links only (never downloads or unzips).
 * - Sets additive `docFormat: "pdf" | "zip"` alongside the document URL.
 * - Never overwrites an existing non-empty URL for the same document type.
 */
export function applyBseSmeDocumentsToBundle(
  items: IpoBundleItem[],
  docs: readonly BseSmeDocumentRecord[],
  nowMs: number = Date.now(),
  log?: (line: string) => void
): ApplyBseSmeDocumentsResult {
  if (!docs || docs.length === 0) {
    return { items, matchedIds: [], notMatchedTitles: [], ambiguousIds: [] };
  }

  const nextItems = items.map((item) => ({ ...item }));
  const smeByKey = new Map<string, number[]>();
  for (let i = 0; i < nextItems.length; i++) {
    const item = nextItems[i];
    if (item.boardType !== "SME") continue;
    if (isListed(item, nowMs)) continue;
    const key = canonicalOfferDocKey(item.companyName || item.normalizedKey);
    if (!key) continue;
    const indices = smeByKey.get(key) ?? [];
    indices.push(i);
    smeByKey.set(key, indices);
  }

  const matchedIdSet = new Set<string>();
  const notMatchedTitles: string[] = [];
  const ambiguousIds: string[] = [];

  for (const doc of docs) {
    const validated = validateBseDocumentUrl(doc.url);
    if (!validated.ok) continue;

    const key = doc.canonicalKey || canonicalOfferDocKey(doc.companyName);
    if (!key) continue;

    const indices = smeByKey.get(key) ?? [];
    if (indices.length === 0) {
      notMatchedTitles.push(doc.title);
      continue;
    }
    if (indices.length > 1) {
      const matchedIds = indices.map((idx) => nextItems[idx].id);
      ambiguousIds.push(...matchedIds);
      log?.(
        JSON.stringify({
          event: "bseDocumentAmbiguous",
          title: doc.title,
          url: validated.url,
          matchedIds
        })
      );
      continue;
    }

    const target = nextItems[indices[0]];
    const prevUrl = (target[doc.documentType] ?? "").trim();
    if (prevUrl.length > 0) {
      continue;
    }

    target[doc.documentType] = validated.url;
    target.docFormat = validated.docFormat;
    target.documentsSource = "BSE";
    target.documentsUpdatedAtMs = nowMs;
    matchedIdSet.add(target.id);
  }

  return {
    items: nextItems,
    matchedIds: Array.from(matchedIdSet),
    notMatchedTitles,
    ambiguousIds
  };
}
