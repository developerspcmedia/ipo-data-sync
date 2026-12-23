import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { isIpoListed } from "./dates.js";
import { canonicalComparisonTokens } from "./normalize.js";
import type { IpoBundleItem, OfferDocumentField } from "./types.js";

export type OfferDocumentSource = "SEBI" | "NSE" | "BSE";

export const ALLOWED_OFFER_DOCUMENT_HOSTS: ReadonlySet<string> = new Set<string>([
  "sebi.gov.in",
  "www.sebi.gov.in",
  "nsearchives.nseindia.com",
  "www.nseindia.com",
  "www.nseindia.in",
  "www.bseindia.com",
  "bseindia.com",
  "bsesme.com",
  "www.bsesme.com"
]);

/** Primary path: `documents/overrides.json` at the `ipo-data-sync` repo root. */
export const DEFAULT_DOCUMENT_OVERRIDES_PATH = fileURLToPath(
  new URL("../documents/overrides.json", import.meta.url)
);

/** Secondary fallback path when `ipo-data-sync` runs inside a parent monorepo. */
export const FALLBACK_REPO_ROOT_DOCUMENT_OVERRIDES_PATH = fileURLToPath(
  new URL("../../documents/overrides.json", import.meta.url)
);

const OFFER_DOCUMENT_FIELDS: readonly OfferDocumentField[] = [
  "drhpUrl",
  "rhpUrl",
  "prospectusUrl"
];

/** Canonical comparison key matching catalog merge normalization. */
export function canonicalDocumentCompanyKey(raw: string): string {
  return canonicalComparisonTokens(raw).join("");
}

/**
 * Derives `documentsSource` from an allowlisted hostname or URL:
 * - sebi.gov.in / www.sebi.gov.in -> "SEBI"
 * - nsearchives.nseindia.com / www.nseindia.com / www.nseindia.in -> "NSE"
 * - www.bseindia.com / bseindia.com -> "BSE"
 */
export function deriveOfferDocumentSource(urlOrHost: string | null | undefined): OfferDocumentSource | "" {
  if (!urlOrHost) return "";
  const trimmed = urlOrHost.trim();
  if (!trimmed) return "";

  let host = trimmed.toLowerCase();
  if (host.includes("://")) {
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  if (host === "sebi.gov.in" || host === "www.sebi.gov.in") return "SEBI";
  if (
    host === "nsearchives.nseindia.com" ||
    host === "www.nseindia.com" ||
    host === "www.nseindia.in"
  ) {
    return "NSE";
  }
  if (
    host === "www.bseindia.com" ||
    host === "bseindia.com" ||
    host === "bsesme.com" ||
    host === "www.bsesme.com"
  ) {
    return "BSE";
  }
  return "";
}

export type DocumentUrlValidationResult =
  | { ok: true; url: string; source: OfferDocumentSource }
  | { ok: false; reason: string };

/**
 * Strictly validates an offer document URL:
 * - Must be `https:`
 * - Must have no user info (`username` / `password`)
 * - Must have no custom port (including explicit `:443` or any `:port`)
 * - Host must be strictly in `ALLOWED_OFFER_DOCUMENT_HOSTS`
 */
export function validateOfferDocumentUrl(raw: unknown): DocumentUrlValidationResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "not_a_string" };
  }
  const trimmed = raw.trim();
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

  // Reject any explicit port (custom port or explicit :443 in authority)
  if (parsed.port !== "" || /^https:\/\/[^/?#]*:\d+(?:[/?#]|$)/i.test(trimmed)) {
    return { ok: false, reason: "custom_port_not_allowed" };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_OFFER_DOCUMENT_HOSTS.has(host)) {
    return { ok: false, reason: "disallowed_host" };
  }

  const source = deriveOfferDocumentSource(host);
  if (!source) {
    return { ok: false, reason: "disallowed_host" };
  }

  // Host-specific allow-rule for .zip documents (reject traversal and all other hosts)
  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.endsWith(".zip")) {
    const hasTraversal = lowerPath.includes("..") || /%2e%2e/i.test(trimmed);
    const allowedBseZip =
      (host === "bseindia.com" || host === "www.bseindia.com") &&
      lowerPath.startsWith("/downloads/ipo/");
    const allowedNseZip =
      host === "nsearchives.nseindia.com" &&
      lowerPath.startsWith("/content/ipo/");
    if (hasTraversal || (!allowedBseZip && !allowedNseZip)) {
      return { ok: false, reason: "disallowed_zip_path" };
    }
  }

  return { ok: true, url: trimmed, source };
}

/**
 * Returns the trimmed URL if it passes strict allowlisted offer-document URL validation,
 * otherwise returns `""`.
 */
export function sanitizeAllowedOfferDocumentUrl(raw: string | null | undefined): string {
  if (!raw) return "";
  const validated = validateOfferDocumentUrl(raw);
  return validated.ok ? validated.url : "";
}

/**
 * Derives `documentsSource` for an item from its stored allowlisted document URLs
 * (preferring prospectusUrl -> rhpUrl -> drhpUrl).
 */
export function deriveOfferDocumentSourceFromUrls(urls: {
  drhpUrl?: string | null;
  rhpUrl?: string | null;
  prospectusUrl?: string | null;
}): OfferDocumentSource | "" {
  const candidates = [urls.prospectusUrl, urls.rhpUrl, urls.drhpUrl];
  for (const candidate of candidates) {
    const clean = sanitizeAllowedOfferDocumentUrl(candidate);
    if (clean) {
      const source = deriveOfferDocumentSource(clean);
      if (source) return source;
    }
  }
  return "";
}

export interface RawDocumentOverrideEntry {
  drhpUrl?: unknown;
  rhpUrl?: unknown;
  prospectusUrl?: unknown;
}

export type RawDocumentOverridesFile = Record<string, RawDocumentOverrideEntry>;

export interface ValidatedDocumentOverrideEntry {
  companyKey: string;
  drhpUrl?: { url: string; source: OfferDocumentSource };
  rhpUrl?: { url: string; source: OfferDocumentSource };
  prospectusUrl?: { url: string; source: OfferDocumentSource };
}

export interface RejectedDocumentOverrideUrl {
  companyKey: string;
  field: OfferDocumentField;
  url: string;
  reason: string;
}

export interface LoadedDocumentOverrides {
  available: boolean;
  /** Map from canonical company key (`canonicalDocumentCompanyKey`) to validated override URLs. */
  byCanonicalKey: Map<string, ValidatedDocumentOverrideEntry>;
  rejectedUrls: RejectedDocumentOverrideUrl[];
  unavailableReason?: string;
}

export function isLoadedDocumentOverrides(value: unknown): value is LoadedDocumentOverrides {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as LoadedDocumentOverrides).byCanonicalKey instanceof Map &&
    Array.isArray((value as LoadedDocumentOverrides).rejectedUrls)
  );
}

/**
 * Parses and validates an in-memory `documents/overrides.json` object.
 * - Canonicalizes every company key with the same canonicalization used by merge.
 * - Validates every non-empty `drhpUrl`, `rhpUrl`, `prospectusUrl` against the strict HTTPS allowlist.
 * - Logs `documentUrlRejected` with URL and reason for any invalid URL.
 */
export function parseDocumentOverrides(
  raw: unknown,
  log?: (line: string) => void
): LoadedDocumentOverrides {
  const byCanonicalKey = new Map<string, ValidatedDocumentOverrideEntry>();
  const rejectedUrls: RejectedDocumentOverrideUrl[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    const reason = "invalid_root_type";
    log?.(
      JSON.stringify({
        event: "documentOverridesUnavailable",
        reason
      })
    );
    return { available: false, byCanonicalKey, rejectedUrls, unavailableReason: reason };
  }

  for (const [companyKey, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }

    const canonicalKey = canonicalDocumentCompanyKey(companyKey);
    if (!canonicalKey) continue;

    const entryObj = rawEntry as Record<string, unknown>;
    const existing = byCanonicalKey.get(canonicalKey) ?? { companyKey };
    let hasAnyValid = Boolean(existing.drhpUrl || existing.rhpUrl || existing.prospectusUrl);

    for (const field of OFFER_DOCUMENT_FIELDS) {
      const rawVal = entryObj[field];
      if (rawVal === undefined || rawVal === null) continue;
      if (typeof rawVal === "string" && rawVal.trim() === "") continue;

      const validation = validateOfferDocumentUrl(rawVal);
      if (!validation.ok) {
        const urlStr = typeof rawVal === "string" ? rawVal : String(rawVal);
        rejectedUrls.push({
          companyKey,
          field,
          url: urlStr,
          reason: validation.reason
        });
        log?.(
          JSON.stringify({
            event: "documentUrlRejected",
            companyKey,
            field,
            url: urlStr,
            reason: validation.reason
          })
        );
        continue;
      }

      existing[field] = { url: validation.url, source: validation.source };
      hasAnyValid = true;
    }

    if (hasAnyValid) {
      byCanonicalKey.set(canonicalKey, existing);
    }
  }

  return {
    available: true,
    byCanonicalKey,
    rejectedUrls
  };
}

/**
 * Loads and validates `documents/overrides.json` from disk.
 * Never throws: missing or invalid JSON logs `documentOverridesUnavailable` with the reason
 * and returns an empty override set so the sync run continues safely.
 */
export function loadDocumentOverridesFromFile(
  filePath?: string,
  log?: (line: string) => void
): LoadedDocumentOverrides {
  let resolvedPath = filePath;
  if (!resolvedPath) {
    if (fs.existsSync(DEFAULT_DOCUMENT_OVERRIDES_PATH)) {
      resolvedPath = DEFAULT_DOCUMENT_OVERRIDES_PATH;
    } else if (fs.existsSync(FALLBACK_REPO_ROOT_DOCUMENT_OVERRIDES_PATH)) {
      resolvedPath = FALLBACK_REPO_ROOT_DOCUMENT_OVERRIDES_PATH;
    } else {
      resolvedPath = DEFAULT_DOCUMENT_OVERRIDES_PATH;
    }
  }

  if (!fs.existsSync(resolvedPath)) {
    const reason = "file_not_found";
    log?.(
      JSON.stringify({
        event: "documentOverridesUnavailable",
        reason,
        path: resolvedPath
      })
    );
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejectedUrls: [],
      unavailableReason: reason
    };
  }

  let contents: string;
  try {
    contents = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : "read_error";
    log?.(
      JSON.stringify({
        event: "documentOverridesUnavailable",
        reason,
        path: resolvedPath
      })
    );
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejectedUrls: [],
      unavailableReason: reason
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (err) {
    const reason = err instanceof Error ? `invalid_json: ${err.message}` : "invalid_json";
    log?.(
      JSON.stringify({
        event: "documentOverridesUnavailable",
        reason,
        path: resolvedPath
      })
    );
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejectedUrls: [],
      unavailableReason: reason
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const reason = "invalid_json_root";
    log?.(
      JSON.stringify({
        event: "documentOverridesUnavailable",
        reason,
        path: resolvedPath
      })
    );
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejectedUrls: [],
      unavailableReason: reason
    };
  }

  return parseDocumentOverrides(parsed, log);
}

export interface AppliedDocumentOverrideEntry {
  id: string;
  companyName: string;
  documentTypes: OfferDocumentField[];
  documentsSource: OfferDocumentSource;
}

export interface ApplyDocumentOverridesResult {
  items: IpoBundleItem[];
  appliedIds: string[];
  appliedEntries: AppliedDocumentOverrideEntry[];
}

/**
 * Applies validated `documents/overrides.json` entries to matching bundle items.
 * - Matches strictly on canonical company name (`canonicalDocumentCompanyKey`).
 * - Overrides always win over the SEBI scan.
 * - Sets `documentsSource` based on the override host (`SEBI`, `NSE`, or `BSE`).
 */
export function applyDocumentOverridesToBundle(
  items: IpoBundleItem[],
  overrides: LoadedDocumentOverrides,
  nowMs: number
): ApplyDocumentOverridesResult {
  if (!overrides.available || overrides.byCanonicalKey.size === 0) {
    return {
      items,
      appliedIds: [],
      appliedEntries: []
    };
  }

  const appliedIds: string[] = [];
  const appliedEntries: AppliedDocumentOverrideEntry[] = [];

  const nextItems = items.map((item) => {
    if (item.status === "LISTED" || isIpoListed(item, nowMs)) return item;
    const key = canonicalDocumentCompanyKey(item.companyName || item.normalizedKey);
    if (!key) return item;

    const match = overrides.byCanonicalKey.get(key);
    if (!match) return item;

    const next: IpoBundleItem = { ...item };
    const documentTypes: OfferDocumentField[] = [];
    let changed = false;

    for (const field of OFFER_DOCUMENT_FIELDS) {
      const overrideVal = match[field];
      if (!overrideVal) continue;
      if ((next[field] ?? "") !== overrideVal.url) {
        changed = true;
      }
      next[field] = overrideVal.url;
      documentTypes.push(field);
    }

    if (documentTypes.length === 0) {
      return item;
    }

    // Derive documentsSource from the highest-priority override field (prospectusUrl > rhpUrl > drhpUrl)
    const resolvedSource: OfferDocumentSource =
      match.prospectusUrl?.source ??
      match.rhpUrl?.source ??
      match.drhpUrl!.source;

    if ((next.documentsSource ?? "") !== resolvedSource) {
      changed = true;
    }
    next.documentsSource = resolvedSource;

    // Ensure missing document fields are normalized as empty strings
    next.drhpUrl = next.drhpUrl ?? "";
    next.rhpUrl = next.rhpUrl ?? "";
    next.prospectusUrl = next.prospectusUrl ?? "";

    if (changed || next.documentsUpdatedAtMs == null) {
      next.documentsUpdatedAtMs = nowMs;
    }

    appliedIds.push(next.id);
    appliedEntries.push({
      id: next.id,
      companyName: next.companyName,
      documentTypes,
      documentsSource: resolvedSource
    });

    return next;
  });

  return {
    items: nextItems,
    appliedIds,
    appliedEntries
  };
}
