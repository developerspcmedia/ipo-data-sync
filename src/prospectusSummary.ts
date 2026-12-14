import * as cheerio from "cheerio";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { z } from "zod";
import {
  isListed,
  parseFlexibleDateMs
} from "./dates.js";
import { DEFAULT_GEMINI_MODEL } from "./geminiFallback.js";
import type { PoliteHttpClient } from "./http.js";
import type {
  IpoBundleItem,
  ProspectusBusinessOverview,
  ProspectusDocumentSource,
  ProspectusObjectOfIssue
} from "./types.js";

export const PROSPECTUS_RECENTLY_LISTED_WINDOW_DAYS = 14; // 14 days IST
export const PROSPECTUS_SUMMARY_STALE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const MAX_PROSPECTUS_QUEUE_PER_RUN = 8;
export const PROSPECTUS_STEP_TIME_BUDGET_MS = 120_000; // 120 seconds hard budget per run
export const PROSPECTUS_GEMINI_TIMEOUT_MS = 25_000; // 25 seconds per Gemini call
export const PROSPECTUS_PDF_TIMEOUT_MS = 30_000; // 30 seconds per PDF download
export const PROSPECTUS_PDF_RETRY_DELAY_MS = 5_000;
export const PROSPECTUS_PDF_MAX_RETRIES = 1;
export const PROSPECTUS_PDF_MAX_BYTES = 15 * 1024 * 1024; // 15 MB strict cap
export const MAX_PROSPECTUS_GEMINI_INPUT_CHARS = 6_000;
export const MAX_PROSPECTUS_GEMINI_CALLS_PER_RUN = 12;
export const PROSPECTUS_GEMINI_RETRY_MAX_OUTPUT_TOKENS = 4096;
export const MAX_BUSINESS_OVERVIEW_CHARS = 300;
export const MAX_OBJECT_TEXT_CHARS = 120;

const MAX_SEBI_REDIRECTS = 3;
const MAX_SECTION_PAGES = 4;
const MAX_SINGLE_SECTION_CHARS = 3_600;

export const PROSPECTUS_BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_SEBI_HOSTS = new Set(["sebi.gov.in", "www.sebi.gov.in"]);

export interface PdfPageChunk {
  pageNumber: number;
  text: string;
}

export interface FoundProspectusSection {
  heading: string;
  pageRef: number;
  text: string;
}

export interface FoundProspectusSections {
  businessOverview: FoundProspectusSection | null;
  objectsOfIssue: FoundProspectusSection | null;
  combinedText: string;
}

export interface ProspectusPagesFoundEntry {
  id: string;
  businessOverviewPageRef: number | null;
  objectsOfIssuePageRef: number | null;
}

export interface ProspectusRejectedEntry {
  id: string;
  reason: string;
}

export interface ProspectusTextSummaryStats {
  idsProcessed: string[];
  pagesFound: ProspectusPagesFoundEntry[];
  geminiCallsUsed: number;
  rejected: ProspectusRejectedEntry[];
  listedSkipped?: number;
  listedSkippedIds?: string[];
}

export interface ProspectusSummaryCoverage {
  withDocumentUrl: number;
  withBusinessOverview: number;
  withObjectsOfIssue: number;
  stillMissing: number;
  queuePosition: number;
}

export interface ProspectusEnrichmentResult {
  items: IpoBundleItem[];
  summary: ProspectusTextSummaryStats;
  nextQueuePosition: number;
  coverage: ProspectusSummaryCoverage;
}

export type PdfDownloadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: string };

export interface DetailPageFetchResult {
  ok: boolean;
  body: string;
  error?: string;
}

export interface ProspectusGeminiInput {
  companyName: string;
  sectionText: string;
  businessOverviewPageRef: number | null;
  objectsOfIssuePageRef: number | null;
}

export interface ProspectusGeminiCallOptions {
  maxOutputTokens?: number;
  disableThinking?: boolean;
  timeoutMs?: number;
}

export interface ProspectusGeminiDetailedResponse {
  data: unknown | null;
  finishReason: string;
  model: string;
}

export interface EnrichProspectusOptions {
  httpClient?: PoliteHttpClient;
  fetchDetailPage?: (url: string) => Promise<DetailPageFetchResult>;
  downloadPdf?: (pdfUrl: string, itemId?: string) => Promise<PdfDownloadResult>;
  pdfFetchImpl?: typeof fetch;
  pdfTimeoutMs?: number;
  pdfRetryDelayMs?: number;
  pdfSleepFn?: (ms: number) => Promise<void>;
  extractPdfPages?: (pdfBytes: Uint8Array) => Promise<PdfPageChunk[]>;
  summarizeSections?: (
    input: ProspectusGeminiInput,
    callOptions?: ProspectusGeminiCallOptions
  ) => Promise<unknown | null>;
  geminiFetchImpl?: typeof fetch;
  geminiTimeoutMs?: number;
  timeBudgetMs?: number;
  isGeminiAvailable?: () => boolean;
  maxGeminiCalls?: number;
  maxQueuePerRun?: number;
  queuePosition?: number;
  apiKey?: string;
  model?: string;
  pdfCache?: Map<string, PdfPageChunk[]>;
  nowMs?: number;
  log?: (line: string) => void;
}

export const ProspectusGeminiOutputSchema = z.object({
  businessOverview: z.string().nullable(),
  pageRef: z.number().int().positive().nullable(),
  objects: z.array(
    z.object({
      text: z.string(),
      amountCr: z.number().finite().nullable()
    })
  )
});

export type ProspectusGeminiOutput = z.infer<typeof ProspectusGeminiOutputSchema>;

export const FORBIDDEN_SUMMARY_TERMS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "buy", regex: /\bbuy\b/i },
  { label: "subscribe", regex: /\bsubscribe\b/i },
  { label: "avoid", regex: /\bavoid\b/i },
  { label: "undervalued", regex: /\bundervalued\b/i },
  { label: "overvalued", regex: /\bovervalued\b/i },
  { label: "good", regex: /\bgood\b/i },
  { label: "rating", regex: /\brating\b/i },
  { label: "price target", regex: /\bprice\s+target\b/i },
  { label: "recommend", regex: /\brecommend(?:ation|ed|s|ing)?\b/i },
  { label: "predict", regex: /\bpredict(?:ion|ed|s|ing)?\b/i },
  { label: "multibagger", regex: /\bmultibagger\b/i }
];

const PROSPECTUS_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    businessOverview: { type: "STRING", nullable: true },
    pageRef: { type: "INTEGER", nullable: true },
    objects: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          text: { type: "STRING" },
          amountCr: { type: "NUMBER", nullable: true }
        },
        required: ["text", "amountCr"]
      }
    }
  },
  required: ["businessOverview", "pageRef", "objects"]
};

function sanitizeSecret(raw: string, secret: string): string {
  if (!secret) return raw;
  return raw.split(secret).join("[REDACTED]");
}

/**
 * Validates that a URL is strictly HTTPS on sebi.gov.in (or www.sebi.gov.in),
 * with no user info and no custom port. Optionally requires a `.pdf` pathname.
 */
export function validateSebiUrl(
  rawUrl: string | undefined | null,
  options: { requirePdf?: boolean } = {}
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    return { ok: false, reason: "empty_url" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "non_https" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "userinfo_not_allowed" };
  }
  if (parsed.port !== "") {
    return { ok: false, reason: "custom_port_not_allowed" };
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_SEBI_HOSTS.has(host)) {
    return { ok: false, reason: "disallowed_host" };
  }
  if (options.requirePdf && !parsed.pathname.toLowerCase().endsWith(".pdf")) {
    return { ok: false, reason: "not_pdf_url" };
  }

  return { ok: true, url: parsed.toString() };
}

export function isValidSebiPdfUrl(rawUrl: string | undefined | null): boolean {
  return validateSebiUrl(rawUrl, { requirePdf: true }).ok;
}

function resolveMaybeSebiPdfUrl(rawHref: string | undefined, baseUrl: string): string | null {
  const trimmed = (rawHref ?? "").trim();
  if (!trimmed) return null;

  try {
    const resolved = new URL(trimmed, baseUrl);
    // SEBI PDF viewer iframes frequently use `?file=https://www.sebi.gov.in/sebi_data/...pdf`
    const embeddedFile = resolved.searchParams.get("file");
    if (embeddedFile) {
      const inner = new URL(embeddedFile.trim(), resolved.toString());
      const checkInner = validateSebiUrl(inner.toString(), { requirePdf: true });
      if (checkInner.ok) return checkInner.url;
    }

    const directCheck = validateSebiUrl(resolved.toString(), { requirePdf: true });
    return directCheck.ok ? directCheck.url : null;
  } catch {
    return null;
  }
}

function scoreSebiPdfCandidate(label: string, url: string): number | null {
  const combined = `${label} ${decodeURIComponent(url.split("/").pop() ?? "")}`.toLowerCase();
  if (/\b(addendum|corrigendum|price\s*band|notice|errata)\b/.test(combined)) {
    return null;
  }
  if (/\babridged\s+prospectus\b/.test(combined)) {
    return 0;
  }
  if (/\b(red\s+herring\s+prospectus|prospectus|rhp)\b/.test(combined)) {
    return 1;
  }
  return 2;
}

/**
 * Extracts ranked `sebi.gov.in` PDF links from a SEBI RHP/Prospectus detail page HTML.
 * Prefers "Abridged Prospectus" or "Prospectus" links and ignores non-SEBI links or addenda.
 */
export function extractSebiPdfLinksFromDetailHtml(html: string, baseUrl: string): string[] {
  if (!html.trim()) return [];
  const $ = cheerio.load(html);
  const scored = new Map<string, number>();

  const consider = (rawHref: string | undefined, label: string): void => {
    const pdfUrl = resolveMaybeSebiPdfUrl(rawHref, baseUrl);
    if (!pdfUrl) return;
    const score = scoreSebiPdfCandidate(label, pdfUrl);
    if (score === null) return;
    const prev = scored.get(pdfUrl);
    if (prev === undefined || score < prev) {
      scored.set(pdfUrl, score);
    }
  };

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    const text = $(el).text().replace(/\s+/g, " ").trim();
    const title = $(el).attr("title") ?? "";
    consider(href, `${text} ${title}`);
  });

  $("iframe[src], embed[src], object[data]").each((_, el) => {
    const src = $(el).attr("src") ?? $(el).attr("data");
    const title = $(el).attr("title") ?? $(el).attr("name") ?? "";
    consider(src, title);
  });

  // Fallback regex for inline SEBI viewer URLs inside scripts/attributes
  const inlineMatches = html.matchAll(
    /https:\/\/(?:www\.)?sebi\.gov\.in\/[^\s"'<>()]+?\.pdf(?:\?[^\s"'<>()]*)?/gi
  );
  for (const match of inlineMatches) {
    consider(match[0], "");
  }

  return Array.from(scored.entries())
    .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0].localeCompare(b[0])))
    .map(([url]) => url);
}

export function findSebiPdfUrlFromDetailHtml(html: string, baseUrl: string): string | null {
  return extractSebiPdfLinksFromDetailHtml(html, baseUrl)[0] ?? null;
}

function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  const probeLimit = Math.min(bytes.byteLength, 1024);
  const probeText = Buffer.from(bytes.subarray(0, probeLimit)).toString("latin1");
  return probeText.includes("%PDF-");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const name = err.name.toLowerCase();
  const message = err.message.toLowerCase();
  if (
    name === "timeouterror" ||
    name === "aborterror" ||
    /timeout|timed?\s*out|aborted|etimedout/i.test(message)
  ) {
    return true;
  }
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    return isTimeoutError(cause);
  }
  return false;
}

function isRetryablePdfDownloadError(err: unknown): boolean {
  return isTimeoutError(err);
}

/**
 * Downloads a SEBI PDF strictly in memory with a browser User-Agent, 30s timeout,
 * 1 retry after 5 seconds ONLY when the first failure was a timeout (not HTTP 404 or other errors),
 * logging `pdf_download_retry`, and strict 15 MB size limit (checked both via Content-Length and
 * while streaming). Never writes anything to disk.
 */
export async function downloadSebiPdfInMemory(
  pdfUrl: string,
  options: {
    timeoutMs?: number;
    maxBytes?: number;
    maxRetries?: number;
    retryDelayMs?: number;
    itemId?: string;
    log?: (line: string) => void;
    sleepFn?: (ms: number) => Promise<void>;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<PdfDownloadResult> {
  const timeoutMs = options.timeoutMs ?? PROSPECTUS_PDF_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? PROSPECTUS_PDF_MAX_BYTES;
  const maxRetries = options.maxRetries ?? PROSPECTUS_PDF_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? PROSPECTUS_PDF_RETRY_DELAY_MS;
  const log = options.log ?? console.log;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const fetchImpl = options.fetchImpl ?? fetch;

  const initialCheck = validateSebiUrl(pdfUrl, { requirePdf: true });
  if (!initialCheck.ok) {
    return { ok: false, reason: `invalid_pdf_url:${initialCheck.reason}` };
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let currentUrl = initialCheck.url;

    try {
      let res: Response | null = null;
      for (let hop = 0; hop <= MAX_SEBI_REDIRECTS; hop++) {
        const attemptRes = await fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "User-Agent": PROSPECTUS_BROWSER_USER_AGENT,
            Accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-IN,en-US;q=0.9,en;q=0.8"
          }
        });

        if (
          attemptRes.status === 301 ||
          attemptRes.status === 302 ||
          attemptRes.status === 307 ||
          attemptRes.status === 308
        ) {
          const location = attemptRes.headers.get("location");
          if (!location || hop === MAX_SEBI_REDIRECTS) {
            return { ok: false, reason: `pdf_redirect_error:${attemptRes.status}` };
          }
          const nextUrl = new URL(location, currentUrl).toString();
          const nextCheck = validateSebiUrl(nextUrl, { requirePdf: true });
          if (!nextCheck.ok) {
            return { ok: false, reason: `pdf_redirect_disallowed:${nextCheck.reason}` };
          }
          currentUrl = nextCheck.url;
          continue;
        }

        res = attemptRes;
        break;
      }

      if (!res) {
        return { ok: false, reason: "pdf_no_response" };
      }
      if (!res.ok) {
        return { ok: false, reason: `pdf_http_${res.status}` };
      }

      const contentLengthHeader = res.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredBytes = Number.parseInt(contentLengthHeader.trim(), 10);
        if (Number.isFinite(declaredBytes)) {
          if (declaredBytes <= 0) {
            await res.body?.cancel().catch(() => {});
            return { ok: false, reason: "pdf_empty" };
          }
          if (declaredBytes > maxBytes) {
            await res.body?.cancel().catch(() => {});
            return { ok: false, reason: "pdf_size_exceeds_limit" };
          }
        }
      }

      let bytes: Uint8Array;
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, reason: "pdf_size_exceeds_limit" };
          }
          chunks.push(value);
        }

        if (totalBytes === 0) {
          return { ok: false, reason: "pdf_empty" };
        }

        bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength === 0) {
          return { ok: false, reason: "pdf_empty" };
        }
        if (buf.byteLength > maxBytes) {
          return { ok: false, reason: "pdf_size_exceeds_limit" };
        }
        bytes = buf;
      }

      if (!hasPdfMagicHeader(bytes)) {
        return { ok: false, reason: "pdf_invalid_signature" };
      }

      return { ok: true, bytes };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < maxRetries && isRetryablePdfDownloadError(err)) {
        log(
          JSON.stringify({
            event: "pdf_download_retry",
            id: options.itemId ?? "",
            url: initialCheck.url,
            reason: msg.slice(0, 120)
          })
        );
        await sleepFn(retryDelayMs);
        continue;
      }
      return { ok: false, reason: `pdf_download_error:${msg.slice(0, 120)}` };
    }
  }

  return { ok: false, reason: "pdf_download_error:retries_exhausted" };
}

/**
 * Extracts per-page text chunks with 1-based page numbers from in-memory PDF bytes
 * using pure-Node `pdfjs-dist` (no system packages, no disk writes).
 */
export async function extractPdfTextPages(pdfBytes: Uint8Array): Promise<PdfPageChunk[]> {
  // Pass a copy so pdfjs worker/buffer transfer cannot detach caller's view
  const dataCopy = new Uint8Array(pdfBytes.byteLength);
  dataCopy.set(pdfBytes);

  const loadingTask = getDocument({
    data: dataCopy,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0
  });

  const pdf = await loadingTask.promise;
  try {
    const pages: PdfPageChunk[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        const lines: string[] = [];
        let currentLine = "";
        let lastY: number | null = null;

        for (const rawItem of textContent.items) {
          if (!("str" in rawItem)) continue;
          const str = rawItem.str;
          const y =
            Array.isArray(rawItem.transform) && typeof rawItem.transform[5] === "number"
              ? rawItem.transform[5]
              : null;

          if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && currentLine.trim()) {
            lines.push(currentLine.replace(/\s+/g, " ").trim());
            currentLine = "";
          }

          if (str) {
            currentLine += currentLine && !currentLine.endsWith(" ") && !str.startsWith(" ")
              ? ` ${str}`
              : str;
          }

          if (rawItem.hasEOL) {
            if (currentLine.trim()) {
              lines.push(currentLine.replace(/\s+/g, " ").trim());
            }
            currentLine = "";
            lastY = null;
          } else if (y !== null) {
            lastY = y;
          }
        }

        if (currentLine.trim()) {
          lines.push(currentLine.replace(/\s+/g, " ").trim());
        }

        pages.push({
          pageNumber,
          text: lines.join("\n")
        });
      } finally {
        page.cleanup();
      }
    }
    return pages;
  } finally {
    await pdf.destroy();
  }
}

interface HeadingPattern {
  label: string;
  regex: RegExp;
  priority: number;
}

const BUSINESS_OVERVIEW_HEADING_PATTERNS: readonly HeadingPattern[] = [
  { label: "Our Business", regex: /^our\s+business$/i, priority: 1 },
  { label: "Business Overview", regex: /^business\s+overview$/i, priority: 1 },
  { label: "Our Company", regex: /^our\s+company$/i, priority: 1 },
  { label: "Overview", regex: /^overview$/i, priority: 2 }
];

const OBJECTS_HEADING_PATTERNS: readonly HeadingPattern[] = [
  { label: "Objects of the Issue", regex: /^objects\s+of\s+the\s+issue$/i, priority: 1 },
  { label: "Objects of the Offer", regex: /^objects\s+of\s+the\s+offer$/i, priority: 2 },
  { label: "Objects of the Offer for Sale", regex: /^objects\s+of\s+the\s+offer\s+for\s+sale$/i, priority: 2 }
];

const EXCLUDED_OVERVIEW_PREFIX_REGEX =
  /\b(industry|market|offer|issue|financial|regulatory|risk|promoter|legal)\s+overview\b/i;

const MAJOR_STOP_HEADING_REGEX =
  /^(?:(?:section|chapter|part)\s+[ivxlcdm0-9]+\s*[-–—:]\s*)?(?:risk\s+factors|industry\s+overview|key\s+regulations|history\s+and\s+certain\s+corporate\s+matters|our\s+management|our\s+promoters|dividend\s+policy|financial\s+information|financial\s+statements|restated\s+financial|basis\s+for\s+(?:the\s+)?(?:issue|offer)\s+price|statement\s+of\s+(?:possible\s+)?(?:special\s+)?tax\s+benefits|capital\s+structure|legal\s+and\s+other\s+information|terms\s+of\s+the\s+(?:issue|offer)|offer\s+structure|issue\s+structure)\b/i;

function normalizeHeadingCandidate(line: string): string {
  let cleaned = line
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading section/chapter numbering such as "SECTION IV – ", "CHAPTER 2: ", "2.1 ", "IV. "
  cleaned = cleaned.replace(
    /^(?:section|chapter|part)\s+[ivxlcdm0-9]+[a-z]?\s*(?:[-–—:.]\s*)+/i,
    ""
  );
  cleaned = cleaned.replace(/^(?:\d+(?:\.\d+)*|[ivxlcdm]+|[a-z])(?:\)|\.|\s*[-–—:])\s+/i, "");
  // Strip trailing punctuation like ":" or "–"
  cleaned = cleaned.replace(/\s*[:\-–—]+\s*$/, "").trim();
  return cleaned;
}

function isLikelyTocPage(pageText: string): boolean {
  const lower = pageText.toLowerCase();
  if (/\btable\s+of\s+contents\b/.test(lower) || /^\s*contents\s*$/m.test(lower)) {
    return true;
  }
  const lines = pageText.split(/\r?\n/);
  let dottedOrPageEndCount = 0;
  for (const line of lines) {
    if (/\.{3,}|…/.test(line) || /\s{2,}\d{1,4}\s*$/.test(line)) {
      dottedOrPageEndCount += 1;
    }
  }
  return dottedOrPageEndCount >= 5;
}

function isLikelyTocLine(rawLine: string, pageIsToc: boolean): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  // Dotted leader followed by page number: "OUR BUSINESS ........... 142"
  if (/\.{3,}|…/.test(trimmed)) return true;
  // Trailing standalone page number after spaces/tabs: "OUR BUSINESS    142"
  if (/\s{2,}\d{1,4}\s*$/.test(trimmed)) return true;
  if (pageIsToc && /\s+\d{1,4}\s*$/.test(trimmed)) return true;
  return false;
}

function matchHeadingLine(
  rawLine: string,
  patterns: readonly HeadingPattern[],
  excludeNonBusinessOverview: boolean
): HeadingPattern | null {
  const trimmed = rawLine.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > 100) return null;
  if (excludeNonBusinessOverview && EXCLUDED_OVERVIEW_PREFIX_REGEX.test(trimmed)) {
    return null;
  }

  const normalized = normalizeHeadingCandidate(trimmed);
  if (!normalized) return null;

  // Exact heading match (e.g. "Our Business", "SECTION IV - OUR BUSINESS", "2. Objects of the Offer")
  for (const pattern of patterns) {
    if (pattern.regex.test(normalized)) {
      return pattern;
    }
  }

  // Also allow headings followed by a subtitle separator, e.g. "Our Business – Summary"
  // or "SECTION IV: ABOUT OUR COMPANY - OUR BUSINESS"
  const segments = normalized
    .split(/\s*[-–—:]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length >= 2 && segments.length <= 3) {
    for (const seg of segments) {
      if (excludeNonBusinessOverview && EXCLUDED_OVERVIEW_PREFIX_REGEX.test(seg)) {
        continue;
      }
      for (const pattern of patterns) {
        if (pattern.regex.test(seg)) {
          return pattern;
        }
      }
    }
  }

  return null;
}

function collectSectionTextFromPosition(
  pages: readonly PdfPageChunk[],
  startPageIndex: number,
  startLineIndex: number,
  otherSectionPatterns: readonly HeadingPattern[]
): string {
  const collected: string[] = [];
  let charCount = 0;
  const endPageIndex = Math.min(pages.length - 1, startPageIndex + MAX_SECTION_PAGES - 1);

  for (let pIdx = startPageIndex; pIdx <= endPageIndex; pIdx++) {
    const page = pages[pIdx];
    const lines = page.text.split(/\r?\n/);
    const firstLine = pIdx === startPageIndex ? startLineIndex : 0;

    for (let lIdx = firstLine; lIdx < lines.length; lIdx++) {
      const line = lines[lIdx].replace(/\s+/g, " ").trim();
      if (!line) continue;

      // Stop if another major section starts after the heading line
      if (!(pIdx === startPageIndex && lIdx === startLineIndex)) {
        if (matchHeadingLine(line, otherSectionPatterns, false)) {
          return collected.join("\n").trim();
        }
        const normalized = normalizeHeadingCandidate(line);
        if (
          normalized.length <= 80 &&
          MAJOR_STOP_HEADING_REGEX.test(normalized) &&
          charCount >= 120
        ) {
          return collected.join("\n").trim();
        }
      }

      if (charCount + line.length + 1 > MAX_SINGLE_SECTION_CHARS) {
        const remaining = MAX_SINGLE_SECTION_CHARS - charCount;
        if (remaining > 40) {
          collected.push(line.slice(0, remaining).trim());
        }
        return collected.join("\n").trim();
      }

      collected.push(line);
      charCount += line.length + 1;
    }
  }

  return collected.join("\n").trim();
}

function findBestSection(
  pages: readonly PdfPageChunk[],
  patterns: readonly HeadingPattern[],
  otherSectionPatterns: readonly HeadingPattern[],
  excludeNonBusinessOverview: boolean
): FoundProspectusSection | null {
  let bestMatch: {
    pattern: HeadingPattern;
    pageIndex: number;
    lineIndex: number;
    pageNumber: number;
  } | null = null;

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx];
    const pageIsToc = isLikelyTocPage(page.text);
    const lines = page.text.split(/\r?\n/);

    for (let lIdx = 0; lIdx < lines.length; lIdx++) {
      const rawLine = lines[lIdx];
      if (isLikelyTocLine(rawLine, pageIsToc)) continue;

      const matched = matchHeadingLine(rawLine, patterns, excludeNonBusinessOverview);
      if (!matched) continue;

      if (!bestMatch || matched.priority < bestMatch.pattern.priority) {
        bestMatch = {
          pattern: matched,
          pageIndex: pIdx,
          lineIndex: lIdx,
          pageNumber: page.pageNumber
        };
        // Stop early on first highest-priority match
        if (bestMatch.pattern.priority === 1) {
          break;
        }
      }
    }

    if (bestMatch && bestMatch.pattern.priority === 1) {
      break;
    }
  }

  if (!bestMatch) return null;

  const text = collectSectionTextFromPosition(
    pages,
    bestMatch.pageIndex,
    bestMatch.lineIndex,
    otherSectionPatterns
  );
  if (!text) return null;

  return {
    heading: bestMatch.pattern.label,
    pageRef: bestMatch.pageNumber,
    text
  };
}

const OBJECTS_NEAR_USE_OF_PROCEEDS_WINDOW_LINES = 10;

function matchesObjectsOrUseOfProceedsHeading(rawLine: string): boolean {
  const trimmed = rawLine.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > 100) return false;
  const normalized = normalizeHeadingCandidate(trimmed);
  if (!normalized) return false;

  if (
    /^objects$/i.test(normalized) ||
    /^use\s+of\s+proceeds$/i.test(normalized) ||
    /^objects\b.*\buse\s+of\s+proceeds$/i.test(normalized) ||
    /^use\s+of\s+proceeds\b.*\bobjects$/i.test(normalized)
  ) {
    return true;
  }

  const segments = normalized
    .split(/\s*[-–—:/&]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length >= 2 && segments.length <= 4) {
    return segments.some(
      (seg) => /^objects$/i.test(seg) || /^use\s+of\s+proceeds$/i.test(seg)
    );
  }
  return false;
}

function getNearbyContextText(
  pages: readonly PdfPageChunk[],
  pageIndex: number,
  lineIndex: number
): string {
  const currentLines = pages[pageIndex].text.split(/\r?\n/);
  const start = Math.max(0, lineIndex - OBJECTS_NEAR_USE_OF_PROCEEDS_WINDOW_LINES);
  const end = Math.min(currentLines.length - 1, lineIndex + OBJECTS_NEAR_USE_OF_PROCEEDS_WINDOW_LINES);
  const chunks: string[] = [];

  if (lineIndex <= 2 && pageIndex > 0) {
    const prevLines = pages[pageIndex - 1].text.split(/\r?\n/);
    chunks.push(prevLines.slice(-3).join("\n"));
  }
  chunks.push(currentLines.slice(start, end + 1).join("\n"));
  if (lineIndex >= currentLines.length - 3 && pageIndex + 1 < pages.length) {
    const nextLines = pages[pageIndex + 1].text.split(/\r?\n/);
    chunks.push(nextLines.slice(0, 3).join("\n"));
  }
  return chunks.join("\n");
}

function findObjectsNearUseOfProceedsSection(
  pages: readonly PdfPageChunk[],
  otherSectionPatterns: readonly HeadingPattern[]
): FoundProspectusSection | null {
  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx];
    const pageIsToc = isLikelyTocPage(page.text);
    const lines = page.text.split(/\r?\n/);

    for (let lIdx = 0; lIdx < lines.length; lIdx++) {
      const rawLine = lines[lIdx];
      if (isLikelyTocLine(rawLine, pageIsToc)) continue;
      if (!matchesObjectsOrUseOfProceedsHeading(rawLine)) continue;

      const nearby = getNearbyContextText(pages, pIdx, lIdx);
      if (!/\bobjects\b/i.test(nearby) || !/\buse\s+of\s+proceeds\b/i.test(nearby)) {
        continue;
      }

      const text = collectSectionTextFromPosition(pages, pIdx, lIdx, otherSectionPatterns);
      if (!text) continue;

      return {
        heading: "Objects (Use of Proceeds)",
        pageRef: page.pageNumber,
        text
      };
    }
  }
  return null;
}

/**
 * Searches extracted PDF pages (case-insensitive) for:
 * - Business Overview ("Our Business", "Business Overview", "Overview", "Our Company")
 * - Objects of the Issue in strict fallback order:
 *   1. "Objects of the Issue"
 *   2. "Objects of the Offer" / "Objects of the Offer for Sale"
 *   3. "Objects" near "Use of Proceeds"
 * Preserves exact 1-based page numbers and builds combined section text capped at 6000 chars.
 */
export function findProspectusSections(
  pages: readonly PdfPageChunk[],
  maxCombinedChars: number = MAX_PROSPECTUS_GEMINI_INPUT_CHARS
): FoundProspectusSections {
  const businessOverview = findBestSection(
    pages,
    BUSINESS_OVERVIEW_HEADING_PATTERNS,
    OBJECTS_HEADING_PATTERNS,
    true
  );
  const objectsOfIssue =
    findBestSection(
      pages,
      OBJECTS_HEADING_PATTERNS,
      BUSINESS_OVERVIEW_HEADING_PATTERNS,
      false
    ) ?? findObjectsNearUseOfProceedsSection(pages, BUSINESS_OVERVIEW_HEADING_PATTERNS);

  const parts: string[] = [];
  if (businessOverview && objectsOfIssue) {
    const bizHeader = `[BUSINESS OVERVIEW | Page ${businessOverview.pageRef} | Heading: ${businessOverview.heading}]\n`;
    const objHeader = `[OBJECTS OF THE ISSUE | Page ${objectsOfIssue.pageRef} | Heading: ${objectsOfIssue.heading}]\n`;
    const overhead = bizHeader.length + objHeader.length + 2;
    const available = Math.max(0, maxCombinedChars - overhead);
    const bizBudget = Math.floor(available / 2);
    const objBudget = available - bizBudget;

    parts.push(`${bizHeader}${businessOverview.text.slice(0, bizBudget).trim()}`);
    parts.push(`${objHeader}${objectsOfIssue.text.slice(0, objBudget).trim()}`);
  } else if (businessOverview) {
    const header = `[BUSINESS OVERVIEW | Page ${businessOverview.pageRef} | Heading: ${businessOverview.heading}]\n`;
    const budget = Math.max(0, maxCombinedChars - header.length);
    parts.push(`${header}${businessOverview.text.slice(0, budget).trim()}`);
  } else if (objectsOfIssue) {
    const header = `[OBJECTS OF THE ISSUE | Page ${objectsOfIssue.pageRef} | Heading: ${objectsOfIssue.heading}]\n`;
    const budget = Math.max(0, maxCombinedChars - header.length);
    parts.push(`${header}${objectsOfIssue.text.slice(0, budget).trim()}`);
  }

  const combinedText = parts.join("\n\n").slice(0, maxCombinedChars);
  return {
    businessOverview,
    objectsOfIssue,
    combinedText
  };
}

export function findForbiddenSummaryTerm(text: string): string | null {
  for (const term of FORBIDDEN_SUMMARY_TERMS) {
    if (term.regex.test(text)) {
      return term.label;
    }
  }
  return null;
}

export type ValidateSummaryResult =
  | {
      ok: true;
      businessOverview: ProspectusBusinessOverview | null;
      objectsOfIssue: ProspectusObjectOfIssue[];
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Validates Gemini summary JSON using Zod and strict neutrality / length guards.
 * Drops the summary if any opinion/recommendation word appears or length limits are exceeded.
 */
export function validateProspectusSummaryOutput(
  raw: unknown,
  context: {
    businessOverviewPageRef: number | null;
    objectsOfIssuePageRef: number | null;
    source: ProspectusDocumentSource;
    documentUrl: string;
    summarizedAtMs?: number;
  }
): ValidateSummaryResult {
  const parsed = ProspectusGeminiOutputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: "invalid_json_schema" };
  }

  const data = parsed.data;
  let validatedOverview: ProspectusBusinessOverview | null = null;

  if (data.businessOverview !== null) {
    const trimmed = data.businessOverview.replace(/\s+/g, " ").trim();
    if (trimmed.length > 0) {
      if (trimmed.length > MAX_BUSINESS_OVERVIEW_CHARS) {
        return { ok: false, reason: "business_overview_exceeds_300_chars" };
      }
      const forbidden = findForbiddenSummaryTerm(trimmed);
      if (forbidden) {
        return { ok: false, reason: `forbidden_word:${forbidden}` };
      }

      const resolvedPageRef = data.pageRef ?? context.businessOverviewPageRef;
      if (resolvedPageRef !== null && Number.isInteger(resolvedPageRef) && resolvedPageRef > 0) {
        validatedOverview = {
          text: trimmed,
          pageRef: resolvedPageRef,
          source: context.source,
          documentUrl: context.documentUrl,
          ...(context.summarizedAtMs !== undefined
            ? { summarizedAtMs: context.summarizedAtMs }
            : {})
        };
      }
    }
  }

  const validatedObjects: ProspectusObjectOfIssue[] = [];
  const defaultObjectsPageRef =
    context.objectsOfIssuePageRef ?? data.pageRef ?? context.businessOverviewPageRef;

  for (const rawObj of data.objects) {
    const trimmedText = rawObj.text.replace(/\s+/g, " ").trim();
    if (!trimmedText) continue;

    if (trimmedText.length > MAX_OBJECT_TEXT_CHARS) {
      return { ok: false, reason: "object_text_exceeds_120_chars" };
    }
    const forbidden = findForbiddenSummaryTerm(trimmedText);
    if (forbidden) {
      return { ok: false, reason: `forbidden_word:${forbidden}` };
    }
    if (rawObj.amountCr !== null && rawObj.amountCr < 0) {
      return { ok: false, reason: "negative_object_amount" };
    }
    if (
      defaultObjectsPageRef !== null &&
      Number.isInteger(defaultObjectsPageRef) &&
      defaultObjectsPageRef > 0
    ) {
      validatedObjects.push({
        text: trimmedText,
        amountCr: rawObj.amountCr !== null ? Math.round(rawObj.amountCr * 100) / 100 : null,
        pageRef: defaultObjectsPageRef
      });
    }
  }

  return {
    ok: true,
    businessOverview: validatedOverview,
    objectsOfIssue: validatedObjects
  };
}

export function buildProspectusSummaryPrompt(input: ProspectusGeminiInput): string {
  const safeText = input.sectionText.slice(0, MAX_PROSPECTUS_GEMINI_INPUT_CHARS);
  return [
    `You are summarising official SEBI IPO prospectus text for "${input.companyName}".`,
    "Rules:",
    "1. Summarise ONLY what the provided text explicitly states.",
    "2. Use plain English and a strictly neutral, factual tone.",
    '3. Do NOT include any recommendation, rating, price target, "undervalued", "good", "buy", "subscribe", "avoid", or predictions.',
    `4. "businessOverview": concise factual summary of what the company does (maximum ${MAX_BUSINESS_OVERVIEW_CHARS} characters), or null if the text is unclear or does not describe the business.`,
    '5. "pageRef": the integer page number of the Business Overview section from the provided header, or null if businessOverview is null.',
    `6. "objects": array of objects of the issue/offer stated in the text. Each item has "text" (maximum ${MAX_OBJECT_TEXT_CHARS} characters, factual) and "amountCr" (number in INR Crore, or null if not stated). Return an empty array [] if unclear or not present.`,
    "7. Return strictly valid JSON matching the schema.",
    "",
    "Prospectus excerpt:",
    safeText
  ].join("\n");
}

export function modelSupportsThinkingDisable(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  // gemini-2.5-flash and gemini-2.5-flash-lite support thinkingConfig: { thinkingBudget: 0 }
  return /^gemini-2\.5-flash\b/.test(normalized);
}

export async function callGeminiProspectusSummary(
  input: ProspectusGeminiInput,
  apiKey: string,
  model: string,
  callOptions: ProspectusGeminiCallOptions = {},
  fetchImpl: typeof fetch = fetch
): Promise<ProspectusGeminiDetailedResponse> {
  if (!apiKey) {
    return { data: null, finishReason: "MISSING_API_KEY", model };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const prompt = buildProspectusSummaryPrompt(input);

  const generationConfig: Record<string, unknown> = {
    temperature: 0,
    responseMimeType: "application/json",
    responseSchema: PROSPECTUS_RESPONSE_SCHEMA
  };
  if (callOptions.maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = callOptions.maxOutputTokens;
  }
  if (callOptions.disableThinking && modelSupportsThinkingDisable(model)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const timeoutMs = callOptions.timeoutMs ?? PROSPECTUS_GEMINI_TIMEOUT_MS;

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig
      })
    });

    if (!res.ok) {
      return { data: null, finishReason: `HTTP_${res.status}`, model };
    }

    const payload = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ text?: string }> };
      }>;
      promptFeedback?: { blockReason?: string };
    };
    const candidate = payload.candidates?.[0];
    const finishReason =
      candidate?.finishReason ??
      payload.promptFeedback?.blockReason ??
      "EMPTY_CANDIDATES";
    const text = candidate?.content?.parts
      ?.map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
    if (!text) {
      return { data: null, finishReason, model };
    }
    try {
      return { data: JSON.parse(text), finishReason, model };
    } catch {
      return { data: null, finishReason: `${finishReason}_INVALID_JSON`, model };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[prospectus-summary] Gemini error: ${sanitizeSecret(msg, apiKey)}`);
    return {
      data: null,
      finishReason: isTimeoutError(err) ? "TIMEOUT" : "REQUEST_ERROR",
      model
    };
  }
}

/**
 * Eligibility for prospectus summary processing:
 * - Only non-listed MAINBOARD items (Current/Upcoming/Awaiting listing) with a valid SEBI rhpUrl or prospectusUrl.
 * - Listed IPOs are always skipped (they use minimal lite records with no overview/objects).
 */
export function isEligibleForProspectusSummary(
  item: Pick<IpoBundleItem, "boardType"> & {
    status?: IpoBundleItem["status"];
    openDate?: string;
    closeDate?: string;
    listingDate?: string;
  },
  nowMs: number = Date.now()
): boolean {
  if (item.boardType !== "MAINBOARD") return false;
  if (isListed(item, nowMs)) return false;
  return true;
}

function selectSebiDocumentForMainboardItem(
  item: IpoBundleItem,
  nowMs: number
): { documentUrl: string; source: ProspectusDocumentSource } | null {
  if (!isEligibleForProspectusSummary(item, nowMs)) return null;

  const prospectusCheck = validateSebiUrl(item.prospectusUrl);
  if (prospectusCheck.ok) {
    return { documentUrl: prospectusCheck.url, source: "Prospectus" };
  }

  const rhpCheck = validateSebiUrl(item.rhpUrl);
  if (rhpCheck.ok) {
    return { documentUrl: rhpCheck.url, source: "RHP" };
  }

  return null;
}

function hasValidStoredOverview(item: IpoBundleItem): boolean {
  const existing = item.businessOverview;
  return Boolean(
    existing &&
      typeof existing.text === "string" &&
      existing.text.trim().length > 0 &&
      typeof existing.documentUrl === "string" &&
      existing.documentUrl.trim().length > 0 &&
      Number.isInteger(existing.pageRef) &&
      existing.pageRef > 0
  );
}

/**
 * True when both `businessOverview` and `objectsOfIssue` are non-empty for the same document URL.
 */
export function hasCompleteStoredOverviewForUrl(
  item: IpoBundleItem,
  documentUrl: string
): boolean {
  if (!hasValidStoredOverview(item)) return false;
  const existing = item.businessOverview!;
  if (existing.documentUrl !== documentUrl) return false;
  const objects = item.objectsOfIssue;
  return Array.isArray(objects) && objects.length > 0;
}

function hasFreshStoredOverviewForUrl(
  item: IpoBundleItem,
  documentUrl: string,
  nowMs: number
): boolean {
  if (!hasValidStoredOverview(item)) return false;
  const existing = item.businessOverview!;
  if (existing.documentUrl !== documentUrl) return false;
  if (
    typeof existing.summarizedAtMs === "number" &&
    Number.isFinite(existing.summarizedAtMs) &&
    nowMs - existing.summarizedAtMs > PROSPECTUS_SUMMARY_STALE_MS
  ) {
    return false;
  }
  return true;
}

/**
 * Returns true when a Gemini summary call should be skipped for this item & document URL:
 * - Both `businessOverview` and `objectsOfIssue` are non-empty and the document URL has not changed; OR
 * - A valid stored overview for the same document URL is still within the 7-day freshness window.
 */
export function shouldSkipProspectusGeminiCall(
  item: IpoBundleItem,
  documentUrl: string,
  nowMs: number
): boolean {
  if (hasCompleteStoredOverviewForUrl(item, documentUrl)) {
    return true;
  }
  return hasFreshStoredOverviewForUrl(item, documentUrl, nowMs);
}

/**
 * Returns true when an active MAINBOARD item has a valid SEBI RHP/Prospectus URL
 * and still needs Gemini summarization.
 */
export function needsProspectusOverview(
  item: IpoBundleItem,
  nowMs: number = Date.now()
): boolean {
  const selected = selectSebiDocumentForMainboardItem(item, nowMs);
  if (!selected) return false;
  return !shouldSkipProspectusGeminiCall(item, selected.documentUrl, nowMs);
}

/**
 * Returns true when an active MAINBOARD item already has a stored SEBI RHP/Prospectus URL
 * AND already has a complete/fresh stored overview so both document scan and Gemini are skipped.
 */
export function hasStoredDocumentAndCompleteOverview(
  item: IpoBundleItem,
  nowMs: number = Date.now()
): boolean {
  const selected = selectSebiDocumentForMainboardItem(item, nowMs);
  if (!selected) return false;
  return shouldSkipProspectusGeminiCall(item, selected.documentUrl, nowMs);
}

function hasOfferDocumentUrl(item: IpoBundleItem): boolean {
  return Boolean(item.rhpUrl?.trim() || item.prospectusUrl?.trim());
}

function getQueueSortTimestampMs(item: IpoBundleItem, nowMs: number): number {
  const openMs = parseFlexibleDateMs(item.openDate, nowMs);
  if (openMs !== null) return openMs;
  const listingMs = parseFlexibleDateMs(item.listingDate, nowMs);
  if (listingMs !== null) return listingMs;
  if (typeof item.documentsUpdatedAtMs === "number" && Number.isFinite(item.documentsUpdatedAtMs)) {
    return item.documentsUpdatedAtMs;
  }
  if (typeof item.lastSeenAtMs === "number" && Number.isFinite(item.lastSeenAtMs)) {
    return item.lastSeenAtMs;
  }
  return Number.MAX_SAFE_INTEGER;
}

export function computeProspectusSummaryCoverage(
  items: readonly IpoBundleItem[],
  queuePosition: number
): ProspectusSummaryCoverage {
  let withDocumentUrl = 0;
  let withBusinessOverview = 0;
  let withObjectsOfIssue = 0;
  let stillMissing = 0;

  for (const item of items) {
    const hasDoc = hasOfferDocumentUrl(item);
    const hasOverview = hasValidStoredOverview(item);
    if (hasDoc) {
      withDocumentUrl += 1;
      if (!hasOverview) {
        stillMissing += 1;
      }
    }
    if (hasOverview) {
      withBusinessOverview += 1;
    }
    if (Array.isArray(item.objectsOfIssue) && item.objectsOfIssue.length > 0) {
      withObjectsOfIssue += 1;
    }
  }

  return {
    withDocumentUrl,
    withBusinessOverview,
    withObjectsOfIssue,
    stillMissing,
    queuePosition:
      Number.isInteger(queuePosition) && queuePosition >= 0 ? queuePosition : 0
  };
}

/**
 * Extracts Business Overview and Objects of the Issue from SEBI RHP/Prospectus PDFs
 * strictly in memory for eligible MAINBOARD items using a resumable oldest-first queue
 * (up to 8 IPOs/run, Gemini budget 12 calls/run, 7-day + URL cache).
 * Validates strictly with Zod + forbidden-word rules, never clears a good stored summary
 * on failure (logging `summaryKeptStored`), and writes `objectsOfIssue: []` with `objectsNotFound`
 * when no objects section is found.
 */
export async function enrichBundleWithProspectusSummaries(
  items: readonly IpoBundleItem[],
  options: EnrichProspectusOptions = {}
): Promise<ProspectusEnrichmentResult> {
  const stepStartWallMs = Date.now();
  const timeBudgetMs = options.timeBudgetMs ?? PROSPECTUS_STEP_TIME_BUDGET_MS;
  const geminiTimeoutMs = options.geminiTimeoutMs ?? PROSPECTUS_GEMINI_TIMEOUT_MS;
  const nowMs = options.nowMs ?? Date.now();
  const maxGeminiCalls = options.maxGeminiCalls ?? MAX_PROSPECTUS_GEMINI_CALLS_PER_RUN;
  const maxQueuePerRun = options.maxQueuePerRun ?? MAX_PROSPECTUS_QUEUE_PER_RUN;
  const apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  const model =
    (options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() ||
    DEFAULT_GEMINI_MODEL;
  const pdfCache = options.pdfCache ?? new Map<string, PdfPageChunk[]>();

  const fetchDetailPage: (url: string) => Promise<DetailPageFetchResult> =
    options.fetchDetailPage ??
    (async (url: string) => {
      if (options.httpClient) {
        const res = await options.httpClient.fetchText(url, {
          timeoutMs: PROSPECTUS_PDF_TIMEOUT_MS,
          maxRetries: 1
        });
        return { ok: res.ok, body: res.body, error: res.error };
      }
      try {
        const res = await fetch(url, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(PROSPECTUS_PDF_TIMEOUT_MS),
          headers: {
            "User-Agent": PROSPECTUS_BROWSER_USER_AGENT,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-IN,en-US;q=0.9,en;q=0.8"
          }
        });
        const body = await res.text();
        return {
          ok: res.ok,
          body,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` })
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, body: "", error: msg };
      }
    });

  const log = options.log ?? console.log;
  const downloadPdf =
    options.downloadPdf ??
    ((pdfUrl: string, itemId?: string) =>
      downloadSebiPdfInMemory(pdfUrl, {
        timeoutMs: options.pdfTimeoutMs ?? PROSPECTUS_PDF_TIMEOUT_MS,
        retryDelayMs: options.pdfRetryDelayMs ?? PROSPECTUS_PDF_RETRY_DELAY_MS,
        itemId,
        log,
        sleepFn: options.pdfSleepFn,
        fetchImpl: options.pdfFetchImpl
      }));
  const extractPdfPages = options.extractPdfPages ?? extractPdfTextPages;
  const isGeminiReady =
    options.isGeminiAvailable ?? (() => Boolean(options.summarizeSections || apiKey.length > 0));
  const invokeGemini = async (
    input: ProspectusGeminiInput,
    callOptions: ProspectusGeminiCallOptions = {}
  ): Promise<ProspectusGeminiDetailedResponse> => {
    const mergedOptions: ProspectusGeminiCallOptions = {
      timeoutMs: geminiTimeoutMs,
      ...callOptions
    };
    if (options.summarizeSections) {
      try {
        const raw = await options.summarizeSections(input, mergedOptions);
        return {
          data: raw ?? null,
          finishReason: raw === null || raw === undefined ? "EMPTY_RESPONSE" : "STOP",
          model
        };
      } catch (err) {
        return {
          data: null,
          finishReason: isTimeoutError(err) ? "TIMEOUT" : "REQUEST_ERROR",
          model
        };
      }
    }
    return callGeminiProspectusSummary(
      input,
      apiKey,
      model,
      mergedOptions,
      options.geminiFetchImpl ?? fetch
    );
  };

  const logKeptStoredIfPresent = (item: IpoBundleItem, reason: string): void => {
    if (hasValidStoredOverview(item)) {
      log(
        JSON.stringify({
          event: "summaryKeptStored",
          id: item.id,
          reason
        })
      );
    }
  };

  const idsProcessed: string[] = [];
  const pagesFound: ProspectusPagesFoundEntry[] = [];
  const rejected: ProspectusRejectedEntry[] = [];
  let geminiCallsUsed = 0;
  let gemini503RetriesUsed = 0;
  const geminiOverloadIpoIds = new Set<string>();
  let geminiPaused = false;
  let timeBudgetExceeded = false;

  const isGeminiOverloadReason = (finishReason: string): boolean =>
    finishReason === "HTTP_503" || finishReason === "TIMEOUT";

  const updatedItems: IpoBundleItem[] = [...items];

  // Build stable oldest-first list of eligible MAINBOARD items with a valid SEBI RHP/Prospectus URL
  const eligibleEntries: Array<{
    originalIndex: number;
    item: IpoBundleItem;
    selected: { documentUrl: string; source: ProspectusDocumentSource };
    ageMs: number;
    docsUpdatedMs: number;
    lastSeenMs: number;
  }> = [];

  const listedSkippedIds: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isListed(item, nowMs)) {
      listedSkippedIds.push(item.id);
      continue;
    }
    const selected = selectSebiDocumentForMainboardItem(item, nowMs);
    if (!selected) continue;
    eligibleEntries.push({
      originalIndex: i,
      item,
      selected,
      ageMs: getQueueSortTimestampMs(item, nowMs),
      docsUpdatedMs:
        typeof item.documentsUpdatedAtMs === "number" && Number.isFinite(item.documentsUpdatedAtMs)
          ? item.documentsUpdatedAtMs
          : Number.MAX_SAFE_INTEGER,
      lastSeenMs:
        typeof item.lastSeenAtMs === "number" && Number.isFinite(item.lastSeenAtMs)
          ? item.lastSeenAtMs
          : Number.MAX_SAFE_INTEGER
    });
  }

  eligibleEntries.sort((a, b) => {
    if (a.ageMs !== b.ageMs) return a.ageMs - b.ageMs;
    if (a.docsUpdatedMs !== b.docsUpdatedMs) return a.docsUpdatedMs - b.docsUpdatedMs;
    if (a.lastSeenMs !== b.lastSeenMs) return a.lastSeenMs - b.lastSeenMs;
    return a.originalIndex - b.originalIndex;
  });

  const totalEligible = eligibleEntries.length;
  const rawQueuePos = options.queuePosition ?? 0;
  const startPos =
    totalEligible > 0 && Number.isInteger(rawQueuePos) && rawQueuePos >= 0 && rawQueuePos < totalEligible
      ? rawQueuePos
      : 0;

  let nextQueuePosition = 0;
  let processedInRun = 0;

  const checkTimeBudgetExceeded = (resumeQueueIdx: number): boolean => {
    const elapsedMs = Date.now() - stepStartWallMs;
    if (elapsedMs >= timeBudgetMs) {
      if (!timeBudgetExceeded) {
        timeBudgetExceeded = true;
        nextQueuePosition = resumeQueueIdx;
        log(
          JSON.stringify({
            event: "prospectusTimeBudgetExceeded",
            iposProcessed: idsProcessed.length,
            elapsedMs,
            budgetMs: timeBudgetMs
          })
        );
      }
      return true;
    }
    return false;
  };

  for (let offset = 0; offset < totalEligible; offset++) {
    const queueIdx = (startPos + offset) % totalEligible;
    const entry = eligibleEntries[queueIdx];
    const { item, selected, originalIndex } = entry;

    // Skip Gemini call when businessOverview & objectsOfIssue are both non-empty (unchanged URL)
    // or when a fresh (< 7 days) stored overview exists for the unchanged URL
    if (shouldSkipProspectusGeminiCall(item, selected.documentUrl, nowMs)) {
      continue;
    }

    if (
      geminiPaused ||
      processedInRun >= maxQueuePerRun ||
      geminiCallsUsed >= maxGeminiCalls ||
      !isGeminiReady()
    ) {
      nextQueuePosition = queueIdx;
      break;
    }

    if (checkTimeBudgetExceeded(queueIdx)) {
      break;
    }

    // Resolve SEBI PDF link(s)
    let pdfCandidates: string[] = [];
    if (isValidSebiPdfUrl(selected.documentUrl)) {
      pdfCandidates = [selected.documentUrl];
    } else {
      const detailRes = await fetchDetailPage(selected.documentUrl);
      if (!detailRes.ok || !detailRes.body) {
        processedInRun += 1;
        idsProcessed.push(item.id);
        const reason = `detail_page_fetch_failed:${detailRes.error ?? "empty_body"}`;
        rejected.push({ id: item.id, reason });
        logKeptStoredIfPresent(item, reason);
        continue;
      }
      pdfCandidates = extractSebiPdfLinksFromDetailHtml(detailRes.body, selected.documentUrl);
      if (pdfCandidates.length === 0) {
        processedInRun += 1;
        idsProcessed.push(item.id);
        const reason = "no_sebi_pdf_link";
        rejected.push({ id: item.id, reason });
        logKeptStoredIfPresent(item, reason);
        continue;
      }
    }

    // Download & extract text (in-memory only, cached per run by PDF URL)
    let pages: PdfPageChunk[] | null = null;
    let lastPdfError = "pdf_download_failed";
    let stoppedByBudget = false;
    let itemStarted = false;

    for (const pdfUrl of pdfCandidates) {
      const cached = pdfCache.get(pdfUrl);
      if (cached) {
        if (!itemStarted) {
          itemStarted = true;
          processedInRun += 1;
          idsProcessed.push(item.id);
        }
        pages = cached;
        break;
      }

      // Check 120s hard time budget before every PDF download
      if (checkTimeBudgetExceeded(queueIdx)) {
        stoppedByBudget = true;
        break;
      }

      if (!itemStarted) {
        itemStarted = true;
        processedInRun += 1;
        idsProcessed.push(item.id);
      }

      const downloaded = await downloadPdf(pdfUrl, item.id);
      if (!downloaded.ok) {
        lastPdfError = downloaded.reason;
        continue;
      }

      try {
        const extracted = await extractPdfPages(downloaded.bytes);
        pdfCache.set(pdfUrl, extracted);
        pages = extracted;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastPdfError = `pdf_extract_error:${msg.slice(0, 100)}`;
      }
    }

    if (stoppedByBudget) {
      break;
    }

    if (!pages || pages.length === 0) {
      rejected.push({ id: item.id, reason: lastPdfError });
      logKeptStoredIfPresent(item, lastPdfError);
      continue;
    }

    const sections = findProspectusSections(pages, MAX_PROSPECTUS_GEMINI_INPUT_CHARS);
    const businessPageRef = sections.businessOverview?.pageRef ?? null;
    const objectsPageRef = sections.objectsOfIssue?.pageRef ?? null;

    if (businessPageRef !== null || objectsPageRef !== null) {
      pagesFound.push({
        id: item.id,
        businessOverviewPageRef: businessPageRef,
        objectsOfIssuePageRef: objectsPageRef
      });
    }

    let loggedPageRefOrderWarning = false;
    if (
      businessPageRef !== null &&
      objectsPageRef !== null &&
      objectsPageRef < businessPageRef
    ) {
      loggedPageRefOrderWarning = true;
      log(
        JSON.stringify({
          event: "pageRefOrderWarning",
          id: item.id,
          businessOverviewPageRef: businessPageRef,
          objectsOfIssuePageRef: objectsPageRef
        })
      );
    }

    if (!sections.combinedText.trim()) {
      const reason = "sections_not_found";
      rejected.push({ id: item.id, reason });
      logKeptStoredIfPresent(item, reason);
      continue;
    }

    // Check 120s hard time budget before every Gemini call
    if (checkTimeBudgetExceeded(queueIdx)) {
      break;
    }

    const geminiInput: ProspectusGeminiInput = {
      companyName: item.companyName,
      sectionText: sections.combinedText,
      businessOverviewPageRef: businessPageRef,
      objectsOfIssuePageRef: objectsPageRef
    };

    geminiCallsUsed += 1;
    let geminiRes = await invokeGemini(geminiInput);

    if (geminiRes.data === null || geminiRes.data === undefined) {
      log(
        JSON.stringify({
          event: "geminiEmptyResponse",
          id: item.id,
          finishReason: geminiRes.finishReason,
          model: geminiRes.model
        })
      );

      if (isGeminiOverloadReason(geminiRes.finishReason)) {
        geminiOverloadIpoIds.add(item.id);
        if (geminiOverloadIpoIds.size >= 2) {
          geminiPaused = true;
          log(
            JSON.stringify({
              event: "geminiPausedThisRun",
              reason: geminiRes.finishReason,
              affectedIds: Array.from(geminiOverloadIpoIds),
              geminiCallsUsed
            })
          );
        }
      }

      const is503 = geminiRes.finishReason === "HTTP_503";
      const isTimeout = geminiRes.finishReason === "TIMEOUT";
      const canRetry =
        !geminiPaused &&
        !isTimeout &&
        geminiCallsUsed < maxGeminiCalls &&
        (!is503 || gemini503RetriesUsed < 1);

      if (canRetry) {
        if (checkTimeBudgetExceeded(queueIdx)) {
          break;
        }
        if (is503) {
          gemini503RetriesUsed += 1;
        }
        // Retry once with maxOutputTokens 4096 and thinking disabled if the model supports it
        geminiCallsUsed += 1;
        geminiRes = await invokeGemini(geminiInput, {
          maxOutputTokens: PROSPECTUS_GEMINI_RETRY_MAX_OUTPUT_TOKENS,
          disableThinking: modelSupportsThinkingDisable(model)
        });

        if (
          (geminiRes.data === null || geminiRes.data === undefined) &&
          isGeminiOverloadReason(geminiRes.finishReason)
        ) {
          geminiOverloadIpoIds.add(item.id);
          if (geminiOverloadIpoIds.size >= 2 && !geminiPaused) {
            geminiPaused = true;
            log(
              JSON.stringify({
                event: "geminiPausedThisRun",
                reason: geminiRes.finishReason,
                affectedIds: Array.from(geminiOverloadIpoIds),
                geminiCallsUsed
              })
            );
          }
        }
      }

      if (geminiRes.data === null || geminiRes.data === undefined) {
        if (canRetry) {
          log(
            JSON.stringify({
              event: "geminiEmptyResponse",
              id: item.id,
              finishReason: geminiRes.finishReason,
              model: geminiRes.model,
              retry: true
            })
          );
        }
        const reason = isTimeout
          ? "gemini_timeout"
          : is503
            ? "gemini_http_503"
            : "gemini_empty_response_after_retry";
        rejected.push({ id: item.id, reason });
        logKeptStoredIfPresent(item, reason);
        continue;
      }
    }

    const rawOutput = geminiRes.data;

    const validation = validateProspectusSummaryOutput(rawOutput, {
      businessOverviewPageRef: businessPageRef,
      objectsOfIssuePageRef: objectsPageRef,
      source: selected.source,
      documentUrl: selected.documentUrl,
      summarizedAtMs: nowMs
    });

    if (!validation.ok) {
      rejected.push({ id: item.id, reason: validation.reason });
      logKeptStoredIfPresent(item, validation.reason);
      continue;
    }

    // Warn if resolved objectsOfIssuePageRef < businessOverviewPageRef without blocking the write
    const resolvedOverviewPageRef = validation.businessOverview?.pageRef ?? businessPageRef;
    const resolvedObjectsPageRef =
      validation.objectsOfIssue.length > 0
        ? Math.min(...validation.objectsOfIssue.map((o) => o.pageRef))
        : objectsPageRef;
    if (
      !loggedPageRefOrderWarning &&
      resolvedOverviewPageRef !== null &&
      resolvedObjectsPageRef !== null &&
      resolvedObjectsPageRef < resolvedOverviewPageRef
    ) {
      log(
        JSON.stringify({
          event: "pageRefOrderWarning",
          id: item.id,
          businessOverviewPageRef: resolvedOverviewPageRef,
          objectsOfIssuePageRef: resolvedObjectsPageRef
        })
      );
    }

    // Never overwrite a good stored value with null/empty on failure; never alter documentsSource
    if (validation.businessOverview === null && validation.objectsOfIssue.length === 0) {
      logKeptStoredIfPresent(item, "gemini_null_overview");
      continue;
    }

    const nextItem: IpoBundleItem = { ...item };
    if (validation.businessOverview !== null) {
      nextItem.businessOverview = validation.businessOverview;
    } else {
      logKeptStoredIfPresent(item, "gemini_null_overview");
    }

    if (validation.objectsOfIssue.length > 0) {
      nextItem.objectsOfIssue = validation.objectsOfIssue;
    } else {
      log(
        JSON.stringify({
          event: "objectsNotFound",
          id: item.id
        })
      );
      if (validation.businessOverview !== null) {
        // Explicitly store [] (never null) when objects section is absent or empty
        nextItem.objectsOfIssue = [];
      }
    }

    updatedItems[originalIndex] = nextItem;
  }

  const coverage = computeProspectusSummaryCoverage(updatedItems, nextQueuePosition);

  return {
    items: updatedItems,
    summary: {
      idsProcessed,
      pagesFound,
      geminiCallsUsed,
      rejected,
      listedSkipped: listedSkippedIds.length,
      listedSkippedIds
    },
    nextQueuePosition,
    coverage
  };
}
