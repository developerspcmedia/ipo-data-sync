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
 * Decodes Cloudflare's `data-cfemail` hex string:
 * The first byte (2 hex chars) is the XOR key; each subsequent byte is XORed with that key.
 * Example: "2a666a1b191e" -> "L@134".
 */
export function decodeCfEmail(hex: string | null | undefined): string | null {
  if (!hex) return null;
  const cleaned = hex.trim();
  if (cleaned.length < 4 || cleaned.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(cleaned)) {
    return null;
  }
  const key = Number.parseInt(cleaned.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < cleaned.length; i += 2) {
    const byte = Number.parseInt(cleaned.slice(i, i + 2), 16);
    out += String.fromCharCode(byte ^ key);
  }
  return out;
}

/**
 * Returns true if a cleaned InvestorGain company name still contains leftover
 * badge/Cloudflare/gain artifacts ("ipo", "email", "protected", "%", or "@", case-insensitive).
 */
export function hasUncleanNameArtifacts(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.includes("ipo") ||
    lower.includes("email") ||
    lower.includes("protected") ||
    lower.includes("%") ||
    lower.includes("@")
  );
}

/**
 * Cleans InvestorGain Name cells (GMP page 331 & Subscription page 333) by repeatedly
 * stripping from the END of the string:
 *  - trailing "(±x%)" listing gain
 *  - "[email protected]" Cloudflare obfuscation token
 *  - "L@<price>" listing price token (recovering listingPrice)
 *  - badge words ("NSE SME", "BSE SME", "SME", "IPO") + trailing status code
 *    (U, O, C, CT, GM, L, LT or any 1–3 uppercase letters / status words)
 *
 * `boardType` is "SME" when the badge says SME, otherwise "MAINBOARD".
 */
export function parseInvestorGainNameBadge(raw: string): {
  companyName: string;
  boardType?: BoardType;
  statusLetter?: string;
  listingPrice?: number;
} {
  let working = raw
    .replace(/\u00a0/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  let boardType: BoardType | undefined;
  let statusLetter: string | undefined;
  let listingPrice: number | undefined;

  for (let pass = 0; pass < 10; pass++) {
    const prev = working;

    // 1. Strip trailing "(±x.xx%)" gain
    const gainStripped = working.replace(/\s*\(\s*[+-]?\d+(?:\.\d+)?\s*%\s*\)\s*$/i, "").trim();
    if (gainStripped !== working) {
      working = gainStripped;
      continue;
    }

    // 2. Strip trailing "[email protected]" token
    const cfStripped = working.replace(/\s*\[\s*email\s+protected\s*\]\s*$/i, "").trim();
    if (cfStripped !== working) {
      working = cfStripped;
      continue;
    }

    // 3. Strip trailing "L@<price>" listing price token (e.g. "L@134", "L@134.50")
    const listingPriceMatch = working.match(
      /^(.+?)\s*L\s*@\s*(?:₹|Rs\.?\s*)?(\d+(?:,\d+)*(?:\.\d+)?)\s*$/i
    );
    if (listingPriceMatch && listingPriceMatch[1].trim().length >= 2) {
      const parsedPrice = Number.parseFloat(listingPriceMatch[2].replace(/,/g, ""));
      if (Number.isFinite(parsedPrice) && parsedPrice > 0) {
        listingPrice = parsedPrice;
      }
      working = listingPriceMatch[1].trim();
      continue;
    }

    // 4. Strip trailing SME badge ("NSE SME", "BSE SME", "SME", optional "IPO") + optional 1-3 capital-letter status code
    // Handles both spaced ("Watrana Rentals NSE SME", "Antala Industries BSE SME") and concatenated ("Airpro TechnologyNSE SMEGM")
    const smeMatch = working.match(
      /^(.+?)(?:\s+|(?<=[a-z0-9)])|(?=(?:NSE|BSE)\s*SME))(?:(?:NSE|BSE)\s*)?SME(?:\s*IPO)?(?:\s*([A-Z]{1,3})|\s+(?:Upcoming|Open|Close|Closed|Listed|Allotment))?\s*$/
    );
    if (smeMatch && smeMatch[1].trim().length >= 2) {
      boardType = "SME";
      if (!statusLetter && smeMatch[2]) statusLetter = smeMatch[2];
      working = smeMatch[1].trim();
      continue;
    }

    // 4b. Case-insensitive spaced SME badge without status code (e.g. "Foo nse sme")
    const smeCiMatch = working.match(/^(.+?)\s+(?:(?:nse|bse)\s+)?sme(?:\s+ipo)?\s*$/i);
    if (smeCiMatch && smeCiMatch[1].trim().length >= 2) {
      boardType = "SME";
      working = smeCiMatch[1].trim();
      continue;
    }

    // 5. Strip trailing Mainboard "IPO" badge + optional 1-3 capital-letter status code (U, O, C, CT, GM, L, LT, etc.)
    // Handles both spaced ("Foodlink F&B Holdings IPOCT", "Acme Solar IPO U") and concatenated ("Foodlink F&B HoldingsIPOGM")
    const ipoMatch = working.match(
      /^(.+?)(?:\s+|(?<=[a-z0-9)])|(?=IPO(?:[A-Z]{1,3})?$))(?:Mainboard\s+)?IPO(?:\s*([A-Z]{1,3})|\s+(?:Upcoming|Open|Close|Closed|Listed|Allotment))?\s*$/
    );
    if (ipoMatch && ipoMatch[1].trim().length >= 2) {
      if (!boardType) boardType = "MAINBOARD";
      if (!statusLetter && ipoMatch[2]) statusLetter = ipoMatch[2];
      working = ipoMatch[1].trim();
      continue;
    }

    if (working === prev) break;
  }

  const cleaned = cleanCompanyName(working);
  const resolvedBoardType = boardType ?? detectExplicitBoardType(raw);

  return {
    companyName: cleaned,
    ...(resolvedBoardType !== undefined ? { boardType: resolvedBoardType } : {}),
    ...(statusLetter !== undefined ? { statusLetter } : {}),
    ...(listingPrice !== undefined ? { listingPrice } : {})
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
 * Tokenizes a company name into lowercase alphanumeric tokens, dropping ONLY legal suffixes
 * and parenthetical "(India)" qualifiers (e.g., "Foodlink F&B Holdings (India) Limited" ->
 * ["foodlink", "f", "b", "holdings"] so it merges with "Foodlink F&B Holdings").
 */
export function tokenizeCompanyName(raw: string): string[] {
  const cleaned = cleanCompanyName(raw)
    .replace(/\(\s*india\s*\)/gi, " ")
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

  // Optional "india" qualifier match when at least 2 distinguishing tokens remain
  // (e.g. "Foodlink F&B Holdings" vs "Foodlink F&B Holdings India Limited", without collapsing "Coal India" to "Coal")
  const noIndiaA = tokensA.filter((t) => t !== "india");
  const noIndiaB = tokensB.filter((t) => t !== "india");
  if (
    noIndiaA.length >= 2 &&
    noIndiaB.length >= 2 &&
    (noIndiaA.join(" ") === noIndiaB.join(" ") || noIndiaA.join("") === noIndiaB.join(""))
  ) {
    return true;
  }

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
