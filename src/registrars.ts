import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalComparisonName } from "./normalize.js";

export interface RegistrarEntry {
  name: string;
  aliases: readonly string[];
  portalUrl: string;
}

export const REGISTRARS: readonly RegistrarEntry[] = [
  {
    name: "Link Intime (MUFG)",
    aliases: ["link intime", "linkintime", "mufg", "in.mpms.mufg"],
    portalUrl: "https://in.mpms.mufg.com/Initial_Offer/public-issues.html"
  },
  {
    name: "KFin Technologies",
    aliases: ["kfin technologies", "kfintech", "kfin", "kosmic.kfintech", "ris.kfintech"],
    portalUrl: "https://ipostatus.kfintech.com/"
  },
  {
    name: "Bigshare Services",
    aliases: ["bigshare services", "bigshare", "bigshareonline"],
    portalUrl: "https://www.bigshareonline.com/ipo_Allotment.html"
  },
  {
    name: "Skyline Financial Services Private Limited",
    aliases: [
      "skyline financial services private limited",
      "skyline financial services",
      "skyline financial services pvt. ltd.",
      "skyline financial",
      "skylinerta"
    ],
    portalUrl: "https://www.skylinerta.com/ipo.php"
  },
  {
    name: "Maashitla Securities",
    aliases: ["maashitla securities", "maashitla"],
    portalUrl: "https://maashitla.com/allotment-status/public-issues"
  },
  {
    name: "Cameo Corporate Services Limited",
    aliases: [
      "cameo corporate services limited",
      "cameo corporate services",
      "cameo corporate",
      "cameoindia"
    ],
    portalUrl: "https://ipo.cameoindia.com/"
  },
  {
    name: "Purva Sharegistry",
    aliases: ["purva sharegistry", "purvashare"],
    portalUrl: "https://www.purvashare.com/investor-service/ipo-query"
  },
  {
    name: "MAS Services",
    aliases: ["mas services", "masserv", "mas services limited"],
    portalUrl: "https://www.masserv.com/ipoallotment.asp"
  },
  {
    name: "Integrated Registry Management Services",
    aliases: ["integrated registry", "integrated registry management"],
    portalUrl: "https://www.integratedregistry.in/RegistrarsToSTA.aspx?OD=1"
  }
];

/** Static map of Indian IPO registrars keyed by canonical registrar name. */
export const REGISTRAR_MAP: Readonly<Record<string, RegistrarEntry>> = Object.freeze(
  Object.fromEntries(REGISTRARS.map((entry) => [entry.name, entry]))
);

/** Default path to `registrars/overrides.json` at the `ipo-data-sync` repo root. */
export const DEFAULT_REGISTRAR_OVERRIDES_PATH = fileURLToPath(
  new URL("../registrars/overrides.json", import.meta.url)
);

const BLOCKED_REGISTRAR_DOMAINS: readonly string[] = [
  "chittorgarh.com",
  "investorgain.com",
  "ipowatch.in"
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledRegistrar {
  entry: RegistrarEntry;
  portalHost: string;
  aliasRegexes: RegExp[];
}

const COMPILED_REGISTRARS: readonly CompiledRegistrar[] = REGISTRARS.map((entry) => ({
  entry,
  portalHost: new URL(entry.portalUrl).hostname.toLowerCase(),
  aliasRegexes: entry.aliases.map(
    (alias) => new RegExp(`(?<!\\w)${escapeRegex(alias).replace(/\s+/g, "\\s+")}(?!\\w)`, "i")
  )
}));

function isBlockedHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!lower) return false;
  return BLOCKED_REGISTRAR_DOMAINS.some(
    (domain) => lower === domain || lower.endsWith(`.${domain}`)
  );
}

/**
 * Looks up a registrar strictly by its exact key in `REGISTRAR_MAP`.
 * Returns `null` if the key does not exist in the map.
 */
export function registrarByName(name: string | undefined | null): RegistrarEntry | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (!Object.prototype.hasOwnProperty.call(REGISTRAR_MAP, trimmed)) {
    return null;
  }
  return REGISTRAR_MAP[trimmed] ?? null;
}

/**
 * Returns true if the URL (or host string) belongs to an aggregator domain
 * that must NEVER be written as a registrar URL.
 */
export function isBlockedRegistrarUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;

  try {
    const parsed = new URL(trimmed);
    if (isBlockedHost(parsed.hostname)) {
      return true;
    }
  } catch {
    // Handle scheme-less URLs like "www.chittorgarh.com/..."
    if (
      /(?:^|[./:@])(chittorgarh\.com|investorgain\.com|ipowatch\.in)(?:$|[:/?#])/i.test(trimmed)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Detects an Indian IPO registrar from arbitrary source text using
 * case-insensitive alias matching on word boundaries.
 * Never guesses from a company name and never returns a default.
 */
export function detectRegistrar(text: string): RegistrarEntry | null {
  if (!text) return null;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return null;

  for (const compiled of COMPILED_REGISTRARS) {
    if (compiled.aliasRegexes.some((rx) => rx.test(normalized))) {
      return compiled.entry;
    }
  }
  return null;
}

/**
 * Resolves a registrar entry whose `portalUrl` host exactly equals the given URL's host.
 * Always rejects blocked aggregator domains and non-http(s) URLs.
 */
export function registrarFromUrl(url: string): RegistrarEntry | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (isBlockedHost(host)) {
    return null;
  }

  for (const compiled of COMPILED_REGISTRARS) {
    if (compiled.portalHost === host) {
      return compiled.entry;
    }
  }

  return null;
}

/**
 * Resolves a canonical registrar entry from explicit registrar name/URL fields
 * provided by a source. Blocked aggregator URLs are ignored completely.
 */
export function resolveRegistrarFromFields(
  registrarName?: string | null,
  registrarUrl?: string | null
): RegistrarEntry | null {
  const cleanUrl = registrarUrl?.trim() ?? "";
  const urlAllowed = cleanUrl.length > 0 && !isBlockedRegistrarUrl(cleanUrl);

  if (urlAllowed) {
    const byHost = registrarFromUrl(cleanUrl);
    if (byHost) return byHost;
  }

  const cleanName = registrarName?.trim() ?? "";
  if (cleanName) {
    const byName = detectRegistrar(cleanName);
    if (byName) return byName;
  }

  if (urlAllowed) {
    const byUrlAlias = detectRegistrar(cleanUrl);
    if (byUrlAlias) return byUrlAlias;
  }

  return null;
}

export interface RawRegistrarOverrideEntry {
  registrar?: unknown;
}

export type RawRegistrarOverridesFile = Record<string, RawRegistrarOverrideEntry>;

export interface UnknownRegistrarOverride {
  companyKey: string;
  value: unknown;
}

export interface LoadedRegistrarOverrides {
  /** Map from `canonicalComparisonName(companyKey)` to the validated `RegistrarEntry`. */
  byCanonicalName: Map<string, RegistrarEntry>;
  /** Entries whose `registrar` value was not a key in `REGISTRAR_MAP`. */
  unknownEntries: UnknownRegistrarOverride[];
}

export function isLoadedRegistrarOverrides(
  value: unknown
): value is LoadedRegistrarOverrides {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as LoadedRegistrarOverrides).byCanonicalName instanceof Map &&
    Array.isArray((value as LoadedRegistrarOverrides).unknownEntries)
  );
}

/**
 * Parses and validates an overrides object (from `registrars/overrides.json`).
 * - Canonicalizes EVERY override key on load using `canonicalComparisonName`.
 * - Accepts only exact keys of `REGISTRAR_MAP`; skips unknown values and logs
 *   `registrarOverrideUnknown` with the invalid value.
 */
export function parseRegistrarOverrides(
  raw: unknown,
  log?: (line: string) => void
): LoadedRegistrarOverrides {
  const byCanonicalName = new Map<string, RegistrarEntry>();
  const unknownEntries: UnknownRegistrarOverride[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { byCanonicalName, unknownEntries };
  }

  for (const [companyKey, entry] of Object.entries(raw as Record<string, unknown>)) {
    const value =
      entry && typeof entry === "object" && !Array.isArray(entry)
        ? (entry as Record<string, unknown>).registrar
        : entry;

    const matched = typeof value === "string" ? registrarByName(value) : null;
    if (!matched) {
      unknownEntries.push({ companyKey, value });
      if (log) {
        log(
          JSON.stringify({
            event: "registrarOverrideUnknown",
            companyKey,
            value: value ?? null
          })
        );
      }
      continue;
    }

    const canonicalKey = canonicalComparisonName(companyKey);
    if (canonicalKey) {
      byCanonicalName.set(canonicalKey, matched);
    }
  }

  return { byCanonicalName, unknownEntries };
}

/**
 * Loads `registrars/overrides.json` from disk and canonicalizes every key on load.
 * Missing files return an empty map without throwing.
 */
export function loadRegistrarOverridesFromFile(
  filePath: string = DEFAULT_REGISTRAR_OVERRIDES_PATH,
  log?: (line: string) => void
): LoadedRegistrarOverrides {
  if (!fs.existsSync(filePath)) {
    return { byCanonicalName: new Map(), unknownEntries: [] };
  }
  const contents = fs.readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(contents);
  return parseRegistrarOverrides(parsed, log);
}
