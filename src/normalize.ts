import type { BoardType } from "./types.js";

/**
 * STRICT legal suffixes ONLY as stop words.
 * Distinguishing words like "industries", "technologies", "solutions", "services",
 * "enterprises", "infra", "projects" are intentionally NOT stop words so
 * "Alpha Industries Ltd" and "Alpha Technologies Ltd" never merge.
 */
export const LEGAL_STOP_WORDS = new Set<string>([
  "ltd",
  "limited",
  "pvt",
  "private",
  "llp",
  "inc",
  "plc",
  "corp",
  "corporation",
  "co",
  "company"
]);

const PLACEHOLDER_EXACT = new Set<string>([
  "tba",
  "tbd",
  "na",
  "n/a",
  "nil",
  "none",
  "null",
  "unknown",
  "company name",
  "ipo name",
  "issue name",
  "issuer name",
  "company",
  "name",
  "total",
  "grand total",
  "sub total",
  "subtotal",
  "summary",
  "particulars",
  "ipo",
  "sme ipo",
  "mainboard ipo",
  "upcoming ipo",
  "live ipo",
  "recent ipo",
  "sr no",
  "s no",
  "sl no",
  "no records found",
  "no data found",
  "no data available",
  "view more",
  "load more",
  "see all",
  "click here",
  "advertisement"
]);

const WITHDRAWN_REGEX =
  /\b(withdrawn|cancelled|canceled|postponed|deferred|abandoned|lapsed|rejected)\b/i;

/** Returns true if a company name or status text indicates a withdrawn/cancelled IPO. */
export function isWithdrawnOrCancelled(
  ...texts: Array<string | null | undefined>
): boolean {
  for (const t of texts) {
    if (t && WITHDRAWN_REGEX.test(t)) return true;
  }
  return false;
}

/** Cleans HTML/source suffixes like "(NSE SME)", "IPO", "[Mainboard]" without stripping distinguishing words. */
export function cleanCompanyName(raw: string): string {
  let s = raw
    .replace(/\u00a0/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s*\((?:nse\s*sme|bse\s*sme|sme|mainboard|nse|bse|nse\s*emerge|bse\s*sme\s*ipo|ipo|upcoming|open|closed|listed)[^)]*\)/gi, "")
    .replace(/\s*\[(?:nse\s*sme|bse\s*sme|sme|mainboard|nse|bse|ipo)[^\]]*\]/gi, "")
    .replace(/\s+(?:nse\s+sme|bse\s+sme|mainboard|sme)?\s*ipo\s*(?:gmp|review|subscription|status|allotment|date|price)?$/i, "")
    .replace(/\s+(?:drhp|rhp)$/i, "")
    .replace(/\s+/g, " ")
    .trim();

  // Strip stray trailing punctuation
  s = s.replace(/[\-:|•,]+$/g, "").trim();
  return s;
}

export function isPlaceholderCompanyName(raw: string | null | undefined): boolean {
  if (!raw) return true;
  const cleaned = cleanCompanyName(raw);
  if (!cleaned || cleaned.length < 2) return true;

  const lower = cleaned.toLowerCase().replace(/[^a-z0-9/\s]+/g, " ").replace(/\s+/g, " ").trim();
  if (!lower) return true;
  if (PLACEHOLDER_EXACT.has(lower)) return true;

  // Reject pure numbers/punctuation (e.g., "123", "---", "₹45")
  const alphaCount = (cleaned.match(/[a-zA-Z]/g) ?? []).length;
  if (alphaCount < 2) return true;

  // Reject table header/footer phrases
  if (/^(company|ipo|issue)\s+name\b/i.test(lower)) return true;
  if (/^(total|grand\s+total)\b/i.test(lower)) return true;
  if (/^(no\s+records|no\s+data|showing\s+\d)/i.test(lower)) return true;

  return false;
}

/**
 * Strips InvestorGain trailing badges such as:
 * - Subscription page: "...NSE SMEGM", "...BSE SMEGM", "...SMEGM", "...IPOGM",
 *   "... NSE SME GM", "... IPO GM"
 * - GMP page: "... IPOU", "... IPOC", "... IPOO", "... IPOL", "... SMEU",
 *   "... NSE SMEO", "... BSE SME IPOU", "... IPO U"
 * Returns the cleaned companyName and inferred boardType ("SME" if badge contains SME,
 * otherwise "MAINBOARD").
 */
export function parseInvestorGainNameBadge(raw: string): {
  companyName: string;
  boardType?: BoardType;
  statusLetter?: string;
} {
  const normalized = raw
    .replace(/\u00a0/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // 1a. Concatenated or spaced SME + GM badge: e.g. "Airpro TechnologyNSE SMEGM", "Foo BSE SMEGM", "Foo SME GM"
  const smeGmBadge = normalized.match(
    /^(.+?)(?:\s+|(?<=[a-z0-9)])|(?=(?:NSE|BSE)\s*SME\s*GM$)|(?=SME\s*GM$))(?:(?:NSE|BSE)\s*)?SME(?:\s*IPO)?\s*GM$/
  );
  if (smeGmBadge && smeGmBadge[1].trim().length >= 2) {
    return {
      companyName: cleanCompanyName(smeGmBadge[1]),
      boardType: "SME"
    };
  }

  // 1b. Concatenated or spaced IPO + GM badge: e.g. "Foodlink F&B HoldingsIPOGM", "Foo IPO GM"
  const ipoGmBadge = normalized.match(
    /^(.+?)(?:\s+|(?<=[a-z0-9)])|(?=IPO\s*GM$))(?:Mainboard\s+)?IPO\s*GM$/
  );
  if (ipoGmBadge && ipoGmBadge[1].trim().length >= 2) {
    return {
      companyName: cleanCompanyName(ipoGmBadge[1]),
      boardType: "MAINBOARD"
    };
  }

  // 2a. SME badge (spaced or concatenated after lowercase/digit/paren):
  // e.g. "Foo NSE SMEU", "Foo BSE SMEO", "Foo SME IPOU", "Foo SME U", "FooNSE SME"
  const smeBadge = normalized.match(
    /^(.+?)(?:\s+|(?<=[a-z0-9)]))(?:(?:NSE|BSE)\s+)?SME(?:\s+IPO)?(?:\s*([A-Z])|\s+(?:Upcoming|Open|Close|Closed|Listed|Allotment))?$/
  );
  if (smeBadge && smeBadge[1].trim().length >= 2) {
    return {
      companyName: cleanCompanyName(smeBadge[1]),
      boardType: "SME",
      statusLetter: smeBadge[2]
    };
  }

  // 2b. Case-insensitive spaced SME badge without single-letter suffix (e.g. "Foo nse sme")
  const smeBadgeCi = normalized.match(
    /^(.+?)\s+(?:(?:nse|bse)\s+)?sme(?:\s+ipo)?$/i
  );
  if (smeBadgeCi && smeBadgeCi[1].trim().length >= 2) {
    return {
      companyName: cleanCompanyName(smeBadgeCi[1]),
      boardType: "SME"
    };
  }

  // 3. Mainboard IPO badge (spaced or concatenated after lowercase/digit/paren):
  // e.g. "Integris Medtech IPOU", "Acme Solar IPO U", "Acme Solar IPO", "Foodlink F&B HoldingsIPO"
  const ipoBadge = normalized.match(
    /^(.+?)(?:\s+|(?<=[a-z0-9)]))(?:Mainboard\s+)?IPO(?:\s*([A-Z])|\s+(?:Upcoming|Open|Close|Closed|Listed|Allotment))?$/
  );
  if (ipoBadge && ipoBadge[1].trim().length >= 2) {
    return {
      companyName: cleanCompanyName(ipoBadge[1]),
      boardType: "MAINBOARD",
      statusLetter: ipoBadge[2]
    };
  }

  return {
    companyName: cleanCompanyName(normalized),
    boardType: detectExplicitBoardType(normalized)
  };
}

/**
 * Returns "SME" or "MAINBOARD" ONLY if explicitly indicated in the text, else undefined.
 * Uses word-boundary regex so names like "Sree Cosmetics Ltd" do NOT trigger SME.
 */
export function detectExplicitBoardType(text: string): BoardType | undefined {
  const lower = text.toLowerCase();
  if (
    /\bsme\b/.test(lower) ||
    /\bnsesme\b/.test(lower) ||
    /\bbsesme\b/.test(lower) ||
    /\bemerge\b/.test(lower)
  ) {
    return "SME";
  }
  if (/\bmainboard\b/.test(lower) || /\bmain\s+board\b/.test(lower)) {
    return "MAINBOARD";
  }
  return undefined;
}

/**
 * Detects MAINBOARD vs SME using word-boundary regex so names like "Sree Cosmetics Ltd"
 * are classified as MAINBOARD.
 */
export function detectBoardType(
  companyName: string,
  contextText: string = "",
  defaultBoardType: BoardType = "MAINBOARD"
): BoardType {
  return detectExplicitBoardType(`${companyName} ${contextText}`) ?? defaultBoardType;
}

export const MAINBOARD_MAX_MIN_APP_RUPEES = 20_000;
export const SME_MIN_MIN_APP_RUPEES = 80_000;

/**
 * Infers boardType from minimum application amount = lotSize * priceHigh:
 * - lotSize <= 1 or unknown, or priceHigh <= 0 or unknown => undefined (skip check)
 * - <= 20,000 => "MAINBOARD"
 * - >= 80,000 => "SME"
 * - (20,000, 80,000) => undefined (inconclusive)
 */
export function inferBoardTypeFromMinApplication(
  lotSize: number | undefined,
  priceHigh: number | undefined
): BoardType | undefined {
  if (lotSize === undefined || !Number.isFinite(lotSize) || lotSize <= 1) {
    return undefined;
  }
  if (priceHigh === undefined || !Number.isFinite(priceHigh) || priceHigh <= 0) {
    return undefined;
  }
  const minApp = lotSize * priceHigh;
  if (minApp <= MAINBOARD_MAX_MIN_APP_RUPEES) return "MAINBOARD";
  if (minApp >= SME_MIN_MIN_APP_RUPEES) return "SME";
  return undefined;
}

/**
 * Tokenizes a company name into lowercase alphanumeric tokens, dropping ONLY legal suffixes.
 */
export function tokenizeCompanyName(raw: string): string[] {
  const cleaned = cleanCompanyName(raw)
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return [];
  return cleaned
    .split(" ")
    .filter((token) => token.length > 0 && !LEGAL_STOP_WORDS.has(token));
}

export function normalizeCompanyKey(raw: string): string {
  return tokenizeCompanyName(raw).join(" ");
}

export function makeIpoId(normalizedKey: string, boardType: BoardType): string {
  const slug = normalizedKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug}-${boardType.toLowerCase()}`;
}

/**
 * Matches two company records purely by normalized company name (ignoring boardType).
 * Used during catalog grouping so conflicting boardType labels across sources (e.g.
 * IPOWatch upcoming mislabelling a Mainboard IPO as SME) merge into ONE record and
 * resolve boardType by trust hierarchy.
 */
export function areSameCompanyName(
  a: { companyName: string; normalizedKey?: string },
  b: { companyName: string; normalizedKey?: string }
): boolean {
  const tokensA = a.normalizedKey ? a.normalizedKey.split(/\s+/).filter(Boolean) : tokenizeCompanyName(a.companyName);
  const tokensB = b.normalizedKey ? b.normalizedKey.split(/\s+/).filter(Boolean) : tokenizeCompanyName(b.companyName);

  if (tokensA.length === 0 || tokensB.length === 0) return false;

  // Exact normalized token sequence match
  if (tokensA.join(" ") === tokensB.join(" ")) return true;

  // Concatenated form match (handles e.g. "Pay tm" vs "Paytm" while keeping "alphaindustries" !== "alphatechnologies")
  if (tokensA.join("") === tokensB.join("")) return true;

  return false;
}

/**
 * Company identity matcher:
 * - Always requires the SAME boardType.
 * - Uses ONLY legal suffixes as stop words.
 * - "Alpha Industries Ltd" and "Alpha Technologies Ltd" do NOT match.
 * - "Alpha Industries Ltd" and "Alpha Industries Limited" DO match.
 */
export function areSameCompany(
  a: { companyName: string; normalizedKey?: string; boardType: BoardType },
  b: { companyName: string; normalizedKey?: string; boardType: BoardType }
): boolean {
  if (a.boardType !== b.boardType) return false;
  return areSameCompanyName(a, b);
}
