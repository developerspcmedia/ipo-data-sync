import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { DAY_MS, isListed, parseFlexibleDateMs, startOfIstDayMs } from "./dates.js";
import { canonicalComparisonName } from "./normalize.js";
import type { IpoBundleItem } from "./types.js";

export const RECENTLY_LISTED_LOGO_WINDOW_DAYS = 14;

export const GOOGLE_FAVICON_URL_BASE = "https://www.google.com/s2/favicons";

export const BLOCKED_LOGO_HOSTS: readonly string[] = [
  "ipowatch.in",
  "ipoji.com",
  "chittorgarh.com",
  "investorgain.com"
];

/** Primary path: `logos/overrides.json` at the `ipo-data-sync` repo root. */
export const DEFAULT_LOGO_OVERRIDES_PATH = fileURLToPath(
  new URL("../logos/overrides.json", import.meta.url)
);

/** Secondary fallback path when `ipo-data-sync` runs inside a parent monorepo. */
export const FALLBACK_REPO_ROOT_LOGO_OVERRIDES_PATH = fileURLToPath(
  new URL("../../logos/overrides.json", import.meta.url)
);

/** Canonical comparison key matching `canonicalComparisonName`. */
export function canonicalLogoCompanyKey(raw: string): string {
  return canonicalComparisonName(raw);
}

/**
 * Returns true when `hostname` matches a blocked aggregator domain or any of its subdomains.
 */
export function isBlockedLogoHost(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const host = hostname.trim().replace(/\.+$/, "").toLowerCase();
  if (!host) return false;
  return BLOCKED_LOGO_HOSTS.some(
    (blocked) => host === blocked || host.endsWith(`.${blocked}`)
  );
}

export type LogoUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

/**
 * Validates an explicit `logoUrl`:
 * - Must be a non-empty HTTPS URL without whitespace
 * - No userinfo (`username` / `password`)
 * - No explicit/custom port (including `:443`)
 * - Host must not be in `BLOCKED_LOGO_HOSTS` (exact or subdomain)
 */
export function validateLogoUrl(raw: unknown): LogoUrlValidationResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "not_a_string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty_url" };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, reason: "invalid_url" };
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

  if (parsed.port !== "" || /^https:\/\/[^/?#]*:\d+(?:[/?#]|$)/i.test(trimmed)) {
    return { ok: false, reason: "custom_port_not_allowed" };
  }

  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (!host || !host.includes(".")) {
    return { ok: false, reason: "invalid_host" };
  }

  if (isBlockedLogoHost(host)) {
    return { ok: false, reason: "blocked_host" };
  }

  return { ok: true, url: trimmed };
}

export type LogoDomainValidationResult =
  | { ok: true; domain: string }
  | { ok: false; reason: string };

/**
 * Validates a `domain` entry:
 * - Must be a valid hostname (no scheme, path, query, hash, port, userinfo, or whitespace)
 * - Host must not be in `BLOCKED_LOGO_HOSTS` (exact or subdomain)
 */
export function validateLogoDomain(raw: unknown): LogoDomainValidationResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "not_a_string" };
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return { ok: false, reason: "empty_domain" };
  }
  if (/\s/.test(trimmed) || /[:/?#@\\]/.test(trimmed)) {
    return { ok: false, reason: "invalid_domain" };
  }
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(trimmed)) {
    return { ok: false, reason: "invalid_domain" };
  }
  if (isBlockedLogoHost(trimmed)) {
    return { ok: false, reason: "blocked_host" };
  }
  return { ok: true, domain: trimmed };
}

export function buildFaviconLogoUrl(domain: string): string {
  return `${GOOGLE_FAVICON_URL_BASE}?domain=${domain}&sz=128`;
}

export interface RawLogoOverrideEntry {
  domain?: unknown;
  logoUrl?: unknown;
}

export type RawLogoOverridesFile = Record<string, RawLogoOverrideEntry>;

export interface ValidatedLogoOverrideEntry {
  companyKey: string;
  logoUrl: string;
}

export interface RejectedLogoOverrideEntry {
  companyKey: string;
  reason: string;
}

export interface LoadedLogoOverrides {
  available: boolean;
  byCanonicalKey: Map<string, ValidatedLogoOverrideEntry>;
  rejected: RejectedLogoOverrideEntry[];
  rejectedCount: number;
  unavailableReason?: string;
}

export function isLoadedLogoOverrides(value: unknown): value is LoadedLogoOverrides {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as LoadedLogoOverrides).byCanonicalKey instanceof Map &&
    Array.isArray((value as LoadedLogoOverrides).rejected)
  );
}

/**
 * Parses and validates an in-memory `logos/overrides.json` object.
 * - Matches company keys via `canonicalComparisonName`.
 * - Resolves explicit `logoUrl` first; otherwise builds Google S2 favicon URL from `domain`.
 * - Logs `{ event: "logoUrlRejected", companyKey, reason }` on invalid `logoUrl` or `domain`.
 */
export function parseLogoOverrides(
  raw: unknown,
  log?: (line: string) => void
): LoadedLogoOverrides {
  const byCanonicalKey = new Map<string, ValidatedLogoOverrideEntry>();
  const rejected: RejectedLogoOverrideEntry[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      available: false,
      byCanonicalKey,
      rejected,
      rejectedCount: 0,
      unavailableReason: "invalid_root_type"
    };
  }

  for (const [companyKey, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }

    const canonicalKey = canonicalLogoCompanyKey(companyKey);
    if (!canonicalKey) continue;

    const entryObj = rawEntry as Record<string, unknown>;
    const rawLogoUrl = entryObj.logoUrl;
    const rawDomain = entryObj.domain;

    const hasLogoUrl =
      rawLogoUrl !== undefined &&
      rawLogoUrl !== null &&
      !(typeof rawLogoUrl === "string" && rawLogoUrl.trim() === "");
    const hasDomain =
      rawDomain !== undefined &&
      rawDomain !== null &&
      !(typeof rawDomain === "string" && rawDomain.trim() === "");

    if (hasLogoUrl) {
      const urlCheck = validateLogoUrl(rawLogoUrl);
      if (!urlCheck.ok) {
        rejected.push({ companyKey, reason: urlCheck.reason });
        log?.(
          JSON.stringify({
            event: "logoUrlRejected",
            companyKey,
            reason: urlCheck.reason
          })
        );
        continue;
      }
      byCanonicalKey.set(canonicalKey, {
        companyKey,
        logoUrl: urlCheck.url
      });
      continue;
    }

    if (hasDomain) {
      const domainCheck = validateLogoDomain(rawDomain);
      if (!domainCheck.ok) {
        rejected.push({ companyKey, reason: domainCheck.reason });
        log?.(
          JSON.stringify({
            event: "logoUrlRejected",
            companyKey,
            reason: domainCheck.reason
          })
        );
        continue;
      }
      byCanonicalKey.set(canonicalKey, {
        companyKey,
        logoUrl: buildFaviconLogoUrl(domainCheck.domain)
      });
    }
  }

  return {
    available: true,
    byCanonicalKey,
    rejected,
    rejectedCount: rejected.length
  };
}

/**
 * Loads and validates `logos/overrides.json` from disk.
 * Never throws: if missing or invalid JSON, returns empty safely.
 */
export function loadLogoOverridesFromFile(
  filePath?: string,
  log?: (line: string) => void
): LoadedLogoOverrides {
  let resolvedPath = filePath;
  if (!resolvedPath) {
    if (fs.existsSync(DEFAULT_LOGO_OVERRIDES_PATH)) {
      resolvedPath = DEFAULT_LOGO_OVERRIDES_PATH;
    } else if (fs.existsSync(FALLBACK_REPO_ROOT_LOGO_OVERRIDES_PATH)) {
      resolvedPath = FALLBACK_REPO_ROOT_LOGO_OVERRIDES_PATH;
    } else {
      resolvedPath = DEFAULT_LOGO_OVERRIDES_PATH;
    }
  }

  if (!fs.existsSync(resolvedPath)) {
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejected: [],
      rejectedCount: 0,
      unavailableReason: "file_not_found"
    };
  }

  let contents: string;
  try {
    contents = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : "read_error";
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejected: [],
      rejectedCount: 0,
      unavailableReason: reason
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (err) {
    const reason = err instanceof Error ? `invalid_json: ${err.message}` : "invalid_json";
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejected: [],
      rejectedCount: 0,
      unavailableReason: reason
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      available: false,
      byCanonicalKey: new Map(),
      rejected: [],
      rejectedCount: 0,
      unavailableReason: "invalid_json_root"
    };
  }

  return parseLogoOverrides(parsed, log);
}

/**
 * Returns the validated logo URL string if valid per `validateLogoUrl`, or `undefined`.
 */
export function sanitizeStoredLogoUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const check = validateLogoUrl(raw);
  return check.ok ? check.url : undefined;
}

/**
 * True if an item is eligible to hold `logoUrl`:
 * - Active IPO (`!isListed(item, nowMs)`), OR
 * - Listed IPO within the 14-day recently-listed window (`0..RECENTLY_LISTED_LOGO_WINDOW_DAYS`).
 */
export function isEligibleForLogo(
  item: Pick<IpoBundleItem, "status" | "openDate" | "closeDate" | "listingDate">,
  nowMs: number = Date.now()
): boolean {
  if (!isListed(item, nowMs)) return true;
  const listingMs = parseFlexibleDateMs(item.listingDate, nowMs);
  if (listingMs === null) return false;
  const todayStart = startOfIstDayMs(nowMs);
  const daysSinceListing = Math.round((todayStart - listingMs) / DAY_MS);
  return daysSinceListing >= 0 && daysSinceListing <= RECENTLY_LISTED_LOGO_WINDOW_DAYS;
}

export interface ApplyLogoOverridesResult {
  items: IpoBundleItem[];
  appliedIds: string[];
}

/**
 * Applies `logos/overrides.json` onto bundle items while preserving carry-over:
 * - Eligible items: ONLY active IPOs and 14-day listed IPOs.
 * - Precedence: `logos/overrides.json` > existing valid `item.logoUrl` already in bundle.
 * - Never leaves invalid or out-of-window `logoUrl` on items.
 */
export function applyLogoOverridesToBundle(
  items: IpoBundleItem[],
  overrides: LoadedLogoOverrides,
  nowMs: number = Date.now()
): ApplyLogoOverridesResult {
  const appliedIds: string[] = [];

  const nextItems = items.map((item) => {
    const eligible = isEligibleForLogo(item, nowMs);
    const existingCleanLogo = eligible ? sanitizeStoredLogoUrl(item.logoUrl) : undefined;

    if (!eligible) {
      if (item.logoUrl !== undefined) {
        const next = { ...item };
        delete next.logoUrl;
        return next;
      }
      return item;
    }

    let overrideMatch: ValidatedLogoOverrideEntry | undefined;
    if (overrides.available && overrides.byCanonicalKey.size > 0) {
      const primaryKey = canonicalLogoCompanyKey(item.companyName || "");
      const fallbackKey = canonicalLogoCompanyKey(item.normalizedKey || "");
      overrideMatch =
        (primaryKey ? overrides.byCanonicalKey.get(primaryKey) : undefined) ??
        (fallbackKey ? overrides.byCanonicalKey.get(fallbackKey) : undefined);
    }

    const resolvedLogo = overrideMatch?.logoUrl ?? existingCleanLogo;

    if (overrideMatch) {
      appliedIds.push(item.id);
    }

    if (resolvedLogo) {
      if (item.logoUrl === resolvedLogo) return item;
      return { ...item, logoUrl: resolvedLogo };
    }

    if (item.logoUrl !== undefined) {
      const next = { ...item };
      delete next.logoUrl;
      return next;
    }

    return item;
  });

  return {
    items: nextItems,
    appliedIds
  };
}
