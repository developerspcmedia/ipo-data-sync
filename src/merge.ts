import { createHash } from "node:crypto";
import {
  addWorkingDaysIst,
  computeIpoStatus,
  DAY_MS,
  getSubscriptionRefreshPhase,
  isIpoListed,
  parseFlexibleDateMs,
  startOfIstDayMs
} from "./dates.js";
import {
  areSameCompany,
  areSameCompanyName,
  canonicalComparisonName,
  cleanCompanyName,
  inferBoardTypeFromMinApplication,
  isJunkCompanyName,
  isPlaceholderCompanyName,
  isWithdrawnOrCancelled,
  makeIpoId,
  normalizeCompanyKey
} from "./normalize.js";
import type {
  BoardType,
  BoardTypeConflict,
  DroppedByReason,
  FieldCoverageCounts,
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoStatus,
  ItemSourceCounts,
  MergeConflict,
  NseSubscriptionSnapshot,
  PriceBandIncompleteNotice,
  RawIpoRecord,
  RawSubscriptionRecord,
  SelectionStats,
  SmeExchange,
  SubscriptionInconsistencyNotice,
  SubscriptionScope
} from "./types.js";
import {
  isValidSubscriptionValue,
  MAX_BIDDING_WINDOW_DAYS
} from "./validation.js";

export const DEFAULT_MAX_IPOS = 20;
export const MAX_UNDATED_PRICE_BAND_IPOS = 3;
export const UPCOMING_OPEN_WINDOW_DAYS = 30;
export const AWAITING_LISTING_CLOSE_WINDOW_DAYS = 14;
export const RECENTLY_LISTED_WINDOW_DAYS = 14;
export const LAST_SEEN_MERGE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_BUNDLE_BYTES = 900 * 1024; // 900 KB strict cap
export const SUBSCRIPTION_CONFLICT_THRESHOLD = 0.10; // 10%

/**
 * Matches any legacy GMP or GMP-derived property name so it is detected and
 * stripped from every item before writing to Firestore.
 */
export const LEGACY_GMP_KEY_REGEX =
  /gmp|greymarket|graymarket|expectedgain|estimatedlist|estlist|sentiment|kostak|subjecttosauda/i;

export function hasLegacyGmpFields(items: readonly unknown[]): boolean {
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    for (const key of Object.keys(item as Record<string, unknown>)) {
      if (LEGACY_GMP_KEY_REGEX.test(key)) {
        return true;
      }
    }
  }
  return false;
}

export function stripLegacyGmpFields<T extends object>(item: T): T {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
    if (LEGACY_GMP_KEY_REGEX.test(key)) continue;
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned as T;
}

/**
 * Parses MAX_IPOS from an env/config value, falling back to DEFAULT_MAX_IPOS (20).
 */
export function parseMaxIpos(raw: string | number | undefined = process.env.MAX_IPOS): number {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_MAX_IPOS;
  }
  if (!raw || !raw.trim()) return DEFAULT_MAX_IPOS;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_IPOS;
  }
  return parsed;
}

/**
 * Extracts independent provider family from a source name so two pages on the same
 * website (e.g. chittorgarh_list + chittorgarh_upcoming) do NOT count as two
 * independent sources agreeing.
 */
export function getSourceFamily(sourceName: string): string {
  const base = sourceName.toLowerCase().split(":")[0];
  if (base.startsWith("nse")) return "nse";
  if (base.startsWith("bse")) return "bse";
  if (base.startsWith("chittorgarh")) return "chittorgarh";
  if (base.startsWith("investorgain")) return "investorgain";
  if (base.startsWith("ipowatch")) return "ipowatch";
  return base.split("_")[0] || base;
}

function isAuthoritativeSource(sourceName: string, explicitFlag?: boolean): boolean {
  if (explicitFlag) return true;
  const family = getSourceFamily(sourceName);
  return family === "nse" || family === "bse";
}

/**
 * Source priority order when resolving conflicts:
 * 1 = NSE / BSE (authoritative exchange)
 * 2 = InvestorGain
 * 3 = IPOWatch
 * 4 = Any other source
 */
export function getSourcePriority(sourceName: string, explicitAuth?: boolean): number {
  const family = getSourceFamily(sourceName);
  if (explicitAuth || family === "nse" || family === "bse") return 1;
  if (family === "investorgain") return 2;
  if (family === "ipowatch") return 3;
  return 4;
}

interface SourcedValue<T> {
  value: T;
  source: string;
  family: string;
  priority: number;
  authoritative: boolean;
}

/**
 * Accepts a valid single-source value directly.
 * When multiple sources provide values and disagree, prefers NSE > InvestorGain > IPOWatch
 * and reports the conflict via `onConflict`.
 */
function resolvePrioritizedValue<T>(
  candidates: SourcedValue<T>[],
  keyFn: (v: T) => string,
  onConflict?: (chosen: SourcedValue<T>, allDistinct: Array<{ source: string; value: string }>) => void
): T | undefined {
  if (candidates.length === 0) return undefined;

  const sorted = [...candidates].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.source.localeCompare(b.source);
  });

  const chosen = sorted[0];
  const chosenKey = keyFn(chosen.value);

  // Detect disagreements across sources
  const seenKeys = new Set<string>([chosenKey]);
  const distinctEntries: Array<{ source: string; value: string }> = [
    { source: chosen.source, value: chosenKey }
  ];

  for (let i = 1; i < sorted.length; i++) {
    const k = keyFn(sorted[i].value);
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      distinctEntries.push({ source: sorted[i].source, value: k });
    }
  }

  if (distinctEntries.length > 1 && onConflict) {
    onConflict(chosen, distinctEntries);
  }

  return chosen.value;
}

/**
 * Price band priority order when merging real bands (priceLow < priceHigh):
 * 1 = NSE / BSE
 * 2 = IPOWatch upcoming
 * 3 = InvestorGain
 * 4 = Any other source
 */
export function getPriceBandPriority(sourceName: string, explicitAuth?: boolean): number {
  const lower = sourceName.toLowerCase();
  const family = getSourceFamily(sourceName);
  if (explicitAuth || family === "nse" || family === "bse") return 1;
  if (lower === "ipowatch_upcoming" || lower.startsWith("ipowatch_upcoming:")) return 2;
  if (family === "investorgain") return 3;
  return 4;
}

/**
 * Issue size priority order (total issue size = fresh issue + OFS):
 * 1 = InvestorGain ("IPO Size")
 * 2 = IPOWatch
 * 3 = Other non-exchange sources
 * 4 = NSE / BSE (used only when no other source has one, or when larger)
 */
export function getIssueSizePriority(sourceName: string, explicitAuth?: boolean): number {
  const family = getSourceFamily(sourceName);
  if (family === "investorgain") return 1;
  if (family === "ipowatch") return 2;
  if (explicitAuth || family === "nse" || family === "bse") return 4;
  return 3;
}

interface PriceBandCandidate {
  low?: number;
  high: number;
  isRealBand: boolean;
  source: string;
  bandPriority: number;
}

interface ResolvedPriceBand {
  low?: number;
  high: number;
  isRealBand: boolean;
  source: string;
  allSources: string[];
}

/**
 * Resolves price band per Rule 2:
 * - Real bands (priceLow < priceHigh) always beat single-price values.
 * - Priority among real bands: NSE (1) > IPOWatch upcoming (2) > IPOWatch GMP (3) > InvestorGain (4) > other (5).
 * - A single-price source matching the chosen band's upper price is compatible (not a conflict).
 * - If no source has a real band, returns the single-price value (`isRealBand: false`) so caller
 *   preserves any existing real band or logs `priceBandIncomplete`.
 */
function resolvePriceBandValue(
  candidates: PriceBandCandidate[],
  onConflict?: (
    chosen: { low?: number; high: number; isRealBand: boolean; source: string },
    allDistinct: Array<{ source: string; value: string }>
  ) => void
): ResolvedPriceBand | undefined {
  if (candidates.length === 0) return undefined;

  const sortByPriority = (a: PriceBandCandidate, b: PriceBandCandidate): number => {
    if (a.bandPriority !== b.bandPriority) return a.bandPriority - b.bandPriority;
    return a.source.localeCompare(b.source);
  };

  const realBands = candidates.filter((c) => c.isRealBand && c.low !== undefined).sort(sortByPriority);
  const singlePrices = candidates.filter((c) => !c.isRealBand).sort(sortByPriority);
  const allOrdered = [...candidates].sort(sortByPriority);
  const allSources = Array.from(new Set(allOrdered.map((c) => c.source))).sort();

  const formatCandidate = (c: { low?: number; high: number; isRealBand: boolean }): string =>
    c.isRealBand && c.low !== undefined ? `${c.low}-${c.high}` : `${c.high}`;

  if (realBands.length > 0) {
    const winner = realBands[0];
    const winnerKey = formatCandidate(winner);
    const conflictCandidates: Array<{ source: string; value: string }> = [
      { source: winner.source, value: winnerKey }
    ];
    const seenKeys = new Set<string>([winnerKey]);
    let hasRealConflict = false;

    for (const c of allOrdered) {
      const isSameBand = c.isRealBand && c.low === winner.low && c.high === winner.high;
      const isCompatibleSingleHigh = !c.isRealBand && c.high === winner.high;
      if (isSameBand || isCompatibleSingleHigh) continue;

      hasRealConflict = true;
      const k = formatCandidate(c);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        conflictCandidates.push({ source: c.source, value: k });
      }
    }

    if (hasRealConflict && onConflict) {
      onConflict(winner, conflictCandidates);
    }

    return {
      low: winner.low,
      high: winner.high,
      isRealBand: true,
      source: winner.source,
      allSources
    };
  }

  const winner = singlePrices[0];
  const winnerKey = formatCandidate(winner);
  const conflictCandidates: Array<{ source: string; value: string }> = [
    { source: winner.source, value: winnerKey }
  ];
  const seenKeys = new Set<string>([winnerKey]);
  let hasRealConflict = false;

  for (const c of singlePrices) {
    if (c.high === winner.high) continue;
    hasRealConflict = true;
    const k = formatCandidate(c);
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      conflictCandidates.push({ source: c.source, value: k });
    }
  }

  if (hasRealConflict && onConflict) {
    onConflict(winner, conflictCandidates);
  }

  return {
    low: undefined,
    high: winner.high,
    isRealBand: false,
    source: winner.source,
    allSources
  };
}

/**
 * Resolves total issue size (fresh issue + OFS) per Rule 3:
 * - Priority: InvestorGain (1) > IPOWatch (2) > other (3) > NSE (4).
 * - When values differ across sources, keep the LARGER value (since NSE can omit OFS)
 *   and report the conflict in mergeConflicts.
 */
function resolveIssueSizeValue(
  candidates: SourcedValue<number>[],
  onConflict?: (
    chosen: SourcedValue<number>,
    allDistinct: Array<{ source: string; value: string }>
  ) => void
): number | undefined {
  if (candidates.length === 0) return undefined;

  const sorted = [...candidates].sort((a, b) => {
    if (Math.abs(a.value - b.value) >= 0.005) {
      return b.value - a.value; // larger total issue size wins when values differ
    }
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.source.localeCompare(b.source);
  });

  const chosen = sorted[0];
  const distinctValues: Array<{ source: string; value: string }> = [
    { source: chosen.source, value: String(chosen.value) }
  ];
  const seen = new Set<string>([String(chosen.value)]);
  let hasDisagreement = false;

  for (let i = 1; i < sorted.length; i++) {
    const c = sorted[i];
    if (Math.abs(c.value - chosen.value) >= 0.005) {
      hasDisagreement = true;
    }
    const valStr = String(c.value);
    if (!seen.has(valStr)) {
      seen.add(valStr);
      distinctValues.push({ source: c.source, value: valStr });
    }
  }

  if (hasDisagreement && onConflict) {
    onConflict(chosen, distinctValues);
  }

  return chosen.value;
}

function getBoardTypeTrustRank(rec: RawIpoRecord): number {
  const lower = rec.source.toLowerCase();
  const family = getSourceFamily(rec.source);
  const isNseOrBse = isAuthoritativeSource(rec.source, rec.isAuthoritative);

  if (rec.boardTypeConfidence === "explicit") {
    return isNseOrBse ? 10 : 15;
  }
  if (rec.boardTypeConfidence === "badge") {
    return 20;
  }
  if (rec.boardTypeConfidence === "min_app") {
    return 30;
  }
  if (rec.boardTypeConfidence === "weak_hint") {
    return 40;
  }

  // Fallback inference when boardTypeConfidence is omitted:
  // (a) explicit exchange/type from NSE (10)
  if (isNseOrBse) return 10;
  // (b) InvestorGain name badge (20)
  if (family === "investorgain") return 20;
  // (d) IPOWatch upcoming table position or other fallback = WEAK hint only (40)
  return 40;
}

/**
 * Resolves canonical boardType for a company group per Rule 1:
 *   (a) Explicit exchange/type from NSE (10) or IPOWatch GMP TYPE column (15)
 *   (b) InvestorGain name badge (20)
 *   (c) Minimum application = lotSize * priceHigh: <= 20,000 MAINBOARD, >= 80,000 SME (30)
 *   (d) IPOWatch upcoming table position / weak hint (40)
 * Check (c) overrides weak hint (d). When actual sources disagree, returns conflict metadata.
 */
function resolveBoardTypeForGroup(
  records: RawIpoRecord[],
  fallbackBoardType: BoardType,
  resolvedLot: number | undefined,
  resolvedPriceHigh: number | undefined
): {
  boardType: BoardType;
  chosenSource: string;
  sourceConflict?: Array<{ source: string; boardType: BoardType }>;
} {
  if (records.length === 0) {
    return { boardType: fallbackBoardType, chosenSource: "fallback" };
  }

  interface BoardSignal {
    boardType: BoardType;
    rank: number;
    source: string;
  }

  const signals: BoardSignal[] = records.map((rec) => ({
    boardType: rec.boardType,
    rank: getBoardTypeTrustRank(rec),
    source: rec.source
  }));

  // Check (c): minimum application = lotSize * priceHigh (overrides weak hint (d))
  let minAppBoard = inferBoardTypeFromMinApplication(resolvedLot, resolvedPriceHigh);
  if (!minAppBoard) {
    for (const rec of records) {
      const inferred = inferBoardTypeFromMinApplication(rec.lotSize, rec.priceHigh);
      if (inferred) {
        minAppBoard = inferred;
        break;
      }
    }
  }
  if (minAppBoard) {
    signals.push({
      boardType: minAppBoard,
      rank: 30,
      source: "min_application_check"
    });
  }

  signals.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.source.localeCompare(b.source);
  });

  const winner = signals[0];

  // Detect disagreement across actual source records
  const distinctBoardTypes = new Set<BoardType>(records.map((r) => r.boardType));
  if (distinctBoardTypes.size > 1) {
    const orderedSources = [...records].sort((a, b) => {
      const diff = getBoardTypeTrustRank(a) - getBoardTypeTrustRank(b);
      return diff !== 0 ? diff : a.source.localeCompare(b.source);
    });
    const seenPairs = new Set<string>();
    const sourceCandidates: Array<{ source: string; boardType: BoardType }> = [];
    for (const rec of orderedSources) {
      const key = `${rec.source}:${rec.boardType}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        sourceCandidates.push({ source: rec.source, boardType: rec.boardType });
      }
    }
    return {
      boardType: winner.boardType,
      chosenSource: winner.source,
      sourceConflict: sourceCandidates
    };
  }

  return {
    boardType: winner.boardType,
    chosenSource: winner.source
  };
}

function chooseBestCompanyName(names: Array<{ name: string; authoritative: boolean }>): string {
  const auth = names.find((n) => n.authoritative);
  if (auth) return auth.name;
  // Prefer the cleanest, longest non-all-caps company name (usually includes full legal suffix)
  return [...names]
    .sort((a, b) => {
      const aAllCaps = a.name === a.name.toUpperCase() ? 1 : 0;
      const bAllCaps = b.name === b.name.toUpperCase() ? 1 : 0;
      if (aAllCaps !== bAllCaps) return aAllCaps - bAllCaps;
      return b.name.length - a.name.length;
    })[0].name;
}

function createEmptyItem(
  companyName: string,
  normalizedKey: string,
  boardType: BoardType,
  nowMs: number
): IpoBundleItem {
  return {
    id: makeIpoId(normalizedKey, boardType),
    companyName,
    normalizedKey,
    boardType,
    status: "UPCOMING",
    openDate: "",
    closeDate: "",
    allotmentDate: "",
    listingDate: "",
    priceLow: 0,
    priceHigh: 0,
    lotSize: 0,
    issueSizeCr: 0,
    qibSubX: 0,
    bNiiSubX: 0,
    sNiiSubX: 0,
    niiSubX: 0,
    retailSubX: 0,
    employeeSubX: 0,
    totalSubX: 0,
    subUpdatedAtMs: 0,
    registrarName: "",
    registrarUrl: "",
    sources: [],
    lastSeenAtMs: nowMs
  };
}

function areDatesConsistent(
  openDate: string,
  closeDate: string,
  nowMs: number
): boolean {
  if (!openDate || !closeDate) return true;
  const openMs = parseFlexibleDateMs(openDate, nowMs);
  const closeMs = parseFlexibleDateMs(closeDate, nowMs);
  if (openMs === null || closeMs === null) return false;
  if (closeMs < openMs) return false;
  const windowDays = Math.round((closeMs - openMs) / DAY_MS);
  return windowDays <= MAX_BIDDING_WINDOW_DAYS;
}

function canMergeFromExisting(
  existing: IpoBundleItem | undefined,
  nowMs: number
): existing is IpoBundleItem {
  if (!existing) return false;
  const ts = existing.lastSeenAtMs;
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) {
    return false;
  }
  const ageMs = nowMs - ts;
  return ageMs >= -5 * 60 * 1000 && ageMs <= LAST_SEEN_MERGE_WINDOW_MS;
}

type SubscriptionFieldKey =
  | "totalSubX"
  | "qibSubX"
  | "sNiiSubX"
  | "bNiiSubX"
  | "niiSubX"
  | "retailSubX"
  | "employeeSubX";

const SUBSCRIPTION_SANITY_TOLERANCE = 0.05; // 5%

function isSameSourceOrFamily(sourceA: string, sourceB: string | undefined): boolean {
  if (!sourceB) return false;
  return sourceA === sourceB || getSourceFamily(sourceA) === getSourceFamily(sourceB);
}

function isSameStoredSource(
  candidateSource: string,
  item: Pick<IpoBundleItem, "subTotalSource" | "sources">
): boolean {
  if (item.subTotalSource) {
    return isSameSourceOrFamily(candidateSource, item.subTotalSource);
  }
  if (item.sources.length === 0) return false;
  const candFamily = getSourceFamily(candidateSource);
  const storedFamilies = new Set(item.sources.map((s) => getSourceFamily(s)));
  return storedFamilies.size === 1 && storedFamilies.has(candFamily);
}

interface SingleSourceSubscriptionSet {
  source: string;
  qibSubX: number;
  bNiiSubX: number;
  sNiiSubX: number;
  niiSubX: number;
  retailSubX: number;
  employeeSubX: number;
  totalSubX: number;
  updatedAtMs: number;
  hasExplicitTimestamp: boolean;
  changed: boolean;
}

interface StoredSubscriptionValues {
  qibSubX: number;
  bNiiSubX: number;
  sNiiSubX: number;
  niiSubX: number;
  retailSubX: number;
  employeeSubX: number;
  totalSubX: number;
  updatedAtMs: number;
}

function getRecordCategoryBounds(
  rec: RawSubscriptionRecord,
  sameSourceStored?: StoredSubscriptionValues
): { hasBounds: boolean; minCategory: number; maxCategory: number } {
  const recCats: number[] = [];
  if (rec.qibSubX !== undefined && isValidSubscriptionValue(rec.qibSubX)) {
    recCats.push(rec.qibSubX);
  }
  if (rec.niiSubX !== undefined && isValidSubscriptionValue(rec.niiSubX)) {
    recCats.push(rec.niiSubX);
  } else {
    if (rec.sNiiSubX !== undefined && isValidSubscriptionValue(rec.sNiiSubX)) {
      recCats.push(rec.sNiiSubX);
    }
    if (rec.bNiiSubX !== undefined && isValidSubscriptionValue(rec.bNiiSubX)) {
      recCats.push(rec.bNiiSubX);
    }
  }
  if (rec.retailSubX !== undefined && isValidSubscriptionValue(rec.retailSubX)) {
    recCats.push(rec.retailSubX);
  }

  if (recCats.length >= 2) {
    return {
      hasBounds: true,
      minCategory: Math.min(...recCats),
      maxCategory: Math.max(...recCats)
    };
  }

  // Only fall back to stored categories when they came from the SAME source
  if (sameSourceStored) {
    const storedCats: number[] = [];
    if (sameSourceStored.qibSubX > 0) storedCats.push(sameSourceStored.qibSubX);
    if (sameSourceStored.niiSubX > 0) {
      storedCats.push(sameSourceStored.niiSubX);
    } else {
      if (sameSourceStored.sNiiSubX > 0) storedCats.push(sameSourceStored.sNiiSubX);
      if (sameSourceStored.bNiiSubX > 0) storedCats.push(sameSourceStored.bNiiSubX);
    }
    if (sameSourceStored.retailSubX > 0) storedCats.push(sameSourceStored.retailSubX);
    if (storedCats.length >= 2) {
      return {
        hasBounds: true,
        minCategory: Math.min(...storedCats),
        maxCategory: Math.max(...storedCats)
      };
    }
  }

  return { hasBounds: false, minCategory: 0, maxCategory: 0 };
}

function passesSingleSourceSanity(
  item: Pick<IpoBundleItem, "id" | "companyName">,
  rec: RawSubscriptionRecord,
  sameSourceStored: StoredSubscriptionValues | undefined,
  allCandidatesForLog: Array<{ source: string; totalSubX: number }>,
  inconsistencies?: SubscriptionInconsistencyNotice[]
): boolean {
  if (rec.totalSubX === undefined || !isValidSubscriptionValue(rec.totalSubX)) {
    return true;
  }
  const { hasBounds, minCategory, maxCategory } = getRecordCategoryBounds(rec, sameSourceStored);
  if (!hasBounds) return true;

  const lowerBound = minCategory * (1 - SUBSCRIPTION_SANITY_TOLERANCE) - 1e-9;
  const upperBound = maxCategory * (1 + SUBSCRIPTION_SANITY_TOLERANCE) + 1e-9;
  if (rec.totalSubX >= lowerBound && rec.totalSubX <= upperBound) {
    return true;
  }

  if (inconsistencies) {
    inconsistencies.push({
      id: item.id,
      companyName: item.companyName,
      rejectedSource: rec.source,
      rejectedTotalSubX: rec.totalSubX,
      minCategory,
      maxCategory,
      candidates: allCandidatesForLog
    });
  }
  return false;
}

function hasAnyCategoryValue(rec: RawSubscriptionRecord): boolean {
  return (
    (rec.qibSubX !== undefined && isValidSubscriptionValue(rec.qibSubX)) ||
    (rec.bNiiSubX !== undefined && isValidSubscriptionValue(rec.bNiiSubX)) ||
    (rec.sNiiSubX !== undefined && isValidSubscriptionValue(rec.sNiiSubX)) ||
    (rec.niiSubX !== undefined && isValidSubscriptionValue(rec.niiSubX)) ||
    (rec.retailSubX !== undefined && isValidSubscriptionValue(rec.retailSubX)) ||
    (rec.employeeSubX !== undefined && isValidSubscriptionValue(rec.employeeSubX))
  );
}

/**
 * Builds a single-source subscription set while enforcing the cumulative non-drop rule
 * versus the stored values from the SAME source during the same bidding period.
 * Never mixes values across different sources.
 */
function buildSingleSourceSet(
  rec: RawSubscriptionRecord,
  sameSourceStored: StoredSubscriptionValues | undefined,
  nowMs: number
): SingleSourceSubscriptionSet {
  const pickMonotonic = (incoming: number | undefined, stored: number): number => {
    const valid = incoming !== undefined && isValidSubscriptionValue(incoming) ? incoming : undefined;
    if (valid === undefined) return stored;
    if (stored > 0 && valid < stored) return stored; // Cumulative rule: never drop vs stored same-source value
    if (valid === 0 && stored > 0) return stored;
    return valid;
  };

  const prevQib = sameSourceStored?.qibSubX ?? 0;
  const prevBNii = sameSourceStored?.bNiiSubX ?? 0;
  const prevSNii = sameSourceStored?.sNiiSubX ?? 0;
  const prevNii = sameSourceStored?.niiSubX ?? 0;
  const prevRetail = sameSourceStored?.retailSubX ?? 0;
  const prevEmployee = sameSourceStored?.employeeSubX ?? 0;
  const prevTotal = sameSourceStored?.totalSubX ?? 0;
  const prevUpdatedAtMs = sameSourceStored?.updatedAtMs ?? 0;

  const qibSubX = pickMonotonic(rec.qibSubX, prevQib);
  const bNiiSubX = pickMonotonic(rec.bNiiSubX, prevBNii);
  const sNiiSubX = pickMonotonic(rec.sNiiSubX, prevSNii);
  const niiSubX = pickMonotonic(rec.niiSubX, prevNii);
  const retailSubX = pickMonotonic(rec.retailSubX, prevRetail);
  const employeeSubX = pickMonotonic(rec.employeeSubX, prevEmployee);
  const totalSubX = pickMonotonic(rec.totalSubX, prevTotal);

  const changed =
    Math.abs(qibSubX - prevQib) > 1e-9 ||
    Math.abs(bNiiSubX - prevBNii) > 1e-9 ||
    Math.abs(sNiiSubX - prevSNii) > 1e-9 ||
    Math.abs(niiSubX - prevNii) > 1e-9 ||
    Math.abs(retailSubX - prevRetail) > 1e-9 ||
    Math.abs(employeeSubX - prevEmployee) > 1e-9 ||
    Math.abs(totalSubX - prevTotal) > 1e-9;

  const hasExplicitTimestamp = rec.hasExplicitTimestamp !== false;
  let updatedAtMs = prevUpdatedAtMs;
  if (hasExplicitTimestamp) {
    if (rec.subUpdatedAtMs > 0) {
      updatedAtMs =
        prevUpdatedAtMs > 0 && !changed
          ? Math.max(prevUpdatedAtMs, rec.subUpdatedAtMs)
          : rec.subUpdatedAtMs;
    } else if (changed) {
      updatedAtMs = nowMs;
    }
  } else if (changed) {
    updatedAtMs = rec.subUpdatedAtMs > 0 ? rec.subUpdatedAtMs : nowMs;
  }

  return {
    source: rec.source,
    qibSubX,
    bNiiSubX,
    sNiiSubX,
    niiSubX,
    retailSubX,
    employeeSubX,
    totalSubX,
    updatedAtMs,
    hasExplicitTimestamp,
    changed
  };
}

function differsByOverTenPercent(valA: number, valB: number): boolean {
  if (valA <= 0 || valB <= 0) return false;
  return Math.abs(valA - valB) / Math.abs(valA) > SUBSCRIPTION_CONFLICT_THRESHOLD;
}

function toStoredHeadlineValues(item: IpoBundleItem): StoredSubscriptionValues {
  return {
    qibSubX: item.qibSubX,
    bNiiSubX: item.bNiiSubX,
    sNiiSubX: item.sNiiSubX,
    niiSubX: item.niiSubX ?? 0,
    retailSubX: item.retailSubX,
    employeeSubX: item.employeeSubX,
    totalSubX: item.totalSubX,
    updatedAtMs: item.subUpdatedAtMs
  };
}

function toStoredNseSnapshotValues(
  snap: NseSubscriptionSnapshot | undefined
): StoredSubscriptionValues | undefined {
  if (!snap) return undefined;
  return {
    qibSubX: snap.qibSubX,
    bNiiSubX: snap.bNiiSubX,
    sNiiSubX: snap.sNiiSubX,
    niiSubX: snap.niiSubX,
    retailSubX: snap.retailSubX,
    employeeSubX: 0,
    totalSubX: snap.totalSubX,
    updatedAtMs: snap.updatedAtMs
  };
}

function hasAnySubscriptionMetric(set: SingleSourceSubscriptionSet): boolean {
  return (
    set.totalSubX > 0 ||
    set.qibSubX > 0 ||
    set.bNiiSubX > 0 ||
    set.sNiiSubX > 0 ||
    set.niiSubX > 0 ||
    set.retailSubX > 0 ||
    set.employeeSubX > 0
  );
}

/**
 * Merges subscription records into an IPO bundle item with ONE consistent source per IPO:
 * - Post-close lifecycle: allows one refresh on closing day after 17:30 IST, one on the next
 *   morning's first run, then freezes subscription fields so later runs never overwrite with
 *   blank or lower values.
 * - Single-source sanity check: within each source, totalSubX must lie within [minCat, maxCat]
 *   with 5% tolerance; violating records are rejected and logged in `inconsistencies`.
 * - Cumulative rule: a value must never drop versus the stored value for the same source and
 *   bidding period.
 * - Source policy (never mix fields across sources inside one record):
 *   - MAINBOARD: headline fields come ONLY from InvestorGain (combined NSE+BSE). NSE bid details
 *     are stored ONLY in `nseSubscription` with `scope: "NSE_ONLY"` and NEVER used as headline.
 *     If InvestorGain has no row, headline stays unknown/unchanged.
 *   - SME with "NSE SME" badge (`smeExchange === "NSE_SME"`): NSE data is complete. Use the NSE
 *     set as headline when its `updatedAtMs` is newer than the InvestorGain timestamp, otherwise
 *     use InvestorGain. Set `subscriptionScope: "COMPLETE"`.
 *   - SME with "BSE SME" badge (or non-NSE SME): InvestorGain only; NSE rows are ignored.
 * - Logs `merge_conflict` between sources strictly as information; never lets NSE_ONLY replace
 *   a combined Mainboard value.
 */
function mergeSubscriptionsIntoItem(
  item: IpoBundleItem,
  subRecords: RawSubscriptionRecord[],
  nowMs: number,
  conflicts?: MergeConflict[],
  inconsistencies?: SubscriptionInconsistencyNotice[],
  didRunSubscriptionRefresh: boolean = subRecords.length > 0
): IpoBundleItem {
  const refreshPhase = getSubscriptionRefreshPhase(item, nowMs);

  if (refreshPhase === "ineligible" || refreshPhase === "frozen") {
    return item;
  }

  if (subRecords.length === 0) {
    if (!didRunSubscriptionRefresh) return item;
    if (refreshPhase === "post_close_evening") {
      return { ...item, subPostCloseEveningRefreshed: true };
    }
    if (refreshPhase === "post_close_next_morning") {
      return { ...item, subNextMorningRefreshed: true, subFrozen: true };
    }
    return item;
  }

  // Resolve effective SME exchange (never let NSE overwrite an explicit BSE_SME tag)
  let smeExchange: SmeExchange | undefined = item.boardType === "SME" ? item.smeExchange : undefined;
  if (item.boardType === "SME") {
    const hasExplicitBse =
      item.smeExchange === "BSE_SME" ||
      subRecords.some(
        (r) => getSourceFamily(r.source) === "investorgain" && r.smeExchange === "BSE_SME"
      );
    if (hasExplicitBse) {
      smeExchange = "BSE_SME";
    } else if (!smeExchange) {
      const nseTag = subRecords.find((r) => r.smeExchange === "NSE_SME");
      if (nseTag) {
        smeExchange = "NSE_SME";
      }
    }
  }

  const allTotalCandidatesForLog = subRecords
    .filter((r) => r.totalSubX !== undefined && isValidSubscriptionValue(r.totalSubX))
    .map((r) => ({ source: r.source, totalSubX: r.totalSubX! }));

  const storedHeadline = toStoredHeadlineValues(item);
  const storedIsIg = isSameStoredSource("investorgain_subscription", item);
  const storedIsNse = isSameStoredSource("nse_bid_details", item);

  // Split incoming records by source family
  const rawIgRecords = subRecords.filter((r) => getSourceFamily(r.source) === "investorgain");
  const rawNseRecords = subRecords.filter(
    (r) => getSourceFamily(r.source) === "nse" || Boolean(r.isAuthoritative)
  );

  // Evaluate InvestorGain single-source candidate
  const saneIgRecords = rawIgRecords
    .filter((rec) =>
      passesSingleSourceSanity(
        item,
        rec,
        storedIsIg ? storedHeadline : undefined,
        allTotalCandidatesForLog,
        inconsistencies
      )
    )
    .sort((a, b) => {
      const aHasCats = hasAnyCategoryValue(a) ? 0 : 1;
      const bHasCats = hasAnyCategoryValue(b) ? 0 : 1;
      if (aHasCats !== bHasCats) return aHasCats - bHasCats;
      if (b.subUpdatedAtMs !== a.subUpdatedAtMs) return b.subUpdatedAtMs - a.subUpdatedAtMs;
      return (b.totalSubX ?? 0) - (a.totalSubX ?? 0);
    });
  const bestIgRec = saneIgRecords[0];
  const igSet = bestIgRec
    ? buildSingleSourceSet(bestIgRec, storedIsIg ? storedHeadline : undefined, nowMs)
    : undefined;

  // Evaluate NSE single-source candidate (ignored completely for BSE_SME / non-NSE SME)
  const allowNse =
    item.boardType === "MAINBOARD" || (item.boardType === "SME" && smeExchange === "NSE_SME");

  const nseSameSourceStored: StoredSubscriptionValues | undefined =
    item.boardType === "MAINBOARD"
      ? toStoredNseSnapshotValues(item.nseSubscription)
      : storedIsNse
        ? storedHeadline
        : undefined;

  const saneNseRecords = allowNse
    ? rawNseRecords
        .filter((rec) =>
          passesSingleSourceSanity(
            item,
            rec,
            nseSameSourceStored,
            allTotalCandidatesForLog,
            inconsistencies
          )
        )
        .sort((a, b) => {
          // Prefer nse_bid_details (rich categories + explicit updateTime) over nse_subscription
          const aBid = a.source === "nse_bid_details" ? 0 : 1;
          const bBid = b.source === "nse_bid_details" ? 0 : 1;
          if (aBid !== bBid) return aBid - bBid;
          const aHasCats = hasAnyCategoryValue(a) ? 0 : 1;
          const bHasCats = hasAnyCategoryValue(b) ? 0 : 1;
          if (aHasCats !== bHasCats) return aHasCats - bHasCats;
          if (b.subUpdatedAtMs !== a.subUpdatedAtMs) return b.subUpdatedAtMs - a.subUpdatedAtMs;
          return (b.totalSubX ?? 0) - (a.totalSubX ?? 0);
        })
    : [];
  const bestNseRec = saneNseRecords[0];
  const nseSet = bestNseRec
    ? buildSingleSourceSet(bestNseRec, nseSameSourceStored, nowMs)
    : undefined;

  // Headline output fields (default to existing stored values)
  let qibSubX = item.qibSubX;
  let bNiiSubX = item.bNiiSubX;
  let sNiiSubX = item.sNiiSubX;
  let niiSubX = item.niiSubX ?? 0;
  let retailSubX = item.retailSubX;
  let employeeSubX = item.employeeSubX;
  let totalSubX = item.totalSubX;
  let subUpdatedAtMs = item.subUpdatedAtMs;
  let subTotalSource = item.subTotalSource;
  let subscriptionScope: SubscriptionScope | undefined = item.subscriptionScope;
  let nseSubscription: NseSubscriptionSnapshot | undefined = item.nseSubscription;

  const applyHeadlineSet = (set: SingleSourceSubscriptionSet, scope: SubscriptionScope) => {
    qibSubX = set.qibSubX;
    bNiiSubX = set.bNiiSubX;
    sNiiSubX = set.sNiiSubX;
    niiSubX = set.niiSubX;
    retailSubX = set.retailSubX;
    employeeSubX = set.employeeSubX;
    totalSubX = set.totalSubX;
    subUpdatedAtMs = set.updatedAtMs;
    subTotalSource = set.source;
    subscriptionScope = scope;
  };

  if (item.boardType === "MAINBOARD") {
    // MAINBOARD: headline comes ONLY from InvestorGain (combined). Never use NSE as headline.
    if (igSet && hasAnySubscriptionMetric(igSet)) {
      applyHeadlineSet(igSet, "COMBINED");
    }

    // MAINBOARD: store NSE values ONLY in nseSubscription with scope "NSE_ONLY"
    if (nseSet && hasAnySubscriptionMetric(nseSet)) {
      nseSubscription = {
        totalSubX: nseSet.totalSubX,
        qibSubX: nseSet.qibSubX,
        bNiiSubX: nseSet.bNiiSubX,
        sNiiSubX: nseSet.sNiiSubX,
        niiSubX: nseSet.niiSubX,
        retailSubX: nseSet.retailSubX,
        updatedAtMs: nseSet.updatedAtMs,
        scope: "NSE_ONLY"
      };

      // Informational merge_conflict only when comparing against combined IG headline (>10% diff)
      const headlineTotal = igSet ? igSet.totalSubX : storedIsIg ? item.totalSubX : 0;
      const headlineSource = igSet?.source ?? item.subTotalSource ?? "investorgain_subscription";
      if (
        headlineTotal > 0 &&
        nseSet.totalSubX > 0 &&
        differsByOverTenPercent(headlineTotal, nseSet.totalSubX) &&
        conflicts
      ) {
        conflicts.push({
          id: item.id,
          companyName: item.companyName,
          field: "totalSubX",
          chosen: String(headlineTotal),
          chosenSource: headlineSource,
          candidates: [
            { source: headlineSource, value: String(headlineTotal) },
            { source: nseSet.source, value: String(nseSet.totalSubX) }
          ]
        });
      }
    }
  } else if (smeExchange === "NSE_SME") {
    // SME with "NSE SME" badge: NSE is complete. Pick ONE complete set (never mix sources).
    // Use NSE when its updatedAtMs > InvestorGain timestamp, otherwise InvestorGain.
    const hasIg = Boolean(igSet && hasAnySubscriptionMetric(igSet));
    const hasNse = Boolean(nseSet && hasAnySubscriptionMetric(nseSet));

    if (hasIg && hasNse) {
      const useNse = nseSet!.updatedAtMs > igSet!.updatedAtMs;
      const chosen = useNse ? nseSet! : igSet!;
      const other = useNse ? igSet! : nseSet!;
      applyHeadlineSet(chosen, "COMPLETE");

      if (
        chosen.totalSubX > 0 &&
        other.totalSubX > 0 &&
        differsByOverTenPercent(chosen.totalSubX, other.totalSubX) &&
        conflicts
      ) {
        conflicts.push({
          id: item.id,
          companyName: item.companyName,
          field: "totalSubX",
          chosen: String(chosen.totalSubX),
          chosenSource: chosen.source,
          candidates: [
            { source: chosen.source, value: String(chosen.totalSubX) },
            { source: other.source, value: String(other.totalSubX) }
          ]
        });
      }
    } else if (hasNse) {
      // Compare against stored InvestorGain headline timestamp if stored headline was from IG
      const storedIgTs = storedIsIg && item.totalSubX > 0 ? item.subUpdatedAtMs : -1;
      if (storedIgTs < 0 || nseSet!.updatedAtMs > storedIgTs) {
        applyHeadlineSet(nseSet!, "COMPLETE");
      } else {
        subscriptionScope = "COMPLETE";
      }
    } else if (hasIg) {
      // Compare against stored NSE headline timestamp if stored headline was from NSE
      const storedNseTs = storedIsNse && item.totalSubX > 0 ? item.subUpdatedAtMs : -1;
      if (storedNseTs < 0 || igSet!.updatedAtMs >= storedNseTs) {
        applyHeadlineSet(igSet!, "COMPLETE");
      } else {
        subscriptionScope = "COMPLETE";
      }
    }
  } else {
    // SME with "BSE SME" badge (or unspecified SME exchange): InvestorGain ONLY.
    if (igSet && hasAnySubscriptionMetric(igSet)) {
      applyHeadlineSet(igSet, "COMPLETE");
    }
  }

  const nseSymbol =
    item.nseSymbol ||
    subRecords.find((r) => r.nseSymbol && r.nseSymbol.trim().length > 0)?.nseSymbol;

  const investorgainId =
    item.investorgainId ||
    subRecords.find((r) => r.investorgainId && r.investorgainId.trim().length > 0)?.investorgainId;

  const usedSources: string[] = [];
  if (bestIgRec) usedSources.push(bestIgRec.source);
  if (bestNseRec) usedSources.push(bestNseRec.source);
  const mergedSources = Array.from(new Set([...item.sources, ...usedSources])).sort();

  const postCloseFlags: Partial<IpoBundleItem> = {};
  if (refreshPhase === "post_close_evening") {
    postCloseFlags.subPostCloseEveningRefreshed = true;
  } else if (refreshPhase === "post_close_next_morning") {
    postCloseFlags.subNextMorningRefreshed = true;
    postCloseFlags.subFrozen = true;
  }

  return {
    ...item,
    ...(smeExchange ? { smeExchange } : {}),
    ...(nseSymbol ? { nseSymbol } : {}),
    ...(investorgainId ? { investorgainId } : {}),
    qibSubX,
    bNiiSubX,
    sNiiSubX,
    niiSubX,
    retailSubX,
    employeeSubX,
    totalSubX,
    subUpdatedAtMs,
    ...(subTotalSource ? { subTotalSource } : {}),
    ...(subscriptionScope ? { subscriptionScope } : {}),
    ...(nseSubscription ? { nseSubscription } : {}),
    ...postCloseFlags,
    sources: mergedSources
  };
}

/**
 * Matches a subscription row to a catalog item by `investorgainId` first,
 * then falls back to canonical company name + `boardType` (and word-boundary prefix with shared dates).
 */
function findMatchingCatalogIndex(
  items: IpoBundleItem[],
  sub: RawSubscriptionRecord,
  cleanedName: string,
  normalizedKey: string,
  nowMs: number = Date.now()
): number {
  const subIgId = sub.investorgainId?.trim();
  if (subIgId) {
    const byIdIdx = items.findIndex((item) => item.investorgainId?.trim() === subIgId);
    if (byIdIdx >= 0) return byIdIdx;
  }
  const exactIdx = items.findIndex((item) =>
    areSameCompany(item, {
      companyName: cleanedName,
      normalizedKey,
      boardType: sub.boardType
    })
  );
  if (exactIdx >= 0) return exactIdx;

  return items.findIndex(
    (item) =>
      item.boardType === sub.boardType &&
      areCanonicalSameCompanyWithDates(
        item,
        { companyName: cleanedName, normalizedKey, closeDate: sub.closeDate },
        nowMs
      )
  );
}

/**
 * Returns true if a stored base-list item is junk that must be purged at the start of every run:
 * - companyName contains "[email", "protected", "@", or "%", or ends with "IPO", OR
 * - no openDate AND no closeDate AND (allotmentDate or listingDate is > 2 days in the past).
 */
export function isJunkStoredItem(
  item: Pick<IpoBundleItem, "companyName" | "openDate" | "closeDate" | "allotmentDate" | "listingDate">,
  nowMs: number = Date.now()
): boolean {
  if (isJunkCompanyName(item.companyName)) return true;

  const openMs = parseFlexibleDateMs(item.openDate, nowMs);
  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
  if (openMs === null && closeMs === null) {
    const today = startOfIstDayMs(nowMs);
    const allotMs = parseFlexibleDateMs(item.allotmentDate, nowMs);
    const listMs = parseFlexibleDateMs(item.listingDate, nowMs);
    if (allotMs !== null && today - allotMs > 2 * DAY_MS) return true;
    if (listMs !== null && today - listMs > 2 * DAY_MS) return true;
  }

  return false;
}

/**
 * Canonical duplicate matcher per specification:
 * - Equal canonical comparison names (lowercase, "&" -> "and", drop punctuation & parenthesised words,
 *   strip trailing legal words, singularize trailing "s"), OR
 * - One canonical name is a word-boundary prefix of the other (shorter >= 8 chars) AND
 *   they share an openDate or closeDate, or one record has no dates.
 */
export function areCanonicalSameCompanyWithDates(
  a: { companyName: string; normalizedKey?: string; openDate?: string; closeDate?: string },
  b: { companyName: string; normalizedKey?: string; openDate?: string; closeDate?: string },
  nowMs: number = Date.now()
): boolean {
  if (areSameCompanyName(a, b)) return true;

  const canA = canonicalComparisonName(a.companyName || a.normalizedKey || "");
  const canB = canonicalComparisonName(b.companyName || b.normalizedKey || "");
  if (!canA || !canB) return false;

  const [shorter, longer] = canA.length <= canB.length ? [canA, canB] : [canB, canA];
  if (shorter.length < 8) return false;
  if (!longer.startsWith(`${shorter} `)) return false;

  const openA = a.openDate ? parseFlexibleDateMs(a.openDate, nowMs) : null;
  const closeA = a.closeDate ? parseFlexibleDateMs(a.closeDate, nowMs) : null;
  const openB = b.openDate ? parseFlexibleDateMs(b.openDate, nowMs) : null;
  const closeB = b.closeDate ? parseFlexibleDateMs(b.closeDate, nowMs) : null;

  const hasDatesA = openA !== null || closeA !== null;
  const hasDatesB = openB !== null || closeB !== null;
  if (!hasDatesA || !hasDatesB) return true;
  if (openA !== null && openB !== null && openA === openB) return true;
  if (closeA !== null && closeB !== null && closeA === closeB) return true;

  return false;
}

function getRecencyMs(item: IpoBundleItem, nowMs: number): number {
  return (
    parseFlexibleDateMs(item.listingDate, nowMs) ??
    parseFlexibleDateMs(item.closeDate, nowMs) ??
    parseFlexibleDateMs(item.openDate, nowMs) ??
    0
  );
}

function computeRichnessScore(item: IpoBundleItem): number {
  let score = 0;
  if (item.openDate.trim()) score += 2;
  if (item.closeDate.trim()) score += 2;
  if (item.priceLow > 0 && item.priceHigh > item.priceLow) {
    score += 4;
  } else if (item.priceHigh > 0) {
    score += 2;
  }
  if (item.lotSize > 0) score += 2;
  if (item.issueSizeCr > 0) score += 2;
  if (item.listingPrice !== undefined && item.listingPrice > 0) score += 1;
  if (item.allotmentDate.trim()) score += 1;
  if (item.listingDate.trim()) score += 1;
  if (item.registrarName.trim()) score += 1;
  if (item.totalSubX > 0) score += 2;
  if (item.qibSubX > 0) score += 1;
  if ((item.niiSubX ?? 0) > 0) score += 1;
  if (item.retailSubX > 0) score += 1;
  if (item.nseSymbol) score += 1;
  if (item.investorgainId) score += 1;
  score += Math.min(item.sources.length, 4);
  return score;
}

function chooseLongerOfficialCompanyName(nameA: string, nameB: string): string {
  const cleanA = nameA.trim();
  const cleanB = nameB.trim();
  if (!cleanA) return cleanB;
  if (!cleanB) return cleanA;
  const aJunk = isJunkCompanyName(cleanA);
  const bJunk = isJunkCompanyName(cleanB);
  if (aJunk !== bJunk) return aJunk ? cleanB : cleanA;
  const aAllCaps = cleanA === cleanA.toUpperCase() ? 1 : 0;
  const bAllCaps = cleanB === cleanB.toUpperCase() ? 1 : 0;
  if (aAllCaps !== bAllCaps) return aAllCaps < bAllCaps ? cleanA : cleanB;
  return cleanB.length > cleanA.length ? cleanB : cleanA;
}

export function mergeDuplicateBundleItems(a: IpoBundleItem, b: IpoBundleItem): IpoBundleItem {
  // Keep id from the record with more complete data; keep longer official companyName;
  // merge field by field taking non-empty, non-zero values; union sources.
  const scoreA = computeRichnessScore(a);
  const scoreB = computeRichnessScore(b);
  const primary =
    scoreA > scoreB || (scoreA === scoreB && a.companyName.length >= b.companyName.length)
      ? a
      : b;
  const secondary = primary === a ? b : a;

  const companyName = chooseLongerOfficialCompanyName(primary.companyName, secondary.companyName);
  const primaryHasRealBand = primary.priceLow > 0 && primary.priceHigh > primary.priceLow;
  const secondaryHasRealBand = secondary.priceLow > 0 && secondary.priceHigh > secondary.priceLow;
  let priceLow: number;
  let priceHigh: number;
  let priceBandIncomplete: boolean | undefined;
  if (primaryHasRealBand) {
    priceLow = primary.priceLow;
    priceHigh = primary.priceHigh;
  } else if (secondaryHasRealBand) {
    priceLow = secondary.priceLow;
    priceHigh = secondary.priceHigh;
  } else {
    priceLow = primary.priceLow > 0 ? primary.priceLow : secondary.priceLow;
    priceHigh = primary.priceHigh > 0 ? primary.priceHigh : secondary.priceHigh;
    priceBandIncomplete =
      primary.priceBandIncomplete || secondary.priceBandIncomplete || undefined;
  }

  const resolvedListingPrice =
    primary.listingPrice !== undefined && primary.listingPrice > 0
      ? primary.listingPrice
      : secondary.listingPrice !== undefined && secondary.listingPrice > 0
        ? secondary.listingPrice
        : undefined;

  const pickHigherOrNonZero = (p: number, s: number): number => {
    if (p > 0 && s > 0) return Math.max(p, s);
    return p > 0 ? p : s;
  };

  const totalSubX = pickHigherOrNonZero(primary.totalSubX, secondary.totalSubX);
  const subTotalSource =
    totalSubX === primary.totalSubX && primary.totalSubX > 0
      ? primary.subTotalSource || secondary.subTotalSource
      : secondary.subTotalSource || primary.subTotalSource;

  const mergedSmeExchange =
    primary.boardType === "SME"
      ? primary.smeExchange || secondary.smeExchange
      : undefined;
  const mergedSubscriptionScope =
    primary.subscriptionScope || secondary.subscriptionScope;
  const mergedNseSubscription =
    primary.nseSubscription && secondary.nseSubscription
      ? secondary.nseSubscription.updatedAtMs > primary.nseSubscription.updatedAtMs
        ? secondary.nseSubscription
        : primary.nseSubscription
      : primary.nseSubscription || secondary.nseSubscription;

  const merged: IpoBundleItem = stripLegacyGmpFields({
    ...primary,
    id: primary.id,
    companyName,
    normalizedKey: primary.normalizedKey || normalizeCompanyKey(companyName),
    ...(mergedSmeExchange ? { smeExchange: mergedSmeExchange } : {}),
    openDate: primary.openDate || secondary.openDate,
    closeDate: primary.closeDate || secondary.closeDate,
    allotmentDate: primary.allotmentDate || secondary.allotmentDate,
    listingDate: primary.listingDate || secondary.listingDate,
    priceLow,
    priceHigh,
    ...(resolvedListingPrice !== undefined ? { listingPrice: resolvedListingPrice } : {}),
    lotSize: primary.lotSize > 0 ? primary.lotSize : secondary.lotSize,
    issueSizeCr:
      primary.issueSizeCr > 0 && secondary.issueSizeCr > 0
        ? Math.max(primary.issueSizeCr, secondary.issueSizeCr)
        : primary.issueSizeCr > 0
          ? primary.issueSizeCr
          : secondary.issueSizeCr,
    qibSubX: pickHigherOrNonZero(primary.qibSubX, secondary.qibSubX),
    bNiiSubX: pickHigherOrNonZero(primary.bNiiSubX, secondary.bNiiSubX),
    sNiiSubX: pickHigherOrNonZero(primary.sNiiSubX, secondary.sNiiSubX),
    niiSubX: pickHigherOrNonZero(primary.niiSubX ?? 0, secondary.niiSubX ?? 0),
    retailSubX: pickHigherOrNonZero(primary.retailSubX, secondary.retailSubX),
    employeeSubX: pickHigherOrNonZero(primary.employeeSubX, secondary.employeeSubX),
    totalSubX,
    subUpdatedAtMs: Math.max(primary.subUpdatedAtMs, secondary.subUpdatedAtMs),
    ...(subTotalSource ? { subTotalSource } : {}),
    ...(mergedSubscriptionScope ? { subscriptionScope: mergedSubscriptionScope } : {}),
    ...(mergedNseSubscription ? { nseSubscription: mergedNseSubscription } : {}),
    ...(primary.subPostCloseEveningRefreshed || secondary.subPostCloseEveningRefreshed
      ? { subPostCloseEveningRefreshed: true }
      : {}),
    ...(primary.subNextMorningRefreshed || secondary.subNextMorningRefreshed
      ? { subNextMorningRefreshed: true }
      : {}),
    ...(primary.subFrozen || secondary.subFrozen ? { subFrozen: true } : {}),
    registrarName: primary.registrarName || secondary.registrarName,
    registrarUrl: primary.registrarUrl || secondary.registrarUrl,
    ...(primary.nseSymbol || secondary.nseSymbol
      ? { nseSymbol: primary.nseSymbol || secondary.nseSymbol }
      : {}),
    ...(primary.investorgainId || secondary.investorgainId
      ? { investorgainId: primary.investorgainId || secondary.investorgainId }
      : {}),
    sources: Array.from(new Set([...primary.sources, ...secondary.sources])).sort(),
    lastSeenAtMs: Math.max(primary.lastSeenAtMs ?? 0, secondary.lastSeenAtMs ?? 0) || undefined
  });
  if (priceBandIncomplete) {
    merged.priceBandIncomplete = true;
  } else {
    delete merged.priceBandIncomplete;
  }
  if (!mergedSmeExchange) {
    delete merged.smeExchange;
  }
  return merged;
}

export function deduplicateBundleItemsWithStats(
  items: IpoBundleItem[],
  nowMs: number = Date.now()
): { items: IpoBundleItem[]; duplicatesMerged: number } {
  const deduped: IpoBundleItem[] = [];
  let duplicatesMerged = 0;

  for (const item of items) {
    const idx = deduped.findIndex((existing) => {
      if (existing.id && item.id && existing.id === item.id) return true;
      if (
        existing.investorgainId &&
        item.investorgainId &&
        existing.investorgainId.trim() === item.investorgainId.trim()
      ) {
        return true;
      }
      return areCanonicalSameCompanyWithDates(existing, item, nowMs);
    });
    if (idx >= 0) {
      deduped[idx] = mergeDuplicateBundleItems(deduped[idx], item);
      duplicatesMerged += 1;
    } else {
      deduped.push({ ...item, niiSubX: item.niiSubX ?? 0, sources: [...item.sources] });
    }
  }

  return { items: deduped, duplicatesMerged };
}

function deduplicateBundleItems(
  items: IpoBundleItem[],
  nowMs: number = Date.now()
): IpoBundleItem[] {
  return deduplicateBundleItemsWithStats(items, nowMs).items;
}

/**
 * Purges junk items and collapses canonical duplicates on the stored base list.
 * Runs at the start of EVERY run mode (catalog, subscription, all) before any other step.
 */
export function cleanAndDedupeBaseList(
  items: IpoBundleItem[],
  nowMs: number = Date.now()
): {
  cleaned: IpoBundleItem[];
  purgedIds: string[];
  junkPurged: number;
  duplicatesMerged: number;
} {
  const purgedIds: string[] = [];
  const kept: IpoBundleItem[] = [];

  for (const rawItem of items) {
    const stripped = stripLegacyGmpFields(rawItem);
    if (isJunkStoredItem(stripped, nowMs)) {
      purgedIds.push(stripped.id || stripped.companyName);
      continue;
    }
    kept.push(stripped);
  }

  const { items: cleaned, duplicatesMerged } = deduplicateBundleItemsWithStats(kept, nowMs);
  return {
    cleaned,
    purgedIds,
    junkPurged: purgedIds.length,
    duplicatesMerged
  };
}

/**
 * Pre-write invariant assertion: throws if any two items share an `id` or a canonical company name.
 */
export function assertNoDuplicatesBeforeWrite(items: IpoBundleItem[]): void {
  const seenIds = new Set<string>();
  const seenCanonicalNames = new Set<string>();

  for (const item of items) {
    if (seenIds.has(item.id)) {
      throw new Error(`Pre-write duplicate id detected: "${item.id}"`);
    }
    seenIds.add(item.id);

    const canonical = canonicalComparisonName(item.companyName || item.normalizedKey);
    if (canonical) {
      if (seenCanonicalNames.has(canonical)) {
        throw new Error(
          `Pre-write duplicate canonical name detected: "${canonical}" (id="${item.id}")`
        );
      }
      seenCanonicalNames.add(canonical);
    }
  }
}

function canonicalItemPayload(item: IpoBundleItem): string {
  return JSON.stringify({
    id: item.id,
    companyName: item.companyName,
    normalizedKey: item.normalizedKey,
    boardType: item.boardType,
    smeExchange: item.smeExchange ?? "",
    status: item.status,
    openDate: item.openDate,
    closeDate: item.closeDate,
    allotmentDate: item.allotmentDate,
    listingDate: item.listingDate,
    priceLow: item.priceLow,
    priceHigh: item.priceHigh,
    listingPrice: item.listingPrice ?? 0,
    priceBandIncomplete: Boolean(item.priceBandIncomplete),
    lotSize: item.lotSize,
    issueSizeCr: item.issueSizeCr,
    qibSubX: item.qibSubX,
    bNiiSubX: item.bNiiSubX,
    sNiiSubX: item.sNiiSubX,
    niiSubX: item.niiSubX ?? 0,
    retailSubX: item.retailSubX,
    employeeSubX: item.employeeSubX,
    totalSubX: item.totalSubX,
    subUpdatedAtMs: item.subUpdatedAtMs,
    subscriptionScope: item.subscriptionScope ?? "",
    nseSubscription: item.nseSubscription ?? null,
    subPostCloseEveningRefreshed: Boolean(item.subPostCloseEveningRefreshed),
    subNextMorningRefreshed: Boolean(item.subNextMorningRefreshed),
    subFrozen: Boolean(item.subFrozen),
    registrarName: item.registrarName,
    registrarUrl: item.registrarUrl,
    nseSymbol: item.nseSymbol ?? "",
    investorgainId: item.investorgainId ?? "",
    sources: [...item.sources].sort()
  });
}

function totalDroppedCount(droppedByReason: DroppedByReason): number {
  return (
    droppedByReason.tooOld +
    droppedByReason.tooFarFuture +
    droppedByReason.noDates +
    droppedByReason.placeholder +
    droppedByReason.withdrawn +
    droppedByReason.overCap +
    droppedByReason.overUndatedCap +
    droppedByReason.noCatalogMatch
  );
}

export function computeSelectionStats(
  selected: IpoBundleItem[],
  beforeCap: number,
  maxIpos: number,
  droppedByReason: DroppedByReason,
  sourceCounts?: ItemSourceCounts
): SelectionStats {
  const byStatus: Record<IpoStatus, number> = {
    LIVE: 0,
    PRE_APPLY: 0,
    UPCOMING: 0,
    CLOSED: 0
  };
  const byBoardType: Record<BoardType, number> = {
    MAINBOARD: 0,
    SME: 0
  };
  const fieldCoverage: FieldCoverageCounts = {
    openDate: 0,
    closeDate: 0,
    allotmentDate: 0,
    listingDate: 0,
    totalSubX: 0,
    qibSubX: 0,
    bNiiSubX: 0,
    sNiiSubX: 0,
    niiSubX: 0,
    retailSubX: 0
  };

  for (const item of selected) {
    byStatus[item.status] += 1;
    byBoardType[item.boardType] += 1;
    if (item.openDate.trim().length > 0) fieldCoverage.openDate += 1;
    if (item.closeDate.trim().length > 0) fieldCoverage.closeDate += 1;
    if (item.allotmentDate.trim().length > 0) fieldCoverage.allotmentDate += 1;
    if (item.listingDate.trim().length > 0) fieldCoverage.listingDate += 1;
    if (item.totalSubX > 0) fieldCoverage.totalSubX += 1;
    if (item.qibSubX > 0) fieldCoverage.qibSubX += 1;
    if (item.bNiiSubX > 0) fieldCoverage.bNiiSubX += 1;
    if (item.sNiiSubX > 0) fieldCoverage.sNiiSubX += 1;
    if ((item.niiSubX ?? 0) > 0) fieldCoverage.niiSubX += 1;
    if (item.retailSubX > 0) fieldCoverage.retailSubX += 1;
  }

  const droppedTotal = totalDroppedCount(droppedByReason);
  const source: ItemSourceCounts = sourceCounts
    ? { ...sourceCounts }
    : {
        newlySelected: selected.length,
        carriedOverUnchanged: 0,
        updated: 0,
        dropped: droppedTotal
      };

  return {
    maxIpos,
    beforeCap,
    afterCap: selected.length,
    byStatus,
    byBoardType,
    droppedByReason: { ...droppedByReason },
    fieldCoverage,
    source
  };
}

/**
 * Selects only currently relevant IPOs (all dates in IST) and enforces the hard cap:
 *
 * Eligible windows:
 * 1. LIVE: bidding open today.
 * 2. Awaiting allotment or listing: closeDate within last 14 days AND listingDate not yet passed.
 * 3. PRE_APPLY / UPCOMING:
 *    - openDate within the next 30 days, OR
 *    - no confirmed openDate ONLY if price band is announced (capped at max 3).
 * 4. Recently listed: listingDate within the last 14 days.
 *
 * Priority order when trimming to maxIpos (default 20):
 *   LIVE (closing soonest first)
 *   -> awaiting listing (listing soonest first)
 *   -> nearest upcoming openDate first (then max 3 undated price-band IPOs)
 *   -> recently listed (listingDate descending).
 */
export function selectRelevantIpos(
  candidates: IpoBundleItem[],
  nowMs: number = Date.now(),
  maxIpos: number = parseMaxIpos(process.env.MAX_IPOS),
  preDropped?: Partial<DroppedByReason>
): { ipos: IpoBundleItem[]; stats: SelectionStats } {
  const effectiveCap = parseMaxIpos(maxIpos);
  const droppedByReason: DroppedByReason = {
    tooOld: preDropped?.tooOld ?? 0,
    tooFarFuture: preDropped?.tooFarFuture ?? 0,
    noDates: preDropped?.noDates ?? 0,
    placeholder: preDropped?.placeholder ?? 0,
    withdrawn: preDropped?.withdrawn ?? 0,
    overCap: preDropped?.overCap ?? 0,
    overUndatedCap: preDropped?.overUndatedCap ?? 0,
    noCatalogMatch: preDropped?.noCatalogMatch ?? 0
  };

  const today = startOfIstDayMs(nowMs);
  const deduped = deduplicateBundleItems(candidates, nowMs);

  interface BucketEntry {
    item: IpoBundleItem;
    sortPrimary: number;
    sortSecondary: number;
  }

  const liveBucket: BucketEntry[] = [];
  const awaitingBucket: BucketEntry[] = [];
  const upcomingDatedBucket: BucketEntry[] = [];
  const undatedPriceBandBucket: BucketEntry[] = [];
  const recentlyListedBucket: BucketEntry[] = [];

  for (const rawItem of deduped) {
    const cleanedName = cleanCompanyName(rawItem.companyName);
    const normalizedKey = rawItem.normalizedKey || normalizeCompanyKey(cleanedName);
    if (isPlaceholderCompanyName(cleanedName) || !normalizedKey) {
      droppedByReason.placeholder += 1;
      continue;
    }
    if (isWithdrawnOrCancelled(rawItem.companyName)) {
      droppedByReason.withdrawn += 1;
      continue;
    }

    const openMs = parseFlexibleDateMs(rawItem.openDate, nowMs);
    const closeMs = parseFlexibleDateMs(rawItem.closeDate, nowMs);
    const listingMs = parseFlexibleDateMs(rawItem.listingDate, nowMs);
    const status = computeIpoStatus(rawItem, nowMs, rawItem.status);
    const item: IpoBundleItem = {
      ...rawItem,
      companyName: cleanedName,
      normalizedKey,
      id: rawItem.id || makeIpoId(normalizedKey, rawItem.boardType),
      status
    };

    const hasPriceBand = item.priceLow > 0 && item.priceHigh >= item.priceLow;
    const listed = isIpoListed(item, nowMs);

    // 1. LIVE: bidding open today (requires at least openDate or closeDate)
    if (status === "LIVE" && (openMs !== null || closeMs !== null)) {
      liveBucket.push({
        item,
        sortPrimary: closeMs ?? Number.MAX_SAFE_INTEGER,
        sortSecondary: openMs ?? Number.MAX_SAFE_INTEGER
      });
      continue;
    }

    // 2. Recently listed: listingDate (or T+3 fallback) already reached and within last 14 days
    if (listed) {
      const effectiveListingMs =
        listingMs ?? (closeMs !== null ? addWorkingDaysIst(closeMs, 3) : null);
      if (effectiveListingMs !== null) {
        const daysSinceListing = Math.round((today - effectiveListingMs) / DAY_MS);
        if (daysSinceListing >= 0 && daysSinceListing <= RECENTLY_LISTED_WINDOW_DAYS) {
          recentlyListedBucket.push({
            item: { ...item, status: "CLOSED" },
            sortPrimary: effectiveListingMs,
            sortSecondary: closeMs ?? effectiveListingMs
          });
          continue;
        }
      }
      droppedByReason.tooOld += 1;
      continue;
    }

    // 3. Awaiting allotment or listing: closeDate within last 14 days AND listingDate not yet passed
    if (closeMs !== null && today > closeMs) {
      const daysSinceClose = Math.round((today - closeMs) / DAY_MS);
      if (daysSinceClose >= 0 && daysSinceClose <= AWAITING_LISTING_CLOSE_WINDOW_DAYS) {
        const expectedListingMs = listingMs ?? addWorkingDaysIst(closeMs, 3);
        awaitingBucket.push({
          item: { ...item, status: "CLOSED" },
          sortPrimary: expectedListingMs,
          sortSecondary: closeMs
        });
        continue;
      }
      droppedByReason.tooOld += 1;
      continue;
    }

    // 4. PRE_APPLY / UPCOMING with confirmed openDate within next 30 days
    if (openMs !== null) {
      if (today < openMs) {
        const daysUntilOpen = Math.round((openMs - today) / DAY_MS);
        if (daysUntilOpen <= UPCOMING_OPEN_WINDOW_DAYS) {
          upcomingDatedBucket.push({
            item,
            sortPrimary: openMs,
            sortSecondary: closeMs ?? openMs
          });
          continue;
        }
        droppedByReason.tooFarFuture += 1;
        continue;
      }
      // openDate is in the past without a valid closeDate or listingDate
      droppedByReason.tooOld += 1;
      continue;
    }

    // 5. No confirmed openDate (and not LIVE / awaiting / listed):
    //    keep ONLY if price band is announced, capped at MAX_UNDATED_PRICE_BAND_IPOS (3)
    if (hasPriceBand) {
      undatedPriceBandBucket.push({
        item: { ...item, status: "UPCOMING" },
        sortPrimary: computeRichnessScore(item),
        sortSecondary: item.priceHigh
      });
      continue;
    }

    // DRHP/RHP-only entry with no dates and no price band
    droppedByReason.noDates += 1;
  }

  // Sort each tier strictly per priority specification
  // Tier 0: LIVE — closing soonest first (closeDate ascending)
  liveBucket.sort((a, b) => {
    if (a.sortPrimary !== b.sortPrimary) return a.sortPrimary - b.sortPrimary;
    if (a.sortSecondary !== b.sortSecondary) return a.sortSecondary - b.sortSecondary;
    return a.item.id.localeCompare(b.item.id);
  });

  // Tier 1: Awaiting listing — soonest expected listingDate ascending
  awaitingBucket.sort((a, b) => {
    if (a.sortPrimary !== b.sortPrimary) return a.sortPrimary - b.sortPrimary;
    if (a.sortSecondary !== b.sortSecondary) return b.sortSecondary - a.sortSecondary;
    return a.item.id.localeCompare(b.item.id);
  });

  // Tier 2: Upcoming/Pre-Apply (dated) — nearest upcoming openDate ascending
  upcomingDatedBucket.sort((a, b) => {
    if (a.sortPrimary !== b.sortPrimary) return a.sortPrimary - b.sortPrimary;
    if (a.sortSecondary !== b.sortSecondary) return a.sortSecondary - b.sortSecondary;
    return a.item.id.localeCompare(b.item.id);
  });

  // Tier 3: Undated with price band — richest first, hard-capped at 3
  undatedPriceBandBucket.sort((a, b) => {
    if (a.sortPrimary !== b.sortPrimary) return b.sortPrimary - a.sortPrimary;
    if (a.sortSecondary !== b.sortSecondary) return b.sortSecondary - a.sortSecondary;
    return a.item.id.localeCompare(b.item.id);
  });
  const keptUndated = undatedPriceBandBucket.slice(0, MAX_UNDATED_PRICE_BAND_IPOS);
  const droppedUndated = Math.max(0, undatedPriceBandBucket.length - keptUndated.length);

  // Tier 4: Recently listed — listingDate descending (newest listed first)
  recentlyListedBucket.sort((a, b) => {
    if (a.sortPrimary !== b.sortPrimary) return b.sortPrimary - a.sortPrimary;
    if (a.sortSecondary !== b.sortSecondary) return b.sortSecondary - a.sortSecondary;
    return a.item.id.localeCompare(b.item.id);
  });

  const beforeCap =
    liveBucket.length +
    awaitingBucket.length +
    upcomingDatedBucket.length +
    undatedPriceBandBucket.length +
    recentlyListedBucket.length;

  const prioritized: IpoBundleItem[] = [
    ...liveBucket.map((e) => e.item),
    ...awaitingBucket.map((e) => e.item),
    ...upcomingDatedBucket.map((e) => e.item),
    ...keptUndated.map((e) => e.item),
    ...recentlyListedBucket.map((e) => e.item)
  ];

  const selected = prioritized.slice(0, effectiveCap);
  const droppedByMaxCap = Math.max(0, prioritized.length - selected.length);
  droppedByReason.overUndatedCap += droppedUndated;
  droppedByReason.overCap += droppedByMaxCap;

  const stats = computeSelectionStats(selected, beforeCap, effectiveCap, droppedByReason);
  return { ipos: selected, stats };
}

/**
 * Incremental patch pipeline for non-catalog runs (runCatalog === false, i.e. subscription-only runs):
 * - Starts from the existing stored ipos base list untouched (with any legacy GMP fields stripped).
 * - Matches freshly scraped subscription rows to EXISTING base items by normalized
 *   company name + boardType.
 * - Updates ONLY subscription fields on matched items, keeping dates, status, price band,
 *   lot size, registrar, etc. completely untouched.
 * - Drops unmatched rows under droppedByReason.noCatalogMatch (never adds incomplete items).
 * - NEVER re-runs noDates / tooOld / tooFarFuture / overCap selection filters on existing items.
 */
export function patchCatalogWithIncrementalUpdates(
  baseItems: IpoBundleItem[],
  newSubRecords: RawSubscriptionRecord[],
  nowMs: number = Date.now(),
  maxIpos: number = parseMaxIpos(process.env.MAX_IPOS),
  didRunSubscriptionRefresh: boolean = true
): {
  ipos: IpoBundleItem[];
  stats: SelectionStats;
  conflicts: MergeConflict[];
  boardTypeConflicts: BoardTypeConflict[];
  priceBandIncomplete: PriceBandIncompleteNotice[];
  subscriptionInconsistencies: SubscriptionInconsistencyNotice[];
  subscriptionRowsMatched: number;
  duplicatesMerged: number;
} {
  const effectiveCap = parseMaxIpos(maxIpos);
  const droppedByReason: DroppedByReason = {
    tooOld: 0,
    tooFarFuture: 0,
    noDates: 0,
    placeholder: 0,
    withdrawn: 0,
    overCap: 0,
    overUndatedCap: 0,
    noCatalogMatch: 0
  };
  const conflicts: MergeConflict[] = [];
  const subscriptionInconsistencies: SubscriptionInconsistencyNotice[] = [];
  let subscriptionRowsMatched = 0;

  const { items: workingList, duplicatesMerged } = deduplicateBundleItemsWithStats(
    baseItems.map((item) =>
      stripLegacyGmpFields({
        ...item,
        niiSubX: item.niiSubX ?? 0,
        sources: [...item.sources]
      })
    ),
    nowMs
  );

  const matchedSubByIndex = new Map<number, RawSubscriptionRecord[]>();

  for (const sub of newSubRecords) {
    const cleanedName = cleanCompanyName(sub.companyName);
    const normalizedKey = normalizeCompanyKey(cleanedName);
    if (
      isPlaceholderCompanyName(sub.companyName) ||
      isPlaceholderCompanyName(cleanedName) ||
      !normalizedKey
    ) {
      droppedByReason.placeholder += 1;
      continue;
    }

    const idx = findMatchingCatalogIndex(workingList, sub, cleanedName, normalizedKey, nowMs);
    if (idx < 0) {
      droppedByReason.noCatalogMatch += 1;
      continue;
    }

    subscriptionRowsMatched += 1;
    const bucket = matchedSubByIndex.get(idx);
    if (bucket) {
      bucket.push(sub);
    } else {
      matchedSubByIndex.set(idx, [sub]);
    }
  }

  let updatedCount = 0;
  let carriedOverUnchangedCount = 0;

  const resultItems: IpoBundleItem[] = workingList.map((original, idx) => {
    let candidate: IpoBundleItem = {
      ...original,
      sources: [...original.sources]
    };

    const subRecs = matchedSubByIndex.get(idx) ?? [];
    if (subRecs.length > 0 || didRunSubscriptionRefresh) {
      candidate = mergeSubscriptionsIntoItem(
        candidate,
        subRecs,
        nowMs,
        conflicts,
        subscriptionInconsistencies,
        didRunSubscriptionRefresh
      );
    }

    const changed = canonicalItemPayload(candidate) !== canonicalItemPayload(original);
    if (changed) {
      updatedCount += 1;
      candidate.lastSeenAtMs = nowMs;
      return stripLegacyGmpFields(candidate);
    }

    carriedOverUnchangedCount += 1;
    return stripLegacyGmpFields(original);
  });

  const sourceCounts: ItemSourceCounts = {
    newlySelected: 0,
    carriedOverUnchanged: carriedOverUnchangedCount,
    updated: updatedCount,
    dropped: totalDroppedCount(droppedByReason)
  };

  const stats = computeSelectionStats(
    resultItems,
    resultItems.length,
    effectiveCap,
    droppedByReason,
    sourceCounts
  );
  return {
    ipos: resultItems,
    stats,
    conflicts,
    boardTypeConflicts: [],
    priceBandIncomplete: [],
    subscriptionInconsistencies,
    subscriptionRowsMatched,
    duplicatesMerged
  };
}

/**
 * Ensures the serialized Firestore bundle JSON stays strictly under maxBytes (default 900 KB)
 * by dropping the oldest listed IPOs first.
 */
export function trimBundleToByteLimit(
  docWithoutUpdatedAt: Omit<IpoLiveBundleDoc, "updatedAt">,
  nowMs: number = Date.now(),
  maxBytes: number = MAX_BUNDLE_BYTES
): Omit<IpoLiveBundleDoc, "updatedAt"> {
  const measure = (ipos: IpoBundleItem[]): number =>
    Buffer.byteLength(
      JSON.stringify({
        ...docWithoutUpdatedAt,
        updatedAt: "2026-01-01T00:00:00.000Z",
        ipos
      }),
      "utf8"
    );

  let ipos = [...docWithoutUpdatedAt.ipos];
  if (measure(ipos) <= maxBytes) {
    return { ...docWithoutUpdatedAt, ipos };
  }

  // Build ordered list of listed item IDs from oldest to newest
  const listedOldestFirst = ipos
    .filter((item) => isIpoListed(item, nowMs))
    .sort((a, b) => {
      const diff = getRecencyMs(a, nowMs) - getRecencyMs(b, nowMs);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    })
    .map((item) => item.id);

  for (const dropId of listedOldestFirst) {
    ipos = ipos.filter((item) => item.id !== dropId);
    if (measure(ipos) <= maxBytes) {
      break;
    }
  }

  return { ...docWithoutUpdatedAt, ipos };
}

/**
 * Final write-step normalization:
 * 1. Strips any legacy GMP or GMP-derived fields so they are never written to Firestore.
 * 2. If `priceLow` is still unknown (`<= 0`) while `priceHigh > 0`, sets `priceLow = priceHigh`
 *    and marks `priceBandIncomplete: true`. Merge logic itself never copies `priceHigh` into `priceLow`.
 */
export function finalizePriceBandItemForWrite(item: IpoBundleItem): IpoBundleItem {
  const clean = stripLegacyGmpFields(item);
  if (clean.priceHigh > 0 && clean.priceLow <= 0) {
    return {
      ...clean,
      priceLow: clean.priceHigh,
      priceBandIncomplete: true
    };
  }
  return clean;
}

export function finalizePriceBandsForWrite(ipos: IpoBundleItem[]): IpoBundleItem[] {
  return ipos.map(finalizePriceBandItemForWrite);
}

/**
 * Computes a stable SHA-256 hash of the canonicalized ipos array to skip no-op Firestore writes.
 * Intentionally excludes lastSeenAtMs so unchanged runs do not cause spurious writes every cycle.
 */
export function computeIposHash(ipos: IpoBundleItem[]): string {
  const canonical = [...ipos]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => ({
      id: item.id,
      companyName: item.companyName,
      normalizedKey: item.normalizedKey,
      boardType: item.boardType,
      smeExchange: item.smeExchange ?? "",
      status: item.status,
      openDate: item.openDate,
      closeDate: item.closeDate,
      allotmentDate: item.allotmentDate,
      listingDate: item.listingDate,
      priceLow: item.priceLow,
      priceHigh: item.priceHigh,
      listingPrice: item.listingPrice ?? 0,
      priceBandIncomplete: Boolean(item.priceBandIncomplete),
      lotSize: item.lotSize,
      issueSizeCr: item.issueSizeCr,
      qibSubX: item.qibSubX,
      bNiiSubX: item.bNiiSubX,
      sNiiSubX: item.sNiiSubX,
      niiSubX: item.niiSubX ?? 0,
      retailSubX: item.retailSubX,
      employeeSubX: item.employeeSubX,
      totalSubX: item.totalSubX,
      subUpdatedAtMs: item.subUpdatedAtMs,
      subscriptionScope: item.subscriptionScope ?? "",
      nseSubscription: item.nseSubscription ?? null,
      subPostCloseEveningRefreshed: Boolean(item.subPostCloseEveningRefreshed),
      subNextMorningRefreshed: Boolean(item.subNextMorningRefreshed),
      subFrozen: Boolean(item.subFrozen),
      registrarName: item.registrarName,
      registrarUrl: item.registrarUrl,
      nseSymbol: item.nseSymbol ?? "",
      investorgainId: item.investorgainId ?? "",
      sources: [...item.sources].sort()
    }));

  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Full catalog merge & selection pipeline (used when runCatalog === true):
 * 1. Builds candidates strictly from newly scraped records — NEVER appends or carries forward old array items.
 * 2. Deduplicates companies across sources by normalized name and boardType (areSameCompany).
 * 3. Drops placeholders and withdrawn/cancelled IPOs early and tracks drop counts.
 * 4. Allows per-field fallback from existingItems ONLY for items present in the new selection
 *    whose old item was lastSeenAtMs within the last 24 hours.
 * 5. Applies GMP recency / >30% median rule, accepts valid single-source dates/fields with
 *    NSE > InvestorGain > IPOWatch conflict priority (and conflict logging), and subscription updates.
 * 6. Filters to strict IST relevance windows and caps at maxIpos (default 20) in priority order.
 * 7. Tracks item source counts: newlySelected, carriedOverUnchanged, updated, and dropped.
 */
export function mergeIpoCatalogWithStats(
  existingItems: IpoBundleItem[],
  newIpoRecords: RawIpoRecord[],
  newSubRecords: RawSubscriptionRecord[],
  nowMs: number = Date.now(),
  maxIpos: number = parseMaxIpos(process.env.MAX_IPOS),
  didRunSubscriptionRefresh: boolean = newSubRecords.length > 0
): {
  ipos: IpoBundleItem[];
  stats: SelectionStats;
  conflicts: MergeConflict[];
  boardTypeConflicts: BoardTypeConflict[];
  priceBandIncomplete: PriceBandIncompleteNotice[];
  subscriptionInconsistencies: SubscriptionInconsistencyNotice[];
  subscriptionRowsMatched: number;
  duplicatesMerged: number;
} {
  interface CompanyGroup {
    normalizedKey: string;
    representativeName: string;
    fallbackBoardType: BoardType;
    records: RawIpoRecord[];
    hasWithdrawn: boolean;
  }

  const preDropped: Partial<DroppedByReason> = {
    placeholder: 0,
    withdrawn: 0
  };

  const groups: CompanyGroup[] = [];

  // Group strictly by canonical company name (plus word-boundary prefix with shared dates)
  // so conflicting boardType labels or naming variants merge into ONE company group.
  for (const rec of newIpoRecords) {
    const cleanedName = cleanCompanyName(rec.companyName);
    const normalizedKey = normalizeCompanyKey(cleanedName);
    if (isPlaceholderCompanyName(rec.companyName) || isPlaceholderCompanyName(cleanedName) || !normalizedKey) {
      preDropped.placeholder = (preDropped.placeholder ?? 0) + 1;
      continue;
    }

    const withdrawn = Boolean(rec.isWithdrawn) || isWithdrawnOrCancelled(rec.companyName);

    const recIgId = rec.investorgainId?.trim();
    const existingGroup = groups.find((g) => {
      if (recIgId && g.records.some((r) => r.investorgainId?.trim() === recIgId)) {
        return true;
      }
      const groupOpen = g.records.find((r) => r.openDate)?.openDate;
      const groupClose = g.records.find((r) => r.closeDate)?.closeDate;
      return areCanonicalSameCompanyWithDates(
        {
          companyName: cleanedName,
          normalizedKey,
          openDate: rec.openDate,
          closeDate: rec.closeDate
        },
        {
          companyName: g.representativeName,
          normalizedKey: g.normalizedKey,
          openDate: groupOpen,
          closeDate: groupClose
        },
        nowMs
      );
    });
    if (existingGroup) {
      existingGroup.records.push({ ...rec, companyName: cleanedName });
      if (cleanedName.length > existingGroup.representativeName.length) {
        existingGroup.representativeName = cleanedName;
      }
      if (withdrawn) existingGroup.hasWithdrawn = true;
    } else {
      groups.push({
        normalizedKey,
        representativeName: cleanedName,
        fallbackBoardType: rec.boardType,
        records: [{ ...rec, companyName: cleanedName }],
        hasWithdrawn: withdrawn
      });
    }
  }

  // Subscription-only direct call fallback
  if (groups.length === 0 && newSubRecords.length > 0) {
    for (const sub of newSubRecords) {
      const cleanedName = cleanCompanyName(sub.companyName);
      const normalizedKey = normalizeCompanyKey(cleanedName);
      if (isPlaceholderCompanyName(sub.companyName) || isPlaceholderCompanyName(cleanedName) || !normalizedKey) {
        preDropped.placeholder = (preDropped.placeholder ?? 0) + 1;
        continue;
      }
      if (isWithdrawnOrCancelled(sub.companyName)) {
        preDropped.withdrawn = (preDropped.withdrawn ?? 0) + 1;
        continue;
      }
      const exists = groups.some((g) =>
        areCanonicalSameCompanyWithDates(
          { companyName: cleanedName, normalizedKey, closeDate: sub.closeDate },
          { companyName: g.representativeName, normalizedKey: g.normalizedKey },
          nowMs
        )
      );
      if (!exists) {
        groups.push({
          normalizedKey,
          representativeName: cleanedName,
          fallbackBoardType: sub.boardType,
          records: [],
          hasWithdrawn: false
        });
      }
    }
  }

  const candidateItems: IpoBundleItem[] = [];
  const conflicts: MergeConflict[] = [];
  const boardTypeConflicts: BoardTypeConflict[] = [];
  const priceBandIncomplete: PriceBandIncompleteNotice[] = [];
  const subscriptionInconsistencies: SubscriptionInconsistencyNotice[] = [];

  for (const group of groups) {
    if (group.hasWithdrawn) {
      preDropped.withdrawn = (preDropped.withdrawn ?? 0) + 1;
      continue;
    }

    // 1) Collect field candidates from fresh records
    const openCandidates: SourcedValue<string>[] = [];
    const closeCandidates: SourcedValue<string>[] = [];
    const allotCandidates: SourcedValue<string>[] = [];
    const listCandidates: SourcedValue<string>[] = [];
    const priceCandidates: PriceBandCandidate[] = [];
    const listingPriceCandidates: SourcedValue<number>[] = [];
    const lotCandidates: SourcedValue<number>[] = [];
    const issueSizeCandidates: SourcedValue<number>[] = [];

    for (const r of group.records) {
      const family = getSourceFamily(r.source);
      const authoritative = isAuthoritativeSource(r.source, r.isAuthoritative);
      const priority = getSourcePriority(r.source, r.isAuthoritative);

      if (r.openDate && parseFlexibleDateMs(r.openDate, nowMs) !== null) {
        openCandidates.push({ value: r.openDate, source: r.source, family, priority, authoritative });
      }
      if (r.closeDate && parseFlexibleDateMs(r.closeDate, nowMs) !== null) {
        closeCandidates.push({ value: r.closeDate, source: r.source, family, priority, authoritative });
      }
      if (r.allotmentDate && parseFlexibleDateMs(r.allotmentDate, nowMs) !== null) {
        allotCandidates.push({ value: r.allotmentDate, source: r.source, family, priority, authoritative });
      }
      if (r.listingDate && parseFlexibleDateMs(r.listingDate, nowMs) !== null) {
        listCandidates.push({ value: r.listingDate, source: r.source, family, priority, authoritative });
      }

      // Price band candidate:
      // - Real band: priceLow > 0 && priceHigh > priceLow
      // - Single price: priceHigh > 0 with priceLow undefined or priceLow === priceHigh
      if (r.priceHigh !== undefined && r.priceHigh > 0) {
        const isRealBand =
          r.priceLow !== undefined && r.priceLow > 0 && r.priceHigh > r.priceLow;
        priceCandidates.push({
          low: isRealBand ? r.priceLow : undefined,
          high: r.priceHigh,
          isRealBand,
          source: r.source,
          bandPriority: getPriceBandPriority(r.source, r.isAuthoritative)
        });
      }

      if (r.listingPrice !== undefined && r.listingPrice > 0) {
        listingPriceCandidates.push({
          value: r.listingPrice,
          source: r.source,
          family,
          priority,
          authoritative
        });
      }

      if (r.lotSize !== undefined && r.lotSize > 0) {
        lotCandidates.push({ value: r.lotSize, source: r.source, family, priority, authoritative });
      }

      if (r.issueSizeCr !== undefined && r.issueSizeCr > 0) {
        issueSizeCandidates.push({
          value: r.issueSizeCr,
          source: r.source,
          family,
          priority: getIssueSizePriority(r.source, r.isAuthoritative),
          authoritative
        });
      }
    }

    // Resolve price & lot first so check (c) minimum application (lotSize * priceHigh) is available
    const pendingConflicts: Array<Omit<MergeConflict, "id" | "companyName">> = [];
    const queueConflict = (
      field: MergeConflict["field"],
      chosenValue: string,
      chosenSource: string,
      allDistinct: Array<{ source: string; value: string }>
    ): void => {
      pendingConflicts.push({
        field,
        chosen: chosenValue,
        chosenSource,
        candidates: allDistinct
      });
    };

    const resolvedOpen = resolvePrioritizedValue(openCandidates, (v) => v, (chosen, all) =>
      queueConflict("openDate", chosen.value, chosen.source, all)
    );
    const resolvedClose = resolvePrioritizedValue(closeCandidates, (v) => v, (chosen, all) =>
      queueConflict("closeDate", chosen.value, chosen.source, all)
    );
    const resolvedAllot = resolvePrioritizedValue(allotCandidates, (v) => v, (chosen, all) =>
      queueConflict("allotmentDate", chosen.value, chosen.source, all)
    );
    const resolvedListing = resolvePrioritizedValue(listCandidates, (v) => v, (chosen, all) =>
      queueConflict("listingDate", chosen.value, chosen.source, all)
    );
    const resolvedPrice = resolvePriceBandValue(priceCandidates, (chosen, all) =>
      queueConflict(
        "priceBand",
        chosen.isRealBand && chosen.low !== undefined
          ? `${chosen.low}-${chosen.high}`
          : `${chosen.high}`,
        chosen.source,
        all
      )
    );
    const resolvedLot = resolvePrioritizedValue(lotCandidates, (v) => String(v), (chosen, all) =>
      queueConflict("lotSize", String(chosen.value), chosen.source, all)
    );
    const resolvedListingPrice = resolvePrioritizedValue(
      listingPriceCandidates,
      (v) => String(v)
    );
    const resolvedIssueSize = resolveIssueSizeValue(issueSizeCandidates, (chosen, all) =>
      queueConflict("issueSizeCr", String(chosen.value), chosen.source, all)
    );

    // 2) Resolve boardType using strict trust order: (a) NSE > (b) IG badge > (c) min app > (d) weak hint
    const boardResolution = resolveBoardTypeForGroup(
      group.records,
      group.fallbackBoardType,
      resolvedLot,
      resolvedPrice?.high
    );
    const resolvedBoardType = boardResolution.boardType;

    // 3) Match existing stored item (prefer investorgainId, then exact name+boardType, fallback to name-only)
    const groupIgId = group.records
      .find((r) => r.investorgainId && r.investorgainId.trim().length > 0)
      ?.investorgainId?.trim();
    const matchedExisting =
      (groupIgId
        ? existingItems.find((item) => item.investorgainId?.trim() === groupIgId)
        : undefined) ??
      existingItems.find((item) =>
        areSameCompany(item, {
          companyName: group.representativeName,
          normalizedKey: group.normalizedKey,
          boardType: resolvedBoardType
        })
      ) ??
      existingItems.find((item) =>
        areCanonicalSameCompanyWithDates(
          item,
          {
            companyName: group.representativeName,
            normalizedKey: group.normalizedKey,
            openDate: resolvedOpen,
            closeDate: resolvedClose
          },
          nowMs
        )
      );

    // Per-field fallback from existing item is allowed ONLY if lastSeenAtMs is within 24 hours
    const freshExisting = canMergeFromExisting(matchedExisting, nowMs)
      ? matchedExisting
      : undefined;

    const baseName =
      group.records.length > 0
        ? chooseBestCompanyName(
            group.records.map((r) => ({
              name: r.companyName,
              authoritative: isAuthoritativeSource(r.source, r.isAuthoritative)
            }))
          )
        : freshExisting?.companyName ??
          cleanCompanyName(
            newSubRecords.find((s) =>
              areSameCompanyName(
                { companyName: s.companyName },
                { companyName: group.normalizedKey, normalizedKey: group.normalizedKey }
              )
            )?.companyName ?? group.normalizedKey
          );

    const targetId = makeIpoId(group.normalizedKey, resolvedBoardType);
    const target: IpoBundleItem = freshExisting
      ? stripLegacyGmpFields({
          ...freshExisting,
          id: targetId,
          boardType: resolvedBoardType,
          normalizedKey: group.normalizedKey,
          niiSubX: freshExisting.niiSubX ?? 0,
          sources: [...freshExisting.sources],
          lastSeenAtMs: nowMs
        })
      : createEmptyItem(baseName, group.normalizedKey, resolvedBoardType, nowMs);

    // Upgrade display name if an authoritative source provides a better one
    if (freshExisting && group.records.length > 0) {
      const authName = group.records.find((r) =>
        isAuthoritativeSource(r.source, r.isAuthoritative)
      )?.companyName;
      if (authName) {
        target.companyName = authName;
      }
    }

    // Flush boardType conflict (Rule 1) and other queued merge conflicts
    if (boardResolution.sourceConflict) {
      boardTypeConflicts.push({
        id: target.id,
        companyName: target.companyName,
        chosen: resolvedBoardType,
        chosenSource: boardResolution.chosenSource,
        candidates: boardResolution.sourceConflict
      });
      conflicts.push({
        id: target.id,
        companyName: target.companyName,
        field: "boardType",
        chosen: resolvedBoardType,
        chosenSource: boardResolution.chosenSource,
        candidates: boardResolution.sourceConflict.map((c) => ({
          source: c.source,
          value: c.boardType
        }))
      });
    }

    for (const pending of pendingConflicts) {
      conflicts.push({
        id: target.id,
        companyName: target.companyName,
        ...pending
      });
    }

    // 4) Apply resolved values (Rule 4: stored stale values MUST NOT block corrections;
    //    keep stored values ONLY when fresh sources gave empty/zero)
    if (resolvedOpen && resolvedClose) {
      if (areDatesConsistent(resolvedOpen, resolvedClose, nowMs)) {
        target.openDate = resolvedOpen;
        target.closeDate = resolvedClose;
      }
    } else if (resolvedOpen) {
      target.openDate = resolvedOpen;
      if (target.closeDate && !areDatesConsistent(resolvedOpen, target.closeDate, nowMs)) {
        target.closeDate = "";
      }
    } else if (resolvedClose) {
      target.closeDate = resolvedClose;
      if (target.openDate && !areDatesConsistent(target.openDate, resolvedClose, nowMs)) {
        target.openDate = "";
      }
    }

    if (resolvedAllot) {
      target.allotmentDate = resolvedAllot;
    }

    if (resolvedListing) {
      target.listingDate = resolvedListing;
    }

    // Apply resolved price band (Rule 2 & Rule 4):
    // - Real band (priceLow < priceHigh) ALWAYS overwrites stored values (including stale single priceLow).
    // - Single-price NEVER replaces a real band.
    // - During merge, keep priceLow = 0 (unknown) and mark priceBandIncomplete = true;
    //   ONLY the final write step (`finalizePriceBandsForWrite`) sets priceLow = priceHigh.
    if (resolvedPrice) {
      if (resolvedPrice.isRealBand && resolvedPrice.low !== undefined) {
        target.priceLow = resolvedPrice.low;
        target.priceHigh = resolvedPrice.high;
        delete target.priceBandIncomplete;
      } else {
        const storedHasRealBand =
          target.priceLow > 0 && target.priceHigh > target.priceLow;
        if (!storedHasRealBand) {
          target.priceLow = 0;
          target.priceHigh = resolvedPrice.high;
          target.priceBandIncomplete = true;
          priceBandIncomplete.push({
            id: target.id,
            companyName: target.companyName,
            priceHigh: resolvedPrice.high,
            sources: resolvedPrice.allSources
          });
        }
      }
    }

    // Apply resolved lot size (Rule 4: new positive value wins over stale stored value)
    if (resolvedLot !== undefined && resolvedLot > 0) {
      target.lotSize = resolvedLot;
    }

    // Apply resolved total issue size (Rule 3 & Rule 4: new resolved value wins over stale stored value)
    if (resolvedIssueSize !== undefined && resolvedIssueSize > 0) {
      target.issueSizeCr = resolvedIssueSize;
    }

    // Registrar (never overwrite non-empty with empty)
    const regNameRec =
      group.records.find(
        (r) =>
          isAuthoritativeSource(r.source, r.isAuthoritative) &&
          r.registrarName &&
          r.registrarName.trim().length > 0
      ) ?? group.records.find((r) => r.registrarName && r.registrarName.trim().length > 0);
    if (regNameRec?.registrarName) {
      target.registrarName = regNameRec.registrarName.trim();
    }

    const regUrlRec = group.records.find(
      (r) => r.registrarUrl && r.registrarUrl.trim().length > 0
    );
    if (regUrlRec?.registrarUrl) {
      target.registrarUrl = regUrlRec.registrarUrl.trim();
    }

    // Preserve SME exchange badge ("NSE_SME" vs "BSE_SME") when boardType is SME
    if (target.boardType === "SME") {
      const bseRec = group.records.find((r) => r.smeExchange === "BSE_SME");
      const nseRec = group.records.find((r) => r.smeExchange === "NSE_SME");
      if (bseRec) {
        target.smeExchange = "BSE_SME";
      } else if (nseRec) {
        target.smeExchange = "NSE_SME";
      }
    } else {
      delete target.smeExchange;
    }

    // Preserve NSE symbol when provided by NSE sources
    const nseSymbolRec = group.records.find(
      (r) => r.nseSymbol && r.nseSymbol.trim().length > 0
    );
    if (nseSymbolRec?.nseSymbol) {
      target.nseSymbol = nseSymbolRec.nseSymbol.trim();
    }

    // Preserve numeric InvestorGain ID when provided by InvestorGain catalog
    const igIdRec = group.records.find(
      (r) => r.investorgainId && r.investorgainId.trim().length > 0
    );
    if (igIdRec?.investorgainId) {
      target.investorgainId = igIdRec.investorgainId.trim();
    }

    // Official actual listing price (when listed)
    if (resolvedListingPrice !== undefined && resolvedListingPrice > 0) {
      target.listingPrice = resolvedListingPrice;
    }

    // Compute canonical status & merge source attribution
    const statusHint = group.records.find((r) => r.statusHint)?.statusHint;
    target.status = computeIpoStatus(target, nowMs, statusHint ?? target.status);
    target.sources = Array.from(
      new Set([...target.sources, ...group.records.map((r) => r.source)])
    ).sort();
    target.lastSeenAtMs = nowMs;

    candidateItems.push(stripLegacyGmpFields(target));
  }

  // Collapse any remaining canonical duplicates among candidate items before matching subscriptions
  const { items: dedupedCandidates, duplicatesMerged } = deduplicateBundleItemsWithStats(
    candidateItems,
    nowMs
  );

  // Match subscription records to catalog items by investorgainId first, then canonical name + boardType.
  // Unmatched rows go to droppedByReason.noCatalogMatch.
  const matchedSubByCandidate = new Map<number, RawSubscriptionRecord[]>();
  let subscriptionRowsMatched = 0;

  for (const sub of newSubRecords) {
    const cleanedName = cleanCompanyName(sub.companyName);
    const normalizedKey = normalizeCompanyKey(cleanedName);
    if (
      isPlaceholderCompanyName(sub.companyName) ||
      isPlaceholderCompanyName(cleanedName) ||
      !normalizedKey
    ) {
      preDropped.placeholder = (preDropped.placeholder ?? 0) + 1;
      continue;
    }

    const idx = findMatchingCatalogIndex(dedupedCandidates, sub, cleanedName, normalizedKey, nowMs);
    if (idx < 0) {
      preDropped.noCatalogMatch = (preDropped.noCatalogMatch ?? 0) + 1;
      continue;
    }

    subscriptionRowsMatched += 1;
    const bucket = matchedSubByCandidate.get(idx);
    if (bucket) {
      bucket.push(sub);
    } else {
      matchedSubByCandidate.set(idx, [sub]);
    }
  }

  // Apply subscription records with consistency checks & post-close freezing
  const withSubscriptions = dedupedCandidates.map((item, idx) => {
    const matchingSubs = matchedSubByCandidate.get(idx) ?? [];
    return mergeSubscriptionsIntoItem(
      item,
      matchingSubs,
      nowMs,
      conflicts,
      subscriptionInconsistencies,
      didRunSubscriptionRefresh
    );
  });

  const selection = selectRelevantIpos(withSubscriptions, nowMs, maxIpos, preDropped);

  // Compute source breakdown: newlySelected vs carriedOverUnchanged vs updated vs dropped
  let newlySelected = 0;
  let carriedOverUnchanged = 0;
  let updated = 0;
  for (const item of selection.ipos) {
    const prev =
      existingItems.find((e) => areSameCompany(e, item)) ??
      existingItems.find((e) => areCanonicalSameCompanyWithDates(e, item, nowMs));
    if (!prev) {
      newlySelected += 1;
    } else if (
      canonicalItemPayload(finalizePriceBandItemForWrite(prev)) ===
      canonicalItemPayload(finalizePriceBandItemForWrite(item))
    ) {
      carriedOverUnchanged += 1;
    } else {
      updated += 1;
    }
  }

  const stats: SelectionStats = {
    ...selection.stats,
    source: {
      newlySelected,
      carriedOverUnchanged,
      updated,
      dropped: totalDroppedCount(selection.stats.droppedByReason)
    }
  };

  return {
    ipos: selection.ipos,
    stats,
    conflicts,
    boardTypeConflicts,
    priceBandIncomplete,
    subscriptionInconsistencies,
    subscriptionRowsMatched,
    duplicatesMerged
  };
}

/**
 * Convenience wrapper returning only the selected IPO array.
 */
export function mergeIpoCatalog(
  existingItems: IpoBundleItem[],
  newIpoRecords: RawIpoRecord[],
  newSubRecords: RawSubscriptionRecord[],
  nowMs: number = Date.now(),
  maxIpos: number = parseMaxIpos(process.env.MAX_IPOS)
): IpoBundleItem[] {
  return mergeIpoCatalogWithStats(existingItems, newIpoRecords, newSubRecords, nowMs, maxIpos).ipos;
}
