import { createHash } from "node:crypto";
import {
  addWorkingDaysIst,
  computeIpoStatus,
  countTradingDaysInclusiveIst,
  DAY_MS,
  formatIstShortDate,
  formatIstTime12h,
  getSubscriptionRefreshPhase,
  isIpoListed,
  isListed,
  isWithinListingPriceRefreshWindow,
  LISTING_PRICE_REFRESH_DAYS,
  parseFlexibleDateMs,
  startOfIstDayMs,
  SUBSCRIPTION_FREEZE_CUTOFF_MINUTES_IST,
  toIstParts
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
import {
  detectRegistrar,
  isBlockedRegistrarUrl,
  registrarByName,
  registrarFromUrl,
  resolveRegistrarFromFields,
  type LoadedRegistrarOverrides,
  type RegistrarEntry
} from "./registrars.js";
import {
  deriveOfferDocumentSourceFromUrls,
  sanitizeAllowedOfferDocumentUrl
} from "./documentOverrides.js";
import { sanitizeStoredLogoUrl } from "./logoOverrides.js";
import { parseNseIssueSizeSplit } from "./parsers/nse.js";
import type {
  AnchorInvestorEntry,
  BandRestoredNotice,
  BoardType,
  BoardTypeConflict,
  DailySubscriptionEntry,
  DroppedByReason,
  DroppedNonIpoNotice,
  FieldCoverageCounts,
  IpoBundleItem,
  IpoLiveBundleDoc,
  IpoOverrideRecord,
  IpoStatus,
  IssueSizeChangedNotice,
  ItemSourceCounts,
  KeptStoredValueField,
  KeptStoredValueNotice,
  NseIpoDetailRecord,
  ListedLiteIpoItem,
  ListingPriceNameMismatchNotice,
  MergeConflict,
  NseSetRejectedNotice,
  NseSubscriptionSnapshot,
  OverridePriceAppliedNotice,
  PriceBandIncompleteNotice,
  RawIpoRecord,
  RawSubscriptionRecord,
  SelectionStats,
  SmeExchange,
  SubscriptionFreezeDeferredNotice,
  SubscriptionInconsistencyNotice,
  SubscriptionKeptStoredNotice,
  SubscriptionNseIgnoredNotice,
  SubscriptionScope,
  SubscriptionSource
} from "./types.js";
import {
  isValidSubscriptionValue,
  MAX_BIDDING_WINDOW_DAYS
} from "./validation.js";

export const DEFAULT_MAX_IPOS_ACTIVE = 30;
export const DEFAULT_MAX_IPOS_LISTED = 30;
export const DEFAULT_MAX_IPOS = DEFAULT_MAX_IPOS_ACTIVE;
export const MAX_UNDATED_PRICE_BAND_IPOS = 3;
export const UPCOMING_OPEN_WINDOW_DAYS = 30;
export const AWAITING_LISTING_CLOSE_WINDOW_DAYS = 14;
export const RECENTLY_LISTED_WINDOW_DAYS = 14;
export const LISTING_PRICE_REFRESH_WINDOW_DAYS = LISTING_PRICE_REFRESH_DAYS;
export const LAST_SEEN_MERGE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_BUNDLE_BYTES = 900 * 1024; // 900 KB strict cap
export const SUBSCRIPTION_CONFLICT_THRESHOLD = 0.10; // 10%

/**
 * Matches any legacy GMP or GMP-derived property name so it is detected and
 * stripped from every item before writing to Firestore.
 */
export const LEGACY_GMP_KEY_REGEX =
  /gmp|greymarket|graymarket|expectedgain|estimatedlist|estlist|sentiment|kostak|subjecttosauda/i;

/**
 * Renames any legacy source ID containing "gmp" so no source ID in code, logs,
 * or Firestore `sources` arrays ever contains "gmp".
 */
export function sanitizeSourceName(sourceName: string): string {
  const trimmed = sourceName.trim();
  if (!trimmed) return trimmed;
  const lower = trimmed.toLowerCase();
  if (lower === "investorgain_gmp_html") return "investorgain_catalog_html";
  if (lower === "investorgain_gmp") return "investorgain_catalog";
  if (lower === "ipowatch_gmp") return "ipowatch_dates";
  if (/gmp/i.test(trimmed)) {
    return trimmed
      .replace(/_gmp_/gi, "_catalog_")
      .replace(/_gmp$/gi, "_catalog")
      .replace(/^gmp_/gi, "catalog_")
      .replace(/gmp/gi, "catalog");
  }
  return trimmed;
}

export function normalizeSubscriptionScope(
  scope: string | undefined | null
): SubscriptionScope | undefined {
  if (typeof scope !== "string") return undefined;
  const trimmed = scope.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return undefined;
  if (trimmed === "COMBINED" || trimmed === "COMBINED_NSE_BSE") return "COMBINED_NSE_BSE";
  if (trimmed === "NSE_ONLY") return "NSE_ONLY";
  if (trimmed === "COMPLETE") return "COMPLETE";
  return undefined;
}

export function toSubscriptionSource(
  sourceName: string | undefined | null
): SubscriptionSource | undefined {
  if (typeof sourceName !== "string") return undefined;
  const trimmed = sourceName.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return undefined;
  const family = getSourceFamily(trimmed);
  if (family === "investorgain") return "investorgain";
  if (family === "nse") return "nse";
  return undefined;
}

export function hasLegacyGmpSourceNames(
  items: readonly unknown[],
  bundleMeta?: { sourcesOk?: readonly string[]; sourcesFailed?: readonly string[] }
): boolean {
  if (bundleMeta?.sourcesOk?.some((s) => /gmp/i.test(s))) return true;
  if (bundleMeta?.sourcesFailed?.some((s) => /gmp/i.test(s))) return true;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.sources) && rec.sources.some((s) => typeof s === "string" && /gmp/i.test(s))) {
      return true;
    }
    if (typeof rec.subTotalSource === "string" && /gmp/i.test(rec.subTotalSource)) {
      return true;
    }
  }
  return false;
}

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
      if (key === "sources" && Array.isArray(value)) {
        cleaned[key] = Array.from(
          new Set(
            value
              .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
              .map(sanitizeSourceName)
          )
        ).sort();
      } else if (key === "subTotalSource" && typeof value === "string") {
        cleaned[key] = sanitizeSourceName(value);
      } else if (key === "subscriptionScope" && typeof value === "string") {
        const normalized = normalizeSubscriptionScope(value);
        if (normalized) cleaned[key] = normalized;
      } else {
        cleaned[key] = value;
      }
    }
  }
  return cleaned as T;
}

function toNullableFiniteNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function toNullableTimestampMs(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}

const MAX_DAILY_SUBSCRIPTION_ROWS = 5;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toNonNegativeSub(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) return 0;
  return round2(val);
}

function extractDayNumber(dayLabel: string | undefined): number | null {
  if (!dayLabel) return null;
  const match = dayLabel.match(/\bday\s*(\d+)\b/i) ?? dayLabel.match(/^(\d+)$/);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  if (!Number.isFinite(num) || num < 1 || num > MAX_DAILY_SUBSCRIPTION_ROWS) return null;
  return num;
}

function normalizeDailySubscriptionEntry(
  raw: DailySubscriptionEntry
): { dayNum: number; entry: DailySubscriptionEntry } | null {
  const dayNum = extractDayNumber(raw.dayLabel);
  if (dayNum === null) return null;
  const qibX = toNonNegativeSub(raw.qibX);
  const bNiiX = toNonNegativeSub(raw.bNiiX);
  const sNiiX = toNonNegativeSub(raw.sNiiX);
  let niiX = toNonNegativeSub(raw.niiX);
  if (niiX === 0 && (bNiiX > 0 || sNiiX > 0)) {
    niiX = round2((bNiiX * 2 + sNiiX) / 3);
  }
  const retailX = toNonNegativeSub(raw.retailX);
  const totalX = toNonNegativeSub(raw.totalX);
  const dateLabel = (raw.dateLabel ?? "").trim();
  const timeLabel = (raw.timeLabel ?? "").trim();

  return {
    dayNum,
    entry: {
      dayLabel: `Day ${dayNum}`,
      dateLabel,
      ...(timeLabel ? { timeLabel } : {}),
      qibX,
      niiX,
      bNiiX,
      sNiiX,
      retailX,
      totalX
    }
  };
}

function mergeTwoDailyEntries(
  prev: DailySubscriptionEntry,
  next: DailySubscriptionEntry
): DailySubscriptionEntry {
  const qibX = next.qibX > 0 ? Math.max(prev.qibX, next.qibX) : prev.qibX;
  const bNiiX = next.bNiiX > 0 ? Math.max(prev.bNiiX, next.bNiiX) : prev.bNiiX;
  const sNiiX = next.sNiiX > 0 ? Math.max(prev.sNiiX, next.sNiiX) : prev.sNiiX;
  let niiX = next.niiX > 0 ? Math.max(prev.niiX, next.niiX) : prev.niiX;
  if (niiX === 0 && (bNiiX > 0 || sNiiX > 0)) {
    niiX = round2((bNiiX * 2 + sNiiX) / 3);
  }
  const retailX = next.retailX > 0 ? Math.max(prev.retailX, next.retailX) : prev.retailX;
  const totalX = next.totalX > 0 ? Math.max(prev.totalX, next.totalX) : prev.totalX;
  const dateLabel = next.dateLabel || prev.dateLabel;
  // Prefer EOD "05:00 PM" once reached; otherwise keep the newest non-empty timeLabel
  const timeLabel =
    next.timeLabel === "05:00 PM" || prev.timeLabel === "05:00 PM"
      ? "05:00 PM"
      : next.timeLabel || prev.timeLabel || "";

  return {
    dayLabel: prev.dayLabel,
    dateLabel,
    ...(timeLabel ? { timeLabel } : {}),
    qibX,
    niiX,
    bNiiX,
    sNiiX,
    retailX,
    totalX
  };
}

function normalizeDailySubscriptionsList(
  entries: readonly DailySubscriptionEntry[] | undefined
): DailySubscriptionEntry[] {
  if (!entries || entries.length === 0) return [];
  const byDay = new Map<number, DailySubscriptionEntry>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const normalized = normalizeDailySubscriptionEntry(raw);
    if (!normalized) continue;
    const existing = byDay.get(normalized.dayNum);
    byDay.set(
      normalized.dayNum,
      existing ? mergeTwoDailyEntries(existing, normalized.entry) : normalized.entry
    );
  }
  return Array.from(byDay.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(0, MAX_DAILY_SUBSCRIPTION_ROWS)
    .map(([, entry]) => entry);
}

export const MAX_ANCHOR_INVESTORS = 60;

function toNullableNonNegativeFiniteNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : null;
}

export function normalizeAnchorInvestorsList(
  entries: readonly AnchorInvestorEntry[] | undefined | null
): AnchorInvestorEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const normalized: AnchorInvestorEntry[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) continue;
    normalized.push({
      name,
      sharesAllotted: toNullableNonNegativeFiniteNumber(raw.sharesAllotted),
      amountCr: toNullableNonNegativeFiniteNumber(raw.amountCr),
      pctAllocated: toNullableNonNegativeFiniteNumber(raw.pctAllocated),
      pctOfIssue: toNullableNonNegativeFiniteNumber(raw.pctOfIssue)
    });
    if (normalized.length >= MAX_ANCHOR_INVESTORS) break;
  }
  return normalized;
}

export function computeAnchorTotalCr(entries: readonly AnchorInvestorEntry[]): number {
  let sum = 0;
  for (const entry of entries) {
    if (typeof entry.amountCr === "number" && Number.isFinite(entry.amountCr) && entry.amountCr >= 0) {
      sum += entry.amountCr;
    }
  }
  return round2(sum);
}

/**
 * Pure hybrid Day-Wise Subscription merger:
 * 1. Preserves all previously recorded Day 1..N entries.
 * 2. Merges any backfilled per-day entries from InvestorGain's per-IPO subscription page.
 * 3. Upserts the current IST trading day's snapshot from the resolved headline numbers
 *    (clamped to closeDate with "05:00 PM" once closed/post-EOD) monotonically so prior
 *    days are never overwritten and non-zero fields are never wiped.
 */
export function mergeDailySubscriptions(
  existing: readonly DailySubscriptionEntry[] | undefined,
  incomingDetailDays: readonly DailySubscriptionEntry[] | undefined,
  headline: {
    qibSubX: number | null;
    bNiiSubX: number | null;
    sNiiSubX: number | null;
    niiSubX: number | null;
    retailSubX: number | null;
    totalSubX: number | null;
  },
  schedule: {
    openDate?: string;
    closeDate?: string;
    status?: IpoStatus;
  },
  subUpdatedAtMs: number | null,
  nowMs: number
): DailySubscriptionEntry[] {
  const byDay = new Map<number, DailySubscriptionEntry>();

  const upsert = (raw: DailySubscriptionEntry) => {
    const normalized = normalizeDailySubscriptionEntry(raw);
    if (!normalized) return;
    const prev = byDay.get(normalized.dayNum);
    byDay.set(
      normalized.dayNum,
      prev ? mergeTwoDailyEntries(prev, normalized.entry) : normalized.entry
    );
  };

  for (const entry of existing ?? []) {
    upsert(entry);
  }
  for (const entry of incomingDetailDays ?? []) {
    upsert(entry);
  }

  const qibX = toNonNegativeSub(headline.qibSubX);
  const bNiiX = toNonNegativeSub(headline.bNiiSubX);
  const sNiiX = toNonNegativeSub(headline.sNiiSubX);
  let niiX = toNonNegativeSub(headline.niiSubX);
  if (niiX === 0 && (bNiiX > 0 || sNiiX > 0)) {
    niiX = round2((bNiiX * 2 + sNiiX) / 3);
  }
  const retailX = toNonNegativeSub(headline.retailSubX);
  const totalX = toNonNegativeSub(headline.totalSubX);
  const hasAnyPositiveHeadline =
    totalX > 0 || qibX > 0 || niiX > 0 || bNiiX > 0 || sNiiX > 0 || retailX > 0;

  if (hasAnyPositiveHeadline && schedule.openDate) {
    const openMs = parseFlexibleDateMs(schedule.openDate, nowMs);
    if (openMs !== null) {
      const todayIst = startOfIstDayMs(nowMs);
      if (todayIst >= openMs) {
        const closeMs = schedule.closeDate
          ? parseFlexibleDateMs(schedule.closeDate, nowMs)
          : null;
        const isPostClose = closeMs !== null && todayIst > closeMs;
        const effectiveDayMs = isPostClose && closeMs !== null ? closeMs : todayIst;
        const dayNum = Math.min(
          MAX_DAILY_SUBSCRIPTION_ROWS,
          countTradingDaysInclusiveIst(openMs, effectiveDayMs)
        );
        const dateLabel = formatIstShortDate(effectiveDayMs);
        const istNow = toIstParts(nowMs);
        const isEod = schedule.status === "CLOSED" || isPostClose || istNow.hour >= 17;
        const timeLabel = isEod
          ? "05:00 PM"
          : formatIstTime12h(
              subUpdatedAtMs !== null && subUpdatedAtMs > 0 ? subUpdatedAtMs : nowMs
            );

        upsert({
          dayLabel: `Day ${dayNum}`,
          dateLabel,
          timeLabel,
          qibX,
          niiX,
          bNiiX,
          sNiiX,
          retailX,
          totalX
        });
      }
    }
  }

  return Array.from(byDay.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(0, MAX_DAILY_SUBSCRIPTION_ROWS)
    .map(([, entry]) => entry);
}

function isRealPriceBand(low: number | undefined, high: number | undefined): boolean {
  return (
    typeof low === "number" &&
    typeof high === "number" &&
    Number.isFinite(low) &&
    Number.isFinite(high) &&
    low > 0 &&
    high > low
  );
}

function formatBandForLog(low: number | undefined, high: number | undefined): string {
  const safeLow = typeof low === "number" && Number.isFinite(low) && low > 0 ? low : 0;
  const safeHigh = typeof high === "number" && Number.isFinite(high) && high > 0 ? high : 0;
  if (safeLow > 0 && safeHigh > 0) return `${safeLow}-${safeHigh}`;
  if (safeHigh > 0) return `${safeHigh}`;
  return "0";
}

/**
 * Resolves the stored real price band history for an item (migration-safe):
 * - If the item already has a real band (priceLow > 0 && priceHigh > priceLow), returns it.
 * - Else if lastRealPriceLow > 0 and lastRealPriceHigh > lastRealPriceLow, keeps that history.
 * - Else if lastRealPriceLow > 0 and lastRealPriceHigh is unset/0 while priceHigh > lastRealPriceLow,
 *   pairs lastRealPriceLow with priceHigh.
 * - Else returns { lastRealPriceLow: 0, lastRealPriceHigh: 0 } without inventing a band.
 */
export function resolveStoredLastRealBand(
  item: Pick<IpoBundleItem, "priceLow" | "priceHigh" | "lastRealPriceLow" | "lastRealPriceHigh">
): { lastRealPriceLow: number; lastRealPriceHigh: number } {
  if (isRealPriceBand(item.priceLow, item.priceHigh)) {
    return {
      lastRealPriceLow: item.priceLow,
      lastRealPriceHigh: item.priceHigh
    };
  }
  if (isRealPriceBand(item.lastRealPriceLow, item.lastRealPriceHigh)) {
    return {
      lastRealPriceLow: item.lastRealPriceLow!,
      lastRealPriceHigh: item.lastRealPriceHigh!
    };
  }
  if (
    typeof item.lastRealPriceLow === "number" &&
    Number.isFinite(item.lastRealPriceLow) &&
    item.lastRealPriceLow > 0 &&
    (item.lastRealPriceHigh === undefined || item.lastRealPriceHigh <= 0) &&
    typeof item.priceHigh === "number" &&
    Number.isFinite(item.priceHigh) &&
    item.priceHigh > item.lastRealPriceLow
  ) {
    return {
      lastRealPriceLow: item.lastRealPriceLow,
      lastRealPriceHigh: item.priceHigh
    };
  }
  return { lastRealPriceLow: 0, lastRealPriceHigh: 0 };
}

export const LISTED_LITE_ALLOWED_KEYS = [
  "id",
  "companyName",
  "boardType",
  "status",
  "listingDate",
  "priceHigh",
  "listingPrice",
  "logoUrl",
  "sources"
] as const;

const LISTED_LITE_ALLOWED_KEYS_SET = new Set<string>(LISTED_LITE_ALLOWED_KEYS);

/**
 * Returns true when an item already has the exact minimal listed lite shape:
 * status === "LISTED" and zero keys outside LISTED_LITE_ALLOWED_KEYS.
 */
export function isListedLiteItemShape(item: IpoBundleItem): boolean {
  if (item.status !== "LISTED") return false;
  for (const [key, value] of Object.entries(item as unknown as Record<string, unknown>)) {
    if (value !== undefined && !LISTED_LITE_ALLOWED_KEYS_SET.has(key)) {
      return false;
    }
  }
  return true;
}

/**
 * Returns true when an item is effectively listed (either already marked status === "LISTED"
 * or its listingDate has arrived in IST without an inconsistent earlier-listing LIVE conflict).
 */
export function isItemEffectivelyListed(
  item: Pick<IpoBundleItem, "status" | "openDate" | "closeDate" | "listingDate">,
  nowMs: number = Date.now()
): boolean {
  return isListed(item, nowMs);
}

/**
 * Returns true for subscription-only sources that must be excluded from listed items' sources.
 */
export function isSubscriptionOnlySource(sourceName: string): boolean {
  const base = sanitizeSourceName(sourceName).split(":")[0].trim().toLowerCase();
  if (!base) return false;
  return (
    base === "nse_subscription" ||
    base === "nse_bid_details" ||
    base === "investorgain_subscription" ||
    base === "investorgain_daily" ||
    base.endsWith("_subscription")
  );
}

/**
 * Converts a listed IPO into the minimal lite record containing ONLY:
 * id, companyName, boardType, status ("LISTED"), listingDate, priceHigh, listingPrice (when positive), sources.
 * Drops all priceLow, issueSizeCr, lotSize, dates (open/close/allotment), subscription,
 * businessOverview, objectsOfIssue, documents, registrar, priceBandIncomplete, and lastReal fields,
 * and strips subscription-only sources (e.g. nse_subscription, nse_bid_details, investorgain_subscription).
 */
export function toListedLiteItem(
  item: IpoBundleItem,
  nowMs: number = Date.now()
): IpoBundleItem {
  const cleanedName = cleanCompanyName(item.companyName) || item.companyName.trim();
  const normalizedKey = item.normalizedKey || normalizeCompanyKey(cleanedName);
  const id = item.id || makeIpoId(normalizedKey, item.boardType);

  const listingDate = typeof item.listingDate === "string" ? item.listingDate.trim() : "";

  const priceHigh =
    typeof item.priceHigh === "number" && Number.isFinite(item.priceHigh) && item.priceHigh > 0
      ? item.priceHigh
      : 0;
  const listingPrice =
    typeof item.listingPrice === "number" &&
    Number.isFinite(item.listingPrice) &&
    item.listingPrice > 0
      ? item.listingPrice
      : undefined;
  const sources = Array.from(
    new Set(
      (item.sources ?? [])
        .map(sanitizeSourceName)
        .filter((s) => Boolean(s) && !isSubscriptionOnlySource(s))
    )
  ).sort();

  const logoUrl = sanitizeStoredLogoUrl(item.logoUrl);

  const lite: ListedLiteIpoItem = {
    id,
    companyName: cleanedName,
    boardType: item.boardType,
    status: "LISTED",
    listingDate,
    priceHigh,
    ...(listingPrice !== undefined ? { listingPrice } : {}),
    ...(logoUrl ? { logoUrl } : {}),
    sources
  };
  return lite as unknown as IpoBundleItem;
}

/**
 * Applies the lite record transformation to every listed item in the bundle, leaving
 * Current / Upcoming / Awaiting-listing items completely untouched.
 */
export function applyListedLiteRecords(
  items: IpoBundleItem[],
  nowMs: number = Date.now()
): { items: IpoBundleItem[]; count: number } {
  let count = 0;
  const updated = items.map((item) => {
    if (isItemEffectivelyListed(item, nowMs)) {
      count += 1;
      return toListedLiteItem(item, nowMs);
    }
    return item;
  });
  return { items: updated, count };
}

/**
 * Normalizes subscription fields on a stored item so unknown/never-fetched values
 * are represented as `null` (not `0`), while real fetched `"0.00"` values stay `0`.
 * Also migrates/defaults lastRealPriceLow and lastRealPriceHigh without inventing a band.
 */
export function normalizeStoredSubscriptionFields(item: IpoBundleItem): IpoBundleItem {
  const stripped = stripLegacyGmpFields(item);
  if (stripped.status === "LISTED") {
    return toListedLiteItem(stripped);
  }
  const { lastRealPriceLow, lastRealPriceHigh } = resolveStoredLastRealBand(stripped);
  const subUpdatedAtMs = toNullableTimestampMs(stripped.subUpdatedAtMs);
  const hasSubSource = Boolean(stripped.subTotalSource || stripped.subscriptionSource);

  const qib = toNullableFiniteNumber(stripped.qibSubX);
  const bNii = toNullableFiniteNumber(stripped.bNiiSubX);
  const sNii = toNullableFiniteNumber(stripped.sNiiSubX);
  const nii = toNullableFiniteNumber(stripped.niiSubX);
  const retail = toNullableFiniteNumber(stripped.retailSubX);
  const emp = toNullableFiniteNumber(stripped.employeeSubX);
  const total = toNullableFiniteNumber(stripped.totalSubX);

  const hasAnyPositive = [qib, bNii, sNii, nii, retail, emp, total].some(
    (v) => v !== null && v > 0
  );

  const nseSubscription: NseSubscriptionSnapshot | undefined = stripped.nseSubscription
    ? stripped.nseSubscription.scope === "NSE_BIDS_ONLY"
      ? {
          totalSubX: null,
          qibSubX: null,
          bNiiSubX: null,
          sNiiSubX: null,
          niiSubX: null,
          retailSubX: null,
          qibBid: toNullableFiniteNumber(stripped.nseSubscription.qibBid),
          niiBid: toNullableFiniteNumber(stripped.nseSubscription.niiBid),
          bNiiBid: toNullableFiniteNumber(stripped.nseSubscription.bNiiBid),
          sNiiBid: toNullableFiniteNumber(stripped.nseSubscription.sNiiBid),
          totalBid: toNullableFiniteNumber(stripped.nseSubscription.totalBid),
          updatedAtMs: toNullableTimestampMs(stripped.nseSubscription.updatedAtMs),
          scope: "NSE_BIDS_ONLY"
        }
      : {
          totalSubX: toNullableFiniteNumber(stripped.nseSubscription.totalSubX),
          qibSubX: toNullableFiniteNumber(stripped.nseSubscription.qibSubX),
          bNiiSubX: toNullableFiniteNumber(stripped.nseSubscription.bNiiSubX),
          sNiiSubX: toNullableFiniteNumber(stripped.nseSubscription.sNiiSubX),
          niiSubX: toNullableFiniteNumber(stripped.nseSubscription.niiSubX),
          retailSubX: toNullableFiniteNumber(stripped.nseSubscription.retailSubX),
          updatedAtMs: toNullableTimestampMs(stripped.nseSubscription.updatedAtMs),
          scope: "NSE_ONLY"
        }
    : undefined;

  const normalizedDailySubs = normalizeDailySubscriptionsList(stripped.dailySubscriptions);
  const subscriptionPagePath = stripped.subscriptionPagePath?.trim() || undefined;
  const normalizedEmpSubX = toNullableNonNegativeFiniteNumber(stripped.empSubX);
  const normalizedEmpShares =
    normalizedEmpSubX !== null ? toNullableNonNegativeFiniteNumber(stripped.empShares) : null;
  const normalizedEmpLots =
    normalizedEmpSubX !== null ? toNullableNonNegativeFiniteNumber(stripped.empLots) : null;
  const normalizedEmpPctOfTotal =
    normalizedEmpSubX !== null ? toNullableNonNegativeFiniteNumber(stripped.empPctOfTotal) : null;
  const normalizedAnchors = normalizeAnchorInvestorsList(stripped.anchorInvestors);
  const normalizedAnchorTotalCr = computeAnchorTotalCr(normalizedAnchors);
  const normalizedAnchorCount = normalizedAnchors.length;

  const hasAnyNonNullMetric = [qib, bNii, sNii, nii, retail, emp, total].some(
    (v) => v !== null
  );
  const neverFetched = subUpdatedAtMs === null && !hasSubSource && !hasAnyPositive;

  if (neverFetched || !hasAnyNonNullMetric) {
    const normalized: IpoBundleItem = {
      ...stripped,
      lastRealPriceLow,
      lastRealPriceHigh,
      qibSubX: null,
      bNiiSubX: null,
      sNiiSubX: null,
      niiSubX: null,
      retailSubX: null,
      employeeSubX: null,
      empSubX: normalizedEmpSubX,
      empShares: normalizedEmpShares,
      empLots: normalizedEmpLots,
      empPctOfTotal: normalizedEmpPctOfTotal,
      totalSubX: null,
      subUpdatedAtMs: null,
      anchorInvestors: normalizedAnchors,
      anchorTotalCr: normalizedAnchorTotalCr,
      anchorCount: normalizedAnchorCount,
      ...(nseSubscription ? { nseSubscription } : {}),
      ...(subscriptionPagePath ? { subscriptionPagePath } : {}),
      ...(normalizedDailySubs.length > 0 ? { dailySubscriptions: normalizedDailySubs } : {})
    };
    // Never write a source label / scope alongside null subscription values
    delete normalized.subTotalSource;
    delete normalized.subscriptionSource;
    delete normalized.subscriptionScope;
    return normalized;
  }

  const derivedSubSource =
    toSubscriptionSource(stripped.subscriptionSource) ??
    toSubscriptionSource(stripped.subTotalSource);
  const normalizedScope = normalizeSubscriptionScope(stripped.subscriptionScope);
  const cleanSubTotalSource =
    typeof stripped.subTotalSource === "string" &&
    stripped.subTotalSource.trim().length > 0 &&
    stripped.subTotalSource.trim().toLowerCase() !== "unknown"
      ? sanitizeSourceName(stripped.subTotalSource)
      : undefined;

  const normalized: IpoBundleItem = {
    ...stripped,
    lastRealPriceLow,
    lastRealPriceHigh,
    qibSubX: qib,
    bNiiSubX: bNii,
    sNiiSubX: sNii,
    niiSubX: nii,
    retailSubX: retail,
    employeeSubX: emp,
    empSubX: normalizedEmpSubX,
    empShares: normalizedEmpShares,
    empLots: normalizedEmpLots,
    empPctOfTotal: normalizedEmpPctOfTotal,
    totalSubX: total,
    subUpdatedAtMs,
    anchorInvestors: normalizedAnchors,
    anchorTotalCr: normalizedAnchorTotalCr,
    anchorCount: normalizedAnchorCount,
    ...(cleanSubTotalSource ? { subTotalSource: cleanSubTotalSource } : {}),
    ...(derivedSubSource ? { subscriptionSource: derivedSubSource } : {}),
    ...(normalizedScope ? { subscriptionScope: normalizedScope } : {}),
    ...(nseSubscription ? { nseSubscription } : {}),
    ...(subscriptionPagePath ? { subscriptionPagePath } : {}),
    ...(normalizedDailySubs.length > 0 ? { dailySubscriptions: normalizedDailySubs } : {})
  };
  if (!cleanSubTotalSource) delete normalized.subTotalSource;
  if (!derivedSubSource) delete normalized.subscriptionSource;
  if (!normalizedScope) delete normalized.subscriptionScope;
  return normalized;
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
 * Parses MAX_IPOS_ACTIVE from an env/config value (falling back to MAX_IPOS, then 20).
 */
export function parseMaxIposActive(
  raw: string | number | undefined = process.env.MAX_IPOS_ACTIVE ?? process.env.MAX_IPOS
): number {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_MAX_IPOS_ACTIVE;
  }
  if (!raw || !raw.trim()) return DEFAULT_MAX_IPOS_ACTIVE;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_IPOS_ACTIVE;
  }
  return parsed;
}

/**
 * Parses MAX_IPOS_LISTED from an env/config value, falling back to DEFAULT_MAX_IPOS_LISTED (30).
 */
export function parseMaxIposListed(
  raw: string | number | undefined = process.env.MAX_IPOS_LISTED
): number {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_MAX_IPOS_LISTED;
  }
  if (!raw || !raw.trim()) return DEFAULT_MAX_IPOS_LISTED;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_MAX_IPOS_LISTED;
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
 * 3 = IPOWatch GMP / other IPOWatch tables
 * 4 = InvestorGain
 * 5 = Any other source
 */
export function getPriceBandPriority(sourceName: string, explicitAuth?: boolean): number {
  const lower = sourceName.toLowerCase();
  const family = getSourceFamily(sourceName);
  if (explicitAuth || family === "nse" || family === "bse") return 1;
  if (lower === "ipowatch_upcoming" || lower.startsWith("ipowatch_upcoming:")) return 2;
  if (family === "ipowatch") return 3;
  if (family === "investorgain") return 4;
  return 5;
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
 * Returns true for listed-only sources (`ipowatch_listed`) that supply ONLY
 * `listingDate`, `listingPrice`, and issue price and must never clear or overwrite
 * `lotSize`, `issueSizeCr`, `openDate`, `closeDate`, or `allotmentDate`.
 */
export function isListedOnlySource(sourceName: string): boolean {
  const sanitized = sanitizeSourceName(sourceName).toLowerCase();
  return sanitized === "ipowatch_listed" || sanitized.startsWith("ipowatch_listed:");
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
): { value: number; source: string } | undefined {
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

  return { value: chosen.value, source: chosen.source };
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
    lastRealPriceLow: 0,
    lastRealPriceHigh: 0,
    lotSize: 0,
    issueSizeCr: 0,
    qibSubX: null,
    bNiiSubX: null,
    sNiiSubX: null,
    niiSubX: null,
    retailSubX: null,
    employeeSubX: null,
    empSubX: null,
    empShares: null,
    empLots: null,
    empPctOfTotal: null,
    totalSubX: null,
    subUpdatedAtMs: null,
    anchorInvestors: [],
    anchorTotalCr: 0,
    anchorCount: 0,
    registrarName: "",
    registrarUrl: "",
    sources: [],
    lastSeenAtMs: nowMs,
    drhpUrl: "",
    rhpUrl: "",
    prospectusUrl: "",
    documentsSource: "",
    documentsUpdatedAtMs: null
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
  item: Pick<IpoBundleItem, "subscriptionSource" | "subTotalSource" | "sources">
): boolean {
  const candFamily = getSourceFamily(candidateSource);
  if (item.subscriptionSource) {
    return item.subscriptionSource === candFamily;
  }
  if (item.subTotalSource) {
    return isSameSourceOrFamily(candidateSource, item.subTotalSource);
  }
  if (item.sources.length === 0) return false;
  const storedFamilies = new Set(item.sources.map((s) => getSourceFamily(s)));
  return storedFamilies.size === 1 && storedFamilies.has(candFamily);
}

interface SingleSourceSubscriptionSet {
  source: string;
  qibSubX: number | null;
  bNiiSubX: number | null;
  sNiiSubX: number | null;
  niiSubX: number | null;
  retailSubX: number | null;
  employeeSubX: number | null;
  totalSubX: number | null;
  updatedAtMs: number | null;
  hasExplicitTimestamp: boolean;
  changed: boolean;
}

interface StoredSubscriptionValues {
  qibSubX: number | null;
  bNiiSubX: number | null;
  sNiiSubX: number | null;
  niiSubX: number | null;
  retailSubX: number | null;
  employeeSubX: number | null;
  totalSubX: number | null;
  updatedAtMs: number | null;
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
    if (sameSourceStored.qibSubX !== null) storedCats.push(sameSourceStored.qibSubX);
    if (sameSourceStored.niiSubX !== null) {
      storedCats.push(sameSourceStored.niiSubX);
    } else {
      if (sameSourceStored.sNiiSubX !== null) storedCats.push(sameSourceStored.sNiiSubX);
      if (sameSourceStored.bNiiSubX !== null) storedCats.push(sameSourceStored.bNiiSubX);
    }
    if (sameSourceStored.retailSubX !== null) storedCats.push(sameSourceStored.retailSubX);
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
      rejectedSource: sanitizeSourceName(rec.source),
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

function nullableNumbersEqual(a: number | null, b: number | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= 1e-9;
}

/**
 * Builds a single-source subscription set while enforcing:
 * - Unknown / unparsed values stay `null` (never coerced to `0`).
 * - Real `"0.00"` values stay `0`.
 * - Cumulative non-drop rule vs stored values from the SAME source during the same bidding period.
 * - Older explicit timestamps never overwrite newer known values from the same source.
 * - Never mixes values across different sources.
 */
function buildSingleSourceSet(
  rec: RawSubscriptionRecord,
  sameSourceStored: StoredSubscriptionValues | undefined,
  nowMs: number
): SingleSourceSubscriptionSet {
  const prevQib = sameSourceStored?.qibSubX ?? null;
  const prevBNii = sameSourceStored?.bNiiSubX ?? null;
  const prevSNii = sameSourceStored?.sNiiSubX ?? null;
  const prevNii = sameSourceStored?.niiSubX ?? null;
  const prevRetail = sameSourceStored?.retailSubX ?? null;
  const prevEmployee = sameSourceStored?.employeeSubX ?? null;
  const prevTotal = sameSourceStored?.totalSubX ?? null;
  const prevUpdatedAtMs = sameSourceStored?.updatedAtMs ?? null;

  const hasExplicitTimestamp = rec.hasExplicitTimestamp !== false;

  // Never write an older snapshot over a known newer value from the same source
  if (
    hasExplicitTimestamp &&
    prevUpdatedAtMs !== null &&
    rec.subUpdatedAtMs > 0 &&
    rec.subUpdatedAtMs < prevUpdatedAtMs
  ) {
    return {
      source: sanitizeSourceName(rec.source),
      qibSubX: prevQib,
      bNiiSubX: prevBNii,
      sNiiSubX: prevSNii,
      niiSubX: prevNii,
      retailSubX: prevRetail,
      employeeSubX: prevEmployee,
      totalSubX: prevTotal,
      updatedAtMs: prevUpdatedAtMs,
      hasExplicitTimestamp,
      changed: false
    };
  }

  const pickMonotonic = (
    incoming: number | undefined,
    stored: number | null
  ): number | null => {
    const valid =
      typeof incoming === "number" && isValidSubscriptionValue(incoming) ? incoming : undefined;
    if (valid === undefined) return stored;
    if (stored !== null && valid < stored) return stored; // Cumulative rule: never drop vs stored same-source value
    return valid;
  };

  const qibSubX = pickMonotonic(rec.qibSubX, prevQib);
  const bNiiSubX = pickMonotonic(rec.bNiiSubX, prevBNii);
  const sNiiSubX = pickMonotonic(rec.sNiiSubX, prevSNii);
  const niiSubX = pickMonotonic(rec.niiSubX, prevNii);
  const retailSubX = pickMonotonic(rec.retailSubX, prevRetail);
  const employeeSubX = pickMonotonic(rec.employeeSubX, prevEmployee);
  const totalSubX = pickMonotonic(rec.totalSubX, prevTotal);

  const changed =
    !nullableNumbersEqual(qibSubX, prevQib) ||
    !nullableNumbersEqual(bNiiSubX, prevBNii) ||
    !nullableNumbersEqual(sNiiSubX, prevSNii) ||
    !nullableNumbersEqual(niiSubX, prevNii) ||
    !nullableNumbersEqual(retailSubX, prevRetail) ||
    !nullableNumbersEqual(employeeSubX, prevEmployee) ||
    !nullableNumbersEqual(totalSubX, prevTotal);

  const hasAnyMetric =
    qibSubX !== null ||
    bNiiSubX !== null ||
    sNiiSubX !== null ||
    niiSubX !== null ||
    retailSubX !== null ||
    employeeSubX !== null ||
    totalSubX !== null;

  const hasAnyIncomingMetric =
    (typeof rec.qibSubX === "number" && isValidSubscriptionValue(rec.qibSubX)) ||
    (typeof rec.bNiiSubX === "number" && isValidSubscriptionValue(rec.bNiiSubX)) ||
    (typeof rec.sNiiSubX === "number" && isValidSubscriptionValue(rec.sNiiSubX)) ||
    (typeof rec.niiSubX === "number" && isValidSubscriptionValue(rec.niiSubX)) ||
    (typeof rec.retailSubX === "number" && isValidSubscriptionValue(rec.retailSubX)) ||
    (typeof rec.employeeSubX === "number" && isValidSubscriptionValue(rec.employeeSubX)) ||
    (typeof rec.totalSubX === "number" && isValidSubscriptionValue(rec.totalSubX));

  let updatedAtMs: number | null = prevUpdatedAtMs;
  if (hasAnyMetric && hasAnyIncomingMetric) {
    if (hasExplicitTimestamp) {
      if (rec.subUpdatedAtMs > 0) {
        updatedAtMs =
          prevUpdatedAtMs !== null
            ? Math.max(prevUpdatedAtMs, rec.subUpdatedAtMs)
            : rec.subUpdatedAtMs;
      } else if (changed || prevUpdatedAtMs === null) {
        updatedAtMs = nowMs;
      }
    } else if (changed || prevUpdatedAtMs === null) {
      updatedAtMs = rec.subUpdatedAtMs > 0 ? rec.subUpdatedAtMs : nowMs;
    }
  }

  return {
    source: sanitizeSourceName(rec.source),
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
    niiSubX: item.niiSubX,
    retailSubX: item.retailSubX,
    employeeSubX: item.employeeSubX,
    totalSubX: item.totalSubX,
    updatedAtMs: item.subUpdatedAtMs
  };
}

function toStoredNseSnapshotValues(
  snap: NseSubscriptionSnapshot | undefined
): StoredSubscriptionValues | undefined {
  if (!snap || snap.scope === "NSE_BIDS_ONLY") return undefined;
  return {
    qibSubX: snap.qibSubX,
    bNiiSubX: snap.bNiiSubX,
    sNiiSubX: snap.sNiiSubX,
    niiSubX: snap.niiSubX,
    retailSubX: snap.retailSubX,
    employeeSubX: null,
    totalSubX: snap.totalSubX,
    updatedAtMs: snap.updatedAtMs
  };
}

function hasAnyNseBidCount(rec: RawSubscriptionRecord): boolean {
  return (
    (rec.qibBid !== undefined && Number.isFinite(rec.qibBid)) ||
    (rec.niiBid !== undefined && Number.isFinite(rec.niiBid)) ||
    (rec.bNiiBid !== undefined && Number.isFinite(rec.bNiiBid)) ||
    (rec.sNiiBid !== undefined && Number.isFinite(rec.sNiiBid)) ||
    (rec.totalBid !== undefined && Number.isFinite(rec.totalBid))
  );
}

function hasPositiveBidsWithZeroOrUnknownMultiple(
  nseSet: Pick<
    SingleSourceSubscriptionSet,
    "totalSubX" | "qibSubX" | "niiSubX" | "bNiiSubX" | "sNiiSubX"
  >,
  nseRec: RawSubscriptionRecord
): boolean {
  const isZeroOrUnknown = (v: number | null): boolean => v === null || v <= 0;
  if (nseRec.totalBid !== undefined && nseRec.totalBid > 0 && isZeroOrUnknown(nseSet.totalSubX)) {
    return true;
  }
  if (nseRec.qibBid !== undefined && nseRec.qibBid > 0 && isZeroOrUnknown(nseSet.qibSubX)) {
    return true;
  }
  if (nseRec.niiBid !== undefined && nseRec.niiBid > 0 && isZeroOrUnknown(nseSet.niiSubX)) {
    return true;
  }
  if (nseRec.bNiiBid !== undefined && nseRec.bNiiBid > 0 && isZeroOrUnknown(nseSet.bNiiSubX)) {
    return true;
  }
  if (nseRec.sNiiBid !== undefined && nseRec.sNiiBid > 0 && isZeroOrUnknown(nseSet.sNiiSubX)) {
    return true;
  }
  return false;
}

function buildNseBidsOnlySnapshot(
  rec: RawSubscriptionRecord,
  existing: NseSubscriptionSnapshot | undefined,
  nowMs: number
): NseSubscriptionSnapshot {
  const prev = existing?.scope === "NSE_BIDS_ONLY" ? existing : undefined;
  const prevUpdatedAtMs = prev?.updatedAtMs ?? null;
  const hasExplicitTimestamp = rec.hasExplicitTimestamp !== false;

  if (
    prev &&
    hasExplicitTimestamp &&
    prevUpdatedAtMs !== null &&
    rec.subUpdatedAtMs > 0 &&
    rec.subUpdatedAtMs < prevUpdatedAtMs
  ) {
    return prev;
  }

  const pickBid = (incoming: number | undefined, stored: number | null | undefined): number | null => {
    const valid = incoming !== undefined && Number.isFinite(incoming) && incoming >= 0 ? incoming : undefined;
    const prevVal = stored !== undefined && stored !== null && Number.isFinite(stored) ? stored : null;
    if (valid === undefined) return prevVal;
    if (prevVal !== null && valid < prevVal) return prevVal;
    return valid;
  };

  const updatedAtMs =
    rec.subUpdatedAtMs > 0
      ? prevUpdatedAtMs !== null
        ? Math.max(prevUpdatedAtMs, rec.subUpdatedAtMs)
        : rec.subUpdatedAtMs
      : prevUpdatedAtMs ?? nowMs;

  return {
    totalSubX: null,
    qibSubX: null,
    bNiiSubX: null,
    sNiiSubX: null,
    niiSubX: null,
    retailSubX: null,
    qibBid: pickBid(rec.qibBid, prev?.qibBid),
    niiBid: pickBid(rec.niiBid, prev?.niiBid),
    bNiiBid: pickBid(rec.bNiiBid, prev?.bNiiBid),
    sNiiBid: pickBid(rec.sNiiBid, prev?.sNiiBid),
    totalBid: pickBid(rec.totalBid, prev?.totalBid),
    updatedAtMs,
    scope: "NSE_BIDS_ONLY"
  };
}

function hasAnySubscriptionMetric(
  set: Pick<
    SingleSourceSubscriptionSet,
    "totalSubX" | "qibSubX" | "bNiiSubX" | "sNiiSubX" | "niiSubX" | "retailSubX" | "employeeSubX"
  >
): boolean {
  return (
    set.totalSubX !== null ||
    set.qibSubX !== null ||
    set.bNiiSubX !== null ||
    set.sNiiSubX !== null ||
    set.niiSubX !== null ||
    set.retailSubX !== null ||
    set.employeeSubX !== null
  );
}

/**
 * Returns true when an IPO's `closeDate` is strictly before today (IST).
 */
export function isIpoClosedBeforeTodayIst(
  item: Pick<IpoBundleItem, "closeDate">,
  nowMs: number = Date.now()
): boolean {
  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
  if (closeMs === null) return false;
  const todayIst = startOfIstDayMs(nowMs);
  return closeMs < todayIst;
}

export type SubscriptionFreezeDecision =
  | { canFreeze: true; reason?: undefined }
  | {
      canFreeze: false;
      reason:
        | "no_close_date"
        | "no_subscription_metric"
        | "close_date_not_before_today"
        | "missing_sub_updated_at"
        | "snapshot_before_1730_ist_close_date";
    };

/**
 * Evaluates whether a subscription value may be frozen:
 * - closeDate MUST be strictly BEFORE today (IST).
 * - Must hold at least one non-null subscription metric.
 * - Stored `subUpdatedAtMs` MUST be on or after 17:30 IST of `closeDate`
 *   (which also covers any snapshot fetched on or after the day after `closeDate`).
 * Items closed today, or closed yesterday with a pre-17:30 IST snapshot, stay unfrozen.
 */
export function evaluateSubscriptionFreeze(
  item: Pick<
    IpoBundleItem,
    | "closeDate"
    | "subUpdatedAtMs"
    | "totalSubX"
    | "qibSubX"
    | "bNiiSubX"
    | "sNiiSubX"
    | "niiSubX"
    | "retailSubX"
    | "employeeSubX"
  >,
  nowMs: number = Date.now()
): SubscriptionFreezeDecision {
  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
  if (closeMs === null) {
    return { canFreeze: false, reason: "no_close_date" };
  }
  if (!hasAnySubscriptionMetric(item)) {
    return { canFreeze: false, reason: "no_subscription_metric" };
  }
  const todayIst = startOfIstDayMs(nowMs);
  if (closeMs >= todayIst) {
    return { canFreeze: false, reason: "close_date_not_before_today" };
  }
  if (item.subUpdatedAtMs === null || !Number.isFinite(item.subUpdatedAtMs)) {
    return { canFreeze: false, reason: "missing_sub_updated_at" };
  }
  const closeCutoffMs = closeMs + SUBSCRIPTION_FREEZE_CUTOFF_MINUTES_IST * 60 * 1000;
  if (item.subUpdatedAtMs < closeCutoffMs) {
    return { canFreeze: false, reason: "snapshot_before_1730_ist_close_date" };
  }
  return { canFreeze: true };
}

/**
 * Returns true when an IPO closed before today (IST), holds at least one non-null
 * subscription value, AND its stored `subUpdatedAtMs` is on or after 17:30 IST of
 * `closeDate` (or fetched on/after the day after `closeDate`).
 */
export function isClosedSubscriptionFrozen(
  item: Pick<
    IpoBundleItem,
    | "closeDate"
    | "subUpdatedAtMs"
    | "totalSubX"
    | "qibSubX"
    | "bNiiSubX"
    | "sNiiSubX"
    | "niiSubX"
    | "retailSubX"
    | "employeeSubX"
  >,
  nowMs: number = Date.now()
): boolean {
  return evaluateSubscriptionFreeze(item, nowMs).canFreeze;
}

export interface DetailFetchNeeds {
  isListed: boolean;
  needDaily: boolean;
  needEmp: boolean;
  needAnchor: boolean;
}

/**
 * Determines whether an IPO needs to fetch the InvestorGain live subscription detail page
 * (`/subscription/<slug>/<id>/`) and which sections are still missing:
 * - Listed items NEVER fetch anything.
 * - `needAnchor`: true only when `anchorInvestors` is missing or empty (`length === 0`).
 * - `needEmp`: true only when `empSubX` is null AND the IPO is not closed+frozen.
 * - `needDaily`: when `allowDailyBackfill` is true, fetches LIVE IPOs and recently-closed
 *   IPOs (<10d) with fewer daily rows than expected trading days.
 */
export function computeDetailFetchNeeds(
  item: Pick<
    IpoBundleItem,
    | "status"
    | "openDate"
    | "closeDate"
    | "listingDate"
    | "dailySubscriptions"
    | "subPostCloseEveningRefreshed"
    | "subNextMorningRefreshed"
    | "subFrozen"
    | "subUpdatedAtMs"
    | "totalSubX"
    | "qibSubX"
    | "bNiiSubX"
    | "sNiiSubX"
    | "niiSubX"
    | "retailSubX"
    | "employeeSubX"
    | "empSubX"
    | "anchorInvestors"
  >,
  nowMs: number = Date.now(),
  allowDailyBackfill: boolean = true
): DetailFetchNeeds {
  if (isItemEffectivelyListed(item, nowMs)) {
    return { isListed: true, needDaily: false, needEmp: false, needAnchor: false };
  }

  const status = computeIpoStatus(item, nowMs, item.status);
  let needDaily = false;
  if (allowDailyBackfill) {
    if (status === "LIVE") {
      needDaily = true;
    } else if (status === "CLOSED") {
      const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
      const todayIst = startOfIstDayMs(nowMs);
      if (closeMs !== null && todayIst - closeMs <= 10 * DAY_MS) {
        const openMs = parseFlexibleDateMs(item.openDate, nowMs);
        const expectedDays =
          openMs !== null && closeMs >= openMs
            ? Math.min(5, countTradingDaysInclusiveIst(openMs, closeMs))
            : 3;
        needDaily = (item.dailySubscriptions?.length ?? 0) < expectedDays;
      }
    }
  }

  const storedHeadline = {
    totalSubX: toNullableFiniteNumber(item.totalSubX),
    qibSubX: toNullableFiniteNumber(item.qibSubX),
    bNiiSubX: toNullableFiniteNumber(item.bNiiSubX),
    sNiiSubX: toNullableFiniteNumber(item.sNiiSubX),
    niiSubX: toNullableFiniteNumber(item.niiSubX),
    retailSubX: toNullableFiniteNumber(item.retailSubX),
    employeeSubX: toNullableFiniteNumber(item.employeeSubX)
  };
  const refreshPhase = getSubscriptionRefreshPhase(item, nowMs);
  const hasRealStored =
    hasAnySubscriptionMetric(storedHeadline) &&
    !(
      refreshPhase === "post_close_next_morning" &&
      (item.totalSubX === null || item.totalSubX === 0)
    );
  const frozenClosed = evaluateSubscriptionFreeze(item, nowMs).canFreeze && hasRealStored;
  const needEmp = (item.empSubX === undefined || item.empSubX === null) && !frozenClosed;
  const needAnchor = !Array.isArray(item.anchorInvestors) || item.anchorInvestors.length === 0;

  return {
    isListed: false,
    needDaily,
    needEmp,
    needAnchor
  };
}

/**
 * Matches a listingPrice candidate record to a target IPO strictly by canonical
 * company name and listing date (when both dates are available).
 * Never rejects any listingPrice based on its distance from priceHigh.
 */
export function doesListingPriceRecordMatchCompany(
  target: Pick<IpoBundleItem, "companyName" | "listingDate">,
  record: Pick<RawIpoRecord, "companyName" | "listingDate">,
  nowMs: number = Date.now()
): { nameMatches: boolean; dateMatches: boolean } {
  const targetCanonical = canonicalComparisonName(target.companyName || "");
  const recordCanonical = canonicalComparisonName(record.companyName || "");
  const nameMatches =
    areSameCompanyName(
      { companyName: target.companyName },
      { companyName: record.companyName }
    ) ||
    (Boolean(targetCanonical) &&
      Boolean(recordCanonical) &&
      targetCanonical === recordCanonical);

  const targetListMs = target.listingDate ? parseFlexibleDateMs(target.listingDate, nowMs) : null;
  const recordListMs = record.listingDate ? parseFlexibleDateMs(record.listingDate, nowMs) : null;
  const dateMatches =
    targetListMs === null || recordListMs === null || targetListMs === recordListMs;

  return { nameMatches, dateMatches };
}

interface NseSetValidationResult {
  valid: boolean;
  reason?: string;
  inconsistency?: {
    rejectedTotalSubX: number;
    minCategory: number;
    maxCategory: number;
  };
}

/**
 * Validates an NSE subscription set before allowing it to be used as headline (or snapshot):
 * 1. Reject if any bid count is > 0 while its corresponding multiple is 0 or unknown (null).
 * 2. `totalSubX` must be non-null.
 * 3. Required categories (`qibSubX`, `niiSubX`, `retailSubX`) must not be `null` when the IPO
 *    has those categories (checked against InvestorGain reference when available, and requiring
 *    `niiSubX` + `retailSubX` in general).
 * 4. Not all category values `0` or `null` while `totalSubX > 0`.
 * 5. NSE zeros must NEVER overwrite InvestorGain positive values.
 * 6. `totalSubX` must lie between min and max of its non-null categories (5% tolerance).
 */
function validateNseSet(
  nseSet: SingleSourceSubscriptionSet,
  nseRec: RawSubscriptionRecord,
  igRef: StoredSubscriptionValues | undefined
): NseSetValidationResult {
  if (hasPositiveBidsWithZeroOrUnknownMultiple(nseSet, nseRec)) {
    return { valid: false, reason: "bids_positive_but_multiple_zero_or_unknown" };
  }

  if (nseSet.totalSubX === null) {
    return { valid: false, reason: "missing_total" };
  }

  // Check required categories are not null when the IPO has those categories
  const missingCategories: string[] = [];
  if (igRef) {
    if (igRef.qibSubX !== null && nseSet.qibSubX === null) {
      missingCategories.push("qibSubX");
    }
    const igHasNii =
      igRef.niiSubX !== null || igRef.bNiiSubX !== null || igRef.sNiiSubX !== null;
    const nseHasNii =
      nseSet.niiSubX !== null || nseSet.bNiiSubX !== null || nseSet.sNiiSubX !== null;
    if (igHasNii && !nseHasNii) {
      missingCategories.push("niiSubX");
    }
    if (igRef.retailSubX !== null && nseSet.retailSubX === null) {
      missingCategories.push("retailSubX");
    }
  } else {
    const nseHasNii =
      nseSet.niiSubX !== null || nseSet.bNiiSubX !== null || nseSet.sNiiSubX !== null;
    if (!nseHasNii) missingCategories.push("niiSubX");
    if (nseSet.retailSubX === null) missingCategories.push("retailSubX");
  }

  if (missingCategories.length > 0) {
    return {
      valid: false,
      reason: `missing_required_categories:${missingCategories.join(",")}`
    };
  }

  // Collect non-null categories for zero-check and min/max bounds check
  const nonNullCats: number[] = [];
  if (nseSet.qibSubX !== null) nonNullCats.push(nseSet.qibSubX);
  if (nseSet.niiSubX !== null) {
    nonNullCats.push(nseSet.niiSubX);
  } else {
    if (nseSet.sNiiSubX !== null) nonNullCats.push(nseSet.sNiiSubX);
    if (nseSet.bNiiSubX !== null) nonNullCats.push(nseSet.bNiiSubX);
  }
  if (nseSet.retailSubX !== null) nonNullCats.push(nseSet.retailSubX);
  if (nseSet.employeeSubX !== null) nonNullCats.push(nseSet.employeeSubX);

  // Rule: not all category values 0 or null while total > 0
  if (nseSet.totalSubX > 0 && (nonNullCats.length === 0 || nonNullCats.every((v) => v <= 0))) {
    return { valid: false, reason: "all_categories_zero_or_null_while_total_positive" };
  }

  // Rule: NSE zeros must never overwrite InvestorGain positive values
  if (igRef) {
    const igTotal = igRef.totalSubX ?? 0;
    if (nseSet.totalSubX === 0 && igTotal > 0) {
      return { valid: false, reason: "nse_zeros_cannot_overwrite_investorgain" };
    }
    if (nseSet.totalSubX >= igTotal) {
      if (
        (nseSet.qibSubX === 0 && (igRef.qibSubX ?? 0) > 0) ||
        (nseSet.niiSubX === 0 && (igRef.niiSubX ?? 0) > 0) ||
        (nseSet.retailSubX === 0 && (igRef.retailSubX ?? 0) > 0)
      ) {
        return { valid: false, reason: "nse_zeros_cannot_overwrite_investorgain" };
      }
    }
  }

  // Rule: totalSubX between min and max of its non-null categories (5% tolerance)
  if (nonNullCats.length >= 2) {
    const minCategory = Math.min(...nonNullCats);
    const maxCategory = Math.max(...nonNullCats);
    const lowerBound = minCategory * (1 - SUBSCRIPTION_SANITY_TOLERANCE) - 1e-9;
    const upperBound = maxCategory * (1 + SUBSCRIPTION_SANITY_TOLERANCE) + 1e-9;
    if (nseSet.totalSubX < lowerBound || nseSet.totalSubX > upperBound) {
      return {
        valid: false,
        reason: "total_outside_category_bounds",
        inconsistency: {
          rejectedTotalSubX: nseSet.totalSubX,
          minCategory,
          maxCategory
        }
      };
    }
  }

  return { valid: true };
}

/**
 * Merges subscription records into an IPO bundle item with ONE consistent source per IPO:
 * - Post-close lifecycle: allows one refresh on closing day after 17:30 IST, one on the next
 *   morning's first run, then freezes subscription fields so later runs never overwrite with
 *   blank or lower values.
 * - Unknown values stay `null` (never `0`); literal `"0.00"` stays `0`; `subUpdatedAtMs` is `null`
 *   when never fetched.
 * - NSE set validity: an NSE set is rejected (logging `nseSetRejected` with reason) if all
 *   categories are 0/null while total > 0, if required categories (qib/nii/retail) are null when
 *   the IPO has them, if NSE zeros would overwrite InvestorGain values, or if totalSubX lies
 *   outside [minCat, maxCat] (5% tolerance). On rejection, falls back to the complete IG set.
 * - Source policy (never mix fields across sources inside one record):
 *   - MAINBOARD: normally headline = InvestorGain (`subscriptionSource: "investorgain"`,
 *     `subscriptionScope: "COMBINED_NSE_BSE"`), valid NSE stored in `nseSubscription` (`"NSE_ONLY"`).
 *     STALE COMBINED rule: if valid NSE `totalSubX >=` IG `totalSubX` AND NSE `updatedAtMs >`
 *     IG `updatedAtMs`, treat IG as stale -> headline = NSE (`subscriptionSource: "nse"`,
 *     `subscriptionScope: "NSE_ONLY"`). Switch back to IG when IG is newer again.
 *   - SME with "NSE SME" badge (`smeExchange === "NSE_SME"`): NSE data is complete. Use valid NSE
 *     set when its `updatedAtMs >` IG timestamp, otherwise use InvestorGain (`subscriptionScope: "COMPLETE"`).
 *   - SME with "BSE SME" badge (or non-NSE SME): InvestorGain only (`subscriptionScope: "COMPLETE"`).
 */
function mergeSubscriptionsIntoItem(
  rawItem: IpoBundleItem,
  subRecords: RawSubscriptionRecord[],
  nowMs: number,
  conflicts?: MergeConflict[],
  inconsistencies?: SubscriptionInconsistencyNotice[],
  didRunSubscriptionRefresh: boolean = subRecords.length > 0,
  nseSetsRejected?: NseSetRejectedNotice[],
  keptStored?: SubscriptionKeptStoredNotice[],
  nseIgnored?: SubscriptionNseIgnoredNotice[],
  freezeDeferred?: SubscriptionFreezeDeferredNotice[],
  empFetchedIds?: Set<string>,
  anchorFetchedIds?: Set<string>,
  empNotFoundIds?: Set<string>
): IpoBundleItem {
  if (isItemEffectivelyListed(rawItem, nowMs)) {
    return rawItem;
  }
  const item = normalizeStoredSubscriptionFields(rawItem);
  const refreshPhase = getSubscriptionRefreshPhase(item, nowMs);
  const storedHeadline = toStoredHeadlineValues(item);
  const storedHasHeadline = hasAnySubscriptionMetric(storedHeadline);
  const closedBeforeToday = isIpoClosedBeforeTodayIst(item, nowMs);
  const hasRealStoredSubscription =
    storedHasHeadline &&
    !(
      refreshPhase === "post_close_next_morning" &&
      !item.subscriptionSource &&
      !item.subTotalSource &&
      (item.totalSubX === null || item.totalSubX === 0)
    );
  const storedFreezeDecision = evaluateSubscriptionFreeze(item, nowMs);
  const isClosedFrozen = storedFreezeDecision.canFreeze && hasRealStoredSubscription;

  let loggedFreezeDeferred = false;
  const recordFreezeDeferred = (reason: string, subUpdatedAtMs: number | null): void => {
    if (!freezeDeferred || loggedFreezeDeferred) return;
    loggedFreezeDeferred = true;
    freezeDeferred.push({
      id: item.id,
      companyName: item.companyName,
      closeDate: item.closeDate,
      subUpdatedAtMs,
      reason
    });
  };

  const incomingDetailDays: DailySubscriptionEntry[] = subRecords.flatMap(
    (r) => r.dailySubscriptions ?? []
  );
  const incomingSubPath = subRecords.find(
    (r) => r.subscriptionPagePath && r.subscriptionPagePath.trim().length > 0
  )?.subscriptionPagePath?.trim();

  const applyEmpAndAnchorsToItem = (
    base: IpoBundleItem,
    options?: { allowEmpUpdate?: boolean; includeDailySource?: boolean }
  ): IpoBundleItem => {
    const allowEmp = options?.allowEmpUpdate ?? !isClosedFrozen;
    let nextEmpSubX = toNullableNonNegativeFiniteNumber(base.empSubX);
    let nextEmpShares =
      nextEmpSubX !== null ? toNullableNonNegativeFiniteNumber(base.empShares) : null;
    let nextEmpLots =
      nextEmpSubX !== null ? toNullableNonNegativeFiniteNumber(base.empLots) : null;
    let nextEmpPctOfTotal =
      nextEmpSubX !== null ? toNullableNonNegativeFiniteNumber(base.empPctOfTotal) : null;
    let empNewlyFetched = false;

    if (allowEmp && nextEmpSubX === null) {
      const empRec = subRecords.find(
        (r) => typeof r.empSubX === "number" && Number.isFinite(r.empSubX) && r.empSubX >= 0
      );
      if (empRec) {
        nextEmpSubX = empRec.empSubX!;
        nextEmpShares = toNullableNonNegativeFiniteNumber(empRec.empShares);
        nextEmpLots = toNullableNonNegativeFiniteNumber(empRec.empLots);
        nextEmpPctOfTotal = toNullableNonNegativeFiniteNumber(empRec.empPctOfTotal);
        empNewlyFetched = true;
      } else if (subRecords.some((r) => r.empNotFound === true)) {
        empNotFoundIds?.add(base.id);
      }
    }

    const storedAnchors = normalizeAnchorInvestorsList(base.anchorInvestors);
    let nextAnchors = storedAnchors;
    let anchorNewlyFetched = false;
    {
      let bestIncomingAnchors: AnchorInvestorEntry[] = [];
      for (const rec of subRecords) {
        if (!Array.isArray(rec.anchorInvestors)) continue;
        const normalized = normalizeAnchorInvestorsList(rec.anchorInvestors);
        if (normalized.length > bestIncomingAnchors.length) {
          bestIncomingAnchors = normalized;
        }
      }
      if (bestIncomingAnchors.length > storedAnchors.length) {
        nextAnchors = bestIncomingAnchors;
        anchorNewlyFetched = true;
      }
    }

    const nextAnchorTotalCr = computeAnchorTotalCr(nextAnchors);
    const nextAnchorCount = nextAnchors.length;
    if (empNewlyFetched) empFetchedIds?.add(base.id);
    if (anchorNewlyFetched) anchorFetchedIds?.add(base.id);

    const nextSubPath = base.subscriptionPagePath || incomingSubPath;
    const mergedSources =
      (empNewlyFetched || anchorNewlyFetched) && options?.includeDailySource !== false
        ? Array.from(
            new Set([...(base.sources ?? []).map(sanitizeSourceName), "investorgain_daily"])
          ).sort()
        : base.sources;

    return {
      ...base,
      ...(nextSubPath ? { subscriptionPagePath: nextSubPath } : {}),
      empSubX: nextEmpSubX,
      empShares: nextEmpShares,
      empLots: nextEmpLots,
      empPctOfTotal: nextEmpPctOfTotal,
      anchorInvestors: nextAnchors,
      anchorTotalCr: nextAnchorTotalCr,
      anchorCount: nextAnchorCount,
      sources: mergedSources
    };
  };

  const keptStoredDedup = new Set<string>();
  const recordKeptStored = (
    field: SubscriptionKeptStoredNotice["field"],
    stored: number,
    incoming: number,
    incomingSource?: string
  ): void => {
    if (!keptStored) return;
    const cleanIncomingSource = incomingSource ? sanitizeSourceName(incomingSource) : undefined;
    const dedupKey = `${item.id}:${field}:${cleanIncomingSource ?? ""}:${incoming}`;
    if (keptStoredDedup.has(dedupKey)) return;
    keptStoredDedup.add(dedupKey);
    const storedSourceLabel =
      item.subscriptionSource ??
      (item.subTotalSource ? sanitizeSourceName(item.subTotalSource) : undefined);
    keptStored.push({
      id: item.id,
      companyName: item.companyName,
      field,
      stored,
      incoming,
      ...(storedSourceLabel ? { storedSource: storedSourceLabel } : {}),
      ...(cleanIncomingSource ? { incomingSource: cleanIncomingSource } : {})
    });
  };

  const nseIgnoredDedup = new Set<string>();
  const toNseIgnoredValues = (
    rec: Pick<
      RawSubscriptionRecord,
      "totalSubX" | "qibSubX" | "bNiiSubX" | "sNiiSubX" | "niiSubX" | "retailSubX"
    >
  ): SubscriptionNseIgnoredNotice["values"] => ({
    totalSubX: toNullableFiniteNumber(rec.totalSubX),
    qibSubX: toNullableFiniteNumber(rec.qibSubX),
    bNiiSubX: toNullableFiniteNumber(rec.bNiiSubX),
    sNiiSubX: toNullableFiniteNumber(rec.sNiiSubX),
    niiSubX: toNullableFiniteNumber(rec.niiSubX),
    retailSubX: toNullableFiniteNumber(rec.retailSubX)
  });
  const recordNseIgnored = (
    source: string,
    values: SubscriptionNseIgnoredNotice["values"]
  ): void => {
    if (!nseIgnored) return;
    const cleanSource = sanitizeSourceName(source);
    const dedupKey = `${item.id}:${cleanSource}:${JSON.stringify(values)}`;
    if (nseIgnoredDedup.has(dedupKey)) return;
    nseIgnoredDedup.add(dedupKey);
    nseIgnored.push({
      id: item.id,
      companyName: item.companyName,
      source: cleanSource,
      values
    });
  };

  if (refreshPhase === "ineligible") {
    return applyEmpAndAnchorsToItem(item, { allowEmpUpdate: !isClosedFrozen });
  }

  // Non-closed (or closed without any stored value yet) frozen phase: allow daily backfill, EMP, and missing anchors
  if (!isClosedFrozen && refreshPhase === "frozen") {
    if (incomingDetailDays.length > 0 || (incomingSubPath && !item.subscriptionPagePath)) {
      const backfilledDaily = mergeDailySubscriptions(
        item.dailySubscriptions,
        incomingDetailDays,
        {
          qibSubX: item.qibSubX,
          bNiiSubX: item.bNiiSubX,
          sNiiSubX: item.sNiiSubX,
          niiSubX: item.niiSubX,
          retailSubX: item.retailSubX,
          totalSubX: item.totalSubX
        },
        {
          openDate: item.openDate,
          closeDate: item.closeDate,
          status: item.status
        },
        item.subUpdatedAtMs,
        nowMs
      );
      const nextSubPath = item.subscriptionPagePath || incomingSubPath;
      return applyEmpAndAnchorsToItem(
        {
          ...item,
          ...(nextSubPath ? { subscriptionPagePath: nextSubPath } : {}),
          ...(backfilledDaily.length > 0 ? { dailySubscriptions: backfilledDaily } : {})
        },
        { allowEmpUpdate: true }
      );
    }
    return applyEmpAndAnchorsToItem(item, { allowEmpUpdate: true });
  }

  // Closed IPO (closeDate < today IST) with stored non-null subscription values:
  // Frozen! Only a STRICTLY NEWER timestamp from the SAME source may replace fields,
  // and ONLY with non-null values (never downgrading or nulling out stored values).
  if (isClosedFrozen) {
    // When already frozen and no incoming subscription records arrived, return completely untouched
    // (while keeping normalized anchor/EMP defaults)
    if (subRecords.length === 0 && refreshPhase === "frozen") {
      return applyEmpAndAnchorsToItem(item, {
        allowEmpUpdate: false,
        includeDailySource: false
      });
    }

    const postCloseFlags: Partial<IpoBundleItem> = { subFrozen: true };
    if (refreshPhase === "post_close_next_morning" && didRunSubscriptionRefresh) {
      postCloseFlags.subNextMorningRefreshed = true;
    }

    const headlineCandidates = subRecords.filter((r) => r.source !== "investorgain_daily");
    const allTotalCandidatesForLog = headlineCandidates
      .filter((r) => typeof r.totalSubX === "number" && isValidSubscriptionValue(r.totalSubX))
      .map((r) => ({ source: sanitizeSourceName(r.source), totalSubX: r.totalSubX! }));

    // Log subscriptionKeptStored if another source sends a lower totalSubX than stored
    if (item.totalSubX !== null) {
      for (const rec of headlineCandidates) {
        if (isSameStoredSource(rec.source, item)) continue;
        if (
          typeof rec.totalSubX === "number" &&
          isValidSubscriptionValue(rec.totalSubX) &&
          rec.totalSubX < item.totalSubX
        ) {
          recordKeptStored("totalSubX", item.totalSubX, rec.totalSubX, rec.source);
        }
      }
    }

    // Log any incoming NSE records as ignored for headline even when closed/frozen
    for (const rec of headlineCandidates) {
      if (getSourceFamily(rec.source) === "nse" || Boolean(rec.isAuthoritative)) {
        recordNseIgnored(rec.source, toNseIgnoredValues(rec));
      }
    }

    // Only same-source InvestorGain records with a strictly newer timestamp are eligible to update frozen values
    const sameSourceNewerRecords = headlineCandidates
      .filter((rec) => {
        if (getSourceFamily(rec.source) !== "investorgain") return false;
        if (!isSameStoredSource(rec.source, item)) return false;
        if (rec.hasExplicitTimestamp === false && item.subUpdatedAtMs !== null) {
          return false;
        }
        const incomingTs = toNullableTimestampMs(rec.subUpdatedAtMs);
        if (incomingTs === null) return false;
        if (item.subUpdatedAtMs !== null && incomingTs <= item.subUpdatedAtMs) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const aHasCats = hasAnyCategoryValue(a) ? 0 : 1;
        const bHasCats = hasAnyCategoryValue(b) ? 0 : 1;
        if (aHasCats !== bHasCats) return aHasCats - bHasCats;
        if (b.subUpdatedAtMs !== a.subUpdatedAtMs) return b.subUpdatedAtMs - a.subUpdatedAtMs;
        return (b.totalSubX ?? -1) - (a.totalSubX ?? -1);
      });

    let updatedCandidate: SingleSourceSubscriptionSet | undefined;
    let winningRec: RawSubscriptionRecord | undefined;

    for (const rec of sameSourceNewerRecords) {
      if (
        !passesSingleSourceSanity(
          item,
          rec,
          storedHeadline,
          allTotalCandidatesForLog,
          inconsistencies
        )
      ) {
        continue;
      }
      const set = buildSingleSourceSet(rec, storedHeadline, nowMs);
      if (set.changed) {
        updatedCandidate = set;
        winningRec = rec;
        break;
      }
    }

    const finalQib = updatedCandidate ? (updatedCandidate.qibSubX ?? item.qibSubX) : item.qibSubX;
    const finalBNii = updatedCandidate
      ? (updatedCandidate.bNiiSubX ?? item.bNiiSubX)
      : item.bNiiSubX;
    const finalSNii = updatedCandidate
      ? (updatedCandidate.sNiiSubX ?? item.sNiiSubX)
      : item.sNiiSubX;
    const finalNii = updatedCandidate ? (updatedCandidate.niiSubX ?? item.niiSubX) : item.niiSubX;
    const finalRetail = updatedCandidate
      ? (updatedCandidate.retailSubX ?? item.retailSubX)
      : item.retailSubX;
    const finalEmployee = updatedCandidate
      ? (updatedCandidate.employeeSubX ?? item.employeeSubX)
      : item.employeeSubX;
    const finalTotal = updatedCandidate
      ? (updatedCandidate.totalSubX ?? item.totalSubX)
      : item.totalSubX;
    const finalSubUpdatedAtMs = updatedCandidate
      ? (updatedCandidate.updatedAtMs ?? item.subUpdatedAtMs)
      : item.subUpdatedAtMs;
    const finalSubTotalSource = updatedCandidate
      ? sanitizeSourceName(updatedCandidate.source)
      : item.subTotalSource
        ? sanitizeSourceName(item.subTotalSource)
        : undefined;
    const finalSubSource =
      (updatedCandidate ? toSubscriptionSource(updatedCandidate.source) : undefined) ??
      toSubscriptionSource(item.subscriptionSource) ??
      toSubscriptionSource(finalSubTotalSource);
    const finalSubScope =
      normalizeSubscriptionScope(item.subscriptionScope) ??
      (finalSubSource === "nse"
        ? "NSE_ONLY"
        : finalSubSource === "investorgain"
          ? item.boardType === "MAINBOARD"
            ? "COMBINED_NSE_BSE"
            : "COMPLETE"
          : undefined);

    const shouldMergeDaily =
      updatedCandidate !== undefined ||
      incomingDetailDays.length > 0 ||
      (refreshPhase === "post_close_next_morning" && didRunSubscriptionRefresh);
    const dailyBackfill = shouldMergeDaily
      ? mergeDailySubscriptions(
          item.dailySubscriptions,
          incomingDetailDays,
          {
            qibSubX: finalQib,
            bNiiSubX: finalBNii,
            sNiiSubX: finalSNii,
            niiSubX: finalNii,
            retailSubX: finalRetail,
            totalSubX: finalTotal
          },
          {
            openDate: item.openDate,
            closeDate: item.closeDate,
            status: item.status
          },
          finalSubUpdatedAtMs,
          nowMs
        )
      : item.dailySubscriptions ?? [];

    const nextSubPath = item.subscriptionPagePath || incomingSubPath;
    const usedSources: string[] = [];
    if (winningRec) usedSources.push(sanitizeSourceName(winningRec.source));
    if (incomingDetailDays.length > 0) usedSources.push("investorgain_daily");
    const mergedSources =
      usedSources.length > 0
        ? Array.from(new Set([...item.sources.map(sanitizeSourceName), ...usedSources])).sort()
        : item.sources;

    return applyEmpAndAnchorsToItem(
      {
        ...item,
        ...(nextSubPath ? { subscriptionPagePath: nextSubPath } : {}),
        qibSubX: finalQib,
        bNiiSubX: finalBNii,
        sNiiSubX: finalSNii,
        niiSubX: finalNii,
        retailSubX: finalRetail,
        employeeSubX: finalEmployee,
        totalSubX: finalTotal,
        subUpdatedAtMs: finalSubUpdatedAtMs,
        ...(finalSubTotalSource ? { subTotalSource: finalSubTotalSource } : {}),
        ...(finalSubSource ? { subscriptionSource: finalSubSource } : {}),
        ...(finalSubScope ? { subscriptionScope: finalSubScope } : {}),
        ...(dailyBackfill.length > 0 ? { dailySubscriptions: dailyBackfill } : {}),
        ...postCloseFlags,
        sources: mergedSources
      },
      { allowEmpUpdate: false }
    );
  }

  if (subRecords.length === 0) {
    if (closedBeforeToday && storedHasHeadline && !storedFreezeDecision.canFreeze) {
      recordFreezeDeferred(storedFreezeDecision.reason, item.subUpdatedAtMs);
    }
    if (!didRunSubscriptionRefresh) {
      if (item.subFrozen && !storedFreezeDecision.canFreeze) {
        const unfrozen = { ...item };
        delete unfrozen.subFrozen;
        return applyEmpAndAnchorsToItem(unfrozen, {
          allowEmpUpdate: false,
          includeDailySource: false
        });
      }
      return applyEmpAndAnchorsToItem(item, {
        allowEmpUpdate: false,
        includeDailySource: false
      });
    }
    const dailyFromExisting = mergeDailySubscriptions(
      item.dailySubscriptions,
      undefined,
      {
        qibSubX: item.qibSubX,
        bNiiSubX: item.bNiiSubX,
        sNiiSubX: item.sNiiSubX,
        niiSubX: item.niiSubX,
        retailSubX: item.retailSubX,
        totalSubX: item.totalSubX
      },
      {
        openDate: item.openDate,
        closeDate: item.closeDate,
        status: item.status
      },
      item.subUpdatedAtMs,
      nowMs
    );
    const dailyPatch =
      dailyFromExisting.length > 0 ? { dailySubscriptions: dailyFromExisting } : {};
    if (refreshPhase === "post_close_evening") {
      if (storedHasHeadline) {
        recordFreezeDeferred("close_date_not_before_today", item.subUpdatedAtMs);
      }
      const next: IpoBundleItem = { ...item, ...dailyPatch, subPostCloseEveningRefreshed: true };
      delete next.subFrozen;
      return applyEmpAndAnchorsToItem(next, { allowEmpUpdate: false, includeDailySource: false });
    }
    if (refreshPhase === "post_close_next_morning") {
      if (storedFreezeDecision.canFreeze) {
        return applyEmpAndAnchorsToItem(
          { ...item, ...dailyPatch, subNextMorningRefreshed: true, subFrozen: true },
          { allowEmpUpdate: false, includeDailySource: false }
        );
      }
      if (storedHasHeadline) {
        recordFreezeDeferred(storedFreezeDecision.reason, item.subUpdatedAtMs);
      }
      const next: IpoBundleItem = { ...item, ...dailyPatch };
      delete next.subFrozen;
      delete next.subNextMorningRefreshed;
      return applyEmpAndAnchorsToItem(next, { allowEmpUpdate: false, includeDailySource: false });
    }
    if (item.subFrozen && !storedFreezeDecision.canFreeze) {
      const next: IpoBundleItem = { ...item, ...dailyPatch };
      delete next.subFrozen;
      return applyEmpAndAnchorsToItem(next, { allowEmpUpdate: false, includeDailySource: false });
    }
    return applyEmpAndAnchorsToItem(
      dailyFromExisting.length > 0 ? { ...item, ...dailyPatch } : item,
      { allowEmpUpdate: false, includeDailySource: false }
    );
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
    .filter((r) => typeof r.totalSubX === "number" && isValidSubscriptionValue(r.totalSubX))
    .map((r) => ({ source: sanitizeSourceName(r.source), totalSubX: r.totalSubX! }));

  const storedIsIg = storedHasHeadline && isSameStoredSource("investorgain_subscription", item);

  // Split incoming records by source family (exclude investorgain_daily backfill from headline candidates)
  const rawIgRecords = subRecords.filter(
    (r) => getSourceFamily(r.source) === "investorgain" && r.source !== "investorgain_daily"
  );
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
      return (b.totalSubX ?? -1) - (a.totalSubX ?? -1);
    });
  const bestIgRec = saneIgRecords[0];
  const igSet = bestIgRec
    ? buildSingleSourceSet(bestIgRec, storedIsIg ? storedHeadline : undefined, nowMs)
    : undefined;
  const hasIg = Boolean(igSet && hasAnySubscriptionMetric(igSet));
  const effectiveIgRef: StoredSubscriptionValues | undefined = hasIg
    ? igSet
    : storedIsIg
      ? storedHeadline
      : undefined;

  // Evaluate NSE records: NEVER used as headline on Mainboard or SME.
  // - Mainboard: valid NSE goes ONLY to informational nseSubscription (scope: "NSE_ONLY");
  //   always log subscriptionNseIgnored.
  // - SME: all NSE / SM feed values are ignored as headline; raw bid counts on NSE_SME are
  //   kept only as informational nseSubscription (scope: "NSE_BIDS_ONLY"); always log subscriptionNseIgnored.
  const isNseSme = item.boardType === "SME" && smeExchange !== "BSE_SME";
  const allowNse = item.boardType === "MAINBOARD" || isNseSme;

  const nseSameSourceStored: StoredSubscriptionValues | undefined =
    item.boardType === "MAINBOARD"
      ? toStoredNseSnapshotValues(item.nseSubscription)
      : undefined;

  const sortedNseRecords = allowNse
    ? [...rawNseRecords].sort((a, b) => {
        // Prefer nse_bid_details (rich categories + explicit updateTime) over nse_subscription
        const aBid = a.source === "nse_bid_details" ? 0 : 1;
        const bBid = b.source === "nse_bid_details" ? 0 : 1;
        if (aBid !== bBid) return aBid - bBid;
        const aHasCats = hasAnyCategoryValue(a) ? 0 : 1;
        const bHasCats = hasAnyCategoryValue(b) ? 0 : 1;
        if (aHasCats !== bHasCats) return aHasCats - bHasCats;
        if (b.subUpdatedAtMs !== a.subUpdatedAtMs) return b.subUpdatedAtMs - a.subUpdatedAtMs;
        return (b.totalSubX ?? -1) - (a.totalSubX ?? -1);
      })
    : [];

  let bestNseRec: RawSubscriptionRecord | undefined;
  let validNseSet: SingleSourceSubscriptionSet | undefined;
  let smeBidsOnlyRec: RawSubscriptionRecord | undefined;

  if (item.boardType === "MAINBOARD") {
    for (const nseRec of sortedNseRecords) {
      const candidateNseSet = buildSingleSourceSet(nseRec, nseSameSourceStored, nowMs);
      if (!hasAnySubscriptionMetric(candidateNseSet) && !hasAnyNseBidCount(nseRec)) continue;

      recordNseIgnored(nseRec.source, toNseIgnoredValues(nseRec));

      const validation = validateNseSet(candidateNseSet, nseRec, effectiveIgRef);
      if (validation.valid) {
        if (!validNseSet) {
          bestNseRec = nseRec;
          validNseSet = candidateNseSet;
        }
        continue;
      }

      if (validation.inconsistency && inconsistencies) {
        inconsistencies.push({
          id: item.id,
          companyName: item.companyName,
          rejectedSource: candidateNseSet.source,
          rejectedTotalSubX: validation.inconsistency.rejectedTotalSubX,
          minCategory: validation.inconsistency.minCategory,
          maxCategory: validation.inconsistency.maxCategory,
          candidates: allTotalCandidatesForLog
        });
      }

      if (nseSetsRejected) {
        nseSetsRejected.push({
          id: item.id,
          companyName: item.companyName,
          ...(item.nseSymbol || nseRec.nseSymbol
            ? { nseSymbol: item.nseSymbol || nseRec.nseSymbol }
            : {}),
          source: candidateNseSet.source,
          reason: validation.reason ?? "invalid_nse_set",
          nseTotalSubX: candidateNseSet.totalSubX,
          igTotalSubX: effectiveIgRef?.totalSubX ?? null
        });
      }
    }
  } else {
    // SME (both NSE_SME and BSE_SME):
    // - NSE SM feed values are ALWAYS ignored as a headline (the feed has no reliable multiples).
    // - Use InvestorGain only; if InvestorGain has no row, headline stays null.
    // - For NSE_SME, preserve raw bid counts inside nseSubscription (scope: "NSE_BIDS_ONLY")
    //   and continue logging nseSetRejected when bid-details fail validity checks.
    for (const nseRec of rawNseRecords) {
      recordNseIgnored(nseRec.source, toNseIgnoredValues(nseRec));
    }

    if (isNseSme) {
      for (const nseRec of sortedNseRecords) {
        const isBidDetailsOrSm =
          nseRec.source === "nse_bid_details" || nseRec.nseSeries?.toUpperCase() === "SM";

        if (isBidDetailsOrSm) {
          if (!smeBidsOnlyRec && hasAnyNseBidCount(nseRec)) {
            smeBidsOnlyRec = nseRec;
          }
          const candidateNseSet = buildSingleSourceSet(nseRec, undefined, nowMs);
          if (hasAnySubscriptionMetric(candidateNseSet) || hasAnyNseBidCount(nseRec)) {
            const validation = validateNseSet(candidateNseSet, nseRec, effectiveIgRef);
            if (!validation.valid) {
              if (validation.inconsistency && inconsistencies) {
                inconsistencies.push({
                  id: item.id,
                  companyName: item.companyName,
                  rejectedSource: candidateNseSet.source,
                  rejectedTotalSubX: validation.inconsistency.rejectedTotalSubX,
                  minCategory: validation.inconsistency.minCategory,
                  maxCategory: validation.inconsistency.maxCategory,
                  candidates: allTotalCandidatesForLog
                });
              }
              if (nseSetsRejected) {
                nseSetsRejected.push({
                  id: item.id,
                  companyName: item.companyName,
                  ...(item.nseSymbol || nseRec.nseSymbol
                    ? { nseSymbol: item.nseSymbol || nseRec.nseSymbol }
                    : {}),
                  source: candidateNseSet.source,
                  reason: validation.reason ?? "invalid_nse_set",
                  nseTotalSubX: candidateNseSet.totalSubX,
                  igTotalSubX: effectiveIgRef?.totalSubX ?? null
                });
              }
            }
          }
        }
      }
    }
  }

  const hasValidNse = Boolean(validNseSet && hasAnySubscriptionMetric(validNseSet));

  // Headline output fields (default to existing stored values)
  let qibSubX: number | null = item.qibSubX;
  let bNiiSubX: number | null = item.bNiiSubX;
  let sNiiSubX: number | null = item.sNiiSubX;
  let niiSubX: number | null = item.niiSubX;
  let retailSubX: number | null = item.retailSubX;
  let employeeSubX: number | null = item.employeeSubX;
  let totalSubX: number | null = item.totalSubX;
  let subUpdatedAtMs: number | null = item.subUpdatedAtMs;
  let subTotalSource: string | undefined = item.subTotalSource
    ? sanitizeSourceName(item.subTotalSource)
    : undefined;
  let subscriptionSource: SubscriptionSource | null | undefined =
    toSubscriptionSource(item.subscriptionSource) ?? toSubscriptionSource(subTotalSource);
  let subscriptionScope: SubscriptionScope | undefined = normalizeSubscriptionScope(
    item.subscriptionScope
  );
  let nseSubscription: NseSubscriptionSnapshot | undefined = item.nseSubscription;

  /**
   * Applies a single-source headline set while strictly enforcing:
   * 1. A null/undefined/"unknown" incoming value NEVER overwrites a stored non-null value.
   * 2. A lower totalSubX from another source NEVER replaces a higher stored total (logs subscriptionKeptStored).
   * 3. subUpdatedAtMs, subscriptionSource, and subscriptionScope stay coupled with the winning values.
   */
  const applyHeadlineSet = (set: SingleSourceSubscriptionSet, scope: SubscriptionScope) => {
    if (!hasAnySubscriptionMetric(set)) return;

    const isDifferentFromStored =
      storedHasHeadline && !isSameStoredSource(set.source, item);

    if (isDifferentFromStored) {
      if (item.totalSubX !== null && set.totalSubX !== null && set.totalSubX < item.totalSubX) {
        recordKeptStored("totalSubX", item.totalSubX, set.totalSubX, set.source);
        return;
      }
      if (item.totalSubX !== null && set.totalSubX === null) {
        // Incoming null total from another source cannot overwrite stored non-null total or steal its metadata
        return;
      }
    } else if (
      closedBeforeToday &&
      storedHasHeadline &&
      item.subUpdatedAtMs !== null &&
      set.updatedAtMs !== null &&
      set.updatedAtMs < item.subUpdatedAtMs
    ) {
      // Never downgrade a closed IPO's stored subscription to a strictly older timestamp
      return;
    }

    const storedWasFetched =
      item.subUpdatedAtMs !== null ||
      Boolean(item.subscriptionSource || item.subTotalSource);
    const keepIfFetchedOrPositive = (
      incomingVal: number | null,
      storedVal: number | null
    ): number | null => {
      if (incomingVal !== null) return incomingVal;
      if (storedVal === null) return null;
      return storedVal > 0 || storedWasFetched ? storedVal : null;
    };

    qibSubX = keepIfFetchedOrPositive(set.qibSubX, qibSubX);
    bNiiSubX = keepIfFetchedOrPositive(set.bNiiSubX, bNiiSubX);
    sNiiSubX = keepIfFetchedOrPositive(set.sNiiSubX, sNiiSubX);
    niiSubX = keepIfFetchedOrPositive(set.niiSubX, niiSubX);
    retailSubX = keepIfFetchedOrPositive(set.retailSubX, retailSubX);
    employeeSubX = keepIfFetchedOrPositive(set.employeeSubX, employeeSubX);
    totalSubX = keepIfFetchedOrPositive(set.totalSubX, totalSubX);
    subUpdatedAtMs = set.updatedAtMs !== null ? set.updatedAtMs : subUpdatedAtMs;
    subTotalSource = sanitizeSourceName(set.source);
    subscriptionSource = toSubscriptionSource(set.source) ?? subscriptionSource;
    subscriptionScope = normalizeSubscriptionScope(scope) ?? subscriptionScope;
  };

  if (item.boardType === "MAINBOARD") {
    // Update informational NSE_ONLY snapshot whenever we have a valid NSE set.
    // NSE NEVER becomes or replaces the headline, even when higher or newer than InvestorGain.
    if (hasValidNse && validNseSet) {
      nseSubscription = {
        totalSubX: validNseSet.totalSubX,
        qibSubX: validNseSet.qibSubX,
        bNiiSubX: validNseSet.bNiiSubX,
        sNiiSubX: validNseSet.sNiiSubX,
        niiSubX: validNseSet.niiSubX,
        retailSubX: validNseSet.retailSubX,
        updatedAtMs: validNseSet.updatedAtMs,
        scope: "NSE_ONLY"
      };
    }

    if (hasIg && igSet) {
      applyHeadlineSet(igSet, "COMBINED_NSE_BSE");
    }

    // Informational merge_conflict only when comparing combined IG headline vs NSE_ONLY (>10% diff)
    if (hasValidNse && validNseSet) {
      const headlineTotal = hasIg && igSet ? igSet.totalSubX : storedIsIg ? item.totalSubX : null;
      const headlineSource = sanitizeSourceName(
        igSet?.source ?? item.subTotalSource ?? "investorgain_subscription"
      );
      if (
        headlineTotal !== null &&
        validNseSet.totalSubX !== null &&
        headlineTotal > 0 &&
        validNseSet.totalSubX > 0 &&
        differsByOverTenPercent(headlineTotal, validNseSet.totalSubX) &&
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
            { source: validNseSet.source, value: String(validNseSet.totalSubX) }
          ]
        });
      }
    }
  } else {
    // SME (both NSE SME and BSE SME):
    // - Headline ALWAYS comes from InvestorGain only (`subscriptionScope: "COMPLETE"`).
    // - NSE SM feed values are ignored as a headline; if InvestorGain has no row, headline stays null.
    // - Raw bid counts (if any) are kept only as informational `nseSubscription` with `scope: "NSE_BIDS_ONLY"`.
    if (isNseSme && smeBidsOnlyRec) {
      nseSubscription = buildNseBidsOnlySnapshot(smeBidsOnlyRec, item.nseSubscription, nowMs);
    }

    if (hasIg && igSet) {
      applyHeadlineSet(igSet, "COMPLETE");
    }
  }

  // Rule 4: Never write a source label / scope / timestamp alongside all-null subscription values
  const finalHasAnyMetric =
    totalSubX !== null ||
    qibSubX !== null ||
    bNiiSubX !== null ||
    sNiiSubX !== null ||
    niiSubX !== null ||
    retailSubX !== null ||
    employeeSubX !== null;

  if (!finalHasAnyMetric) {
    subUpdatedAtMs = null;
    subTotalSource = undefined;
    subscriptionSource = undefined;
    subscriptionScope = undefined;
  }

  const nseSymbol =
    item.nseSymbol ||
    subRecords.find((r) => r.nseSymbol && r.nseSymbol.trim().length > 0)?.nseSymbol;

  const investorgainId =
    item.investorgainId ||
    subRecords.find((r) => r.investorgainId && r.investorgainId.trim().length > 0)?.investorgainId;

  const subscriptionPagePath = item.subscriptionPagePath || incomingSubPath;

  const mergedDailySubscriptions = mergeDailySubscriptions(
    item.dailySubscriptions,
    incomingDetailDays,
    {
      qibSubX,
      bNiiSubX,
      sNiiSubX,
      niiSubX,
      retailSubX,
      totalSubX
    },
    {
      openDate: item.openDate,
      closeDate: item.closeDate,
      status: item.status
    },
    subUpdatedAtMs,
    nowMs
  );

  const usedSources: string[] = [];
  if (bestIgRec) usedSources.push(sanitizeSourceName(bestIgRec.source));
  if (bestNseRec) usedSources.push(sanitizeSourceName(bestNseRec.source));
  if (smeBidsOnlyRec) usedSources.push(sanitizeSourceName(smeBidsOnlyRec.source));
  if (incomingDetailDays.length > 0) usedSources.push("investorgain_daily");
  const mergedSources = Array.from(
    new Set([...item.sources.map(sanitizeSourceName), ...usedSources])
  ).sort();

  const resultFreezeDecision = evaluateSubscriptionFreeze(
    {
      closeDate: item.closeDate,
      subUpdatedAtMs,
      totalSubX,
      qibSubX,
      bNiiSubX,
      sNiiSubX,
      niiSubX,
      retailSubX,
      employeeSubX
    },
    nowMs
  );

  const postCloseFlags: Partial<IpoBundleItem> = {};
  if (refreshPhase === "post_close_evening") {
    postCloseFlags.subPostCloseEveningRefreshed = true;
    if (finalHasAnyMetric) {
      recordFreezeDeferred("close_date_not_before_today", subUpdatedAtMs);
    }
  } else if (refreshPhase === "post_close_next_morning") {
    if (resultFreezeDecision.canFreeze) {
      postCloseFlags.subNextMorningRefreshed = true;
      postCloseFlags.subFrozen = true;
    } else if (finalHasAnyMetric) {
      recordFreezeDeferred(resultFreezeDecision.reason, subUpdatedAtMs);
    }
  } else if (closedBeforeToday && finalHasAnyMetric) {
    if (resultFreezeDecision.canFreeze) {
      postCloseFlags.subFrozen = true;
    } else {
      recordFreezeDeferred(resultFreezeDecision.reason, subUpdatedAtMs);
    }
  }

  const result: IpoBundleItem = {
    ...item,
    ...(smeExchange ? { smeExchange } : {}),
    ...(nseSymbol ? { nseSymbol } : {}),
    ...(investorgainId ? { investorgainId } : {}),
    ...(subscriptionPagePath ? { subscriptionPagePath } : {}),
    qibSubX,
    bNiiSubX,
    sNiiSubX,
    niiSubX,
    retailSubX,
    employeeSubX,
    totalSubX,
    subUpdatedAtMs,
    ...(subTotalSource ? { subTotalSource } : {}),
    ...(subscriptionSource ? { subscriptionSource } : {}),
    ...(subscriptionScope ? { subscriptionScope } : {}),
    ...(nseSubscription ? { nseSubscription } : {}),
    ...(mergedDailySubscriptions.length > 0
      ? { dailySubscriptions: mergedDailySubscriptions }
      : {}),
    ...postCloseFlags,
    sources: mergedSources
  };
  if (!resultFreezeDecision.canFreeze) {
    delete result.subFrozen;
    if (refreshPhase === "post_close_next_morning") {
      delete result.subNextMorningRefreshed;
    }
  }
  if (!finalHasAnyMetric) {
    delete result.subTotalSource;
    delete result.subscriptionSource;
    delete result.subscriptionScope;
  }
  return applyEmpAndAnchorsToItem(result, { allowEmpUpdate: !isClosedFrozen });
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
 * - Never purges an item whose `listingDate` is on or before today (IST), or within the last 14 days.
 * - Otherwise purges ONLY items whose `companyName` contains "[email", "protected", "@", or "%",
 *   or ends with "IPO".
 */
export function isJunkStoredItem(
  item: Pick<IpoBundleItem, "companyName" | "openDate" | "closeDate" | "allotmentDate" | "listingDate">,
  nowMs: number = Date.now()
): boolean {
  const listMs = parseFlexibleDateMs(item.listingDate, nowMs);
  if (listMs !== null) {
    const today = startOfIstDayMs(nowMs);
    const daysSinceListing = Math.round((today - listMs) / DAY_MS);
    if (
      listMs <= today ||
      (daysSinceListing >= 0 && daysSinceListing <= RECENTLY_LISTED_WINDOW_DAYS)
    ) {
      return false;
    }
  }

  return isJunkCompanyName(item.companyName);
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
  if ((item.openDate ?? "").trim()) score += 2;
  if ((item.closeDate ?? "").trim()) score += 2;
  if (item.priceLow > 0 && item.priceHigh > item.priceLow) {
    score += 4;
  } else if (item.priceHigh > 0) {
    score += 2;
  }
  if (item.lotSize > 0) score += 2;
  if (item.issueSizeCr > 0) score += 2;
  if (item.listingPrice !== undefined && item.listingPrice > 0) score += 1;
  if ((item.allotmentDate ?? "").trim()) score += 1;
  if ((item.listingDate ?? "").trim()) score += 1;
  if ((item.registrarName ?? "").trim()) score += 1;
  if (item.totalSubX != null && item.totalSubX > 0) score += 2;
  if (item.qibSubX != null && item.qibSubX > 0) score += 1;
  if (item.niiSubX != null && item.niiSubX > 0) score += 1;
  if (item.retailSubX != null && item.retailSubX > 0) score += 1;
  if (item.nseSymbol) score += 1;
  if (item.investorgainId) score += 1;
  score += Math.min((item.sources ?? []).length, 4);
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

export function mergeDuplicateBundleItems(rawA: IpoBundleItem, rawB: IpoBundleItem): IpoBundleItem {
  const a = normalizeStoredSubscriptionFields(rawA);
  const b = normalizeStoredSubscriptionFields(rawB);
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

  if (primary.status === "LISTED" || secondary.status === "LISTED") {
    const resolvedListingPrice =
      primary.listingPrice !== undefined && primary.listingPrice > 0
        ? primary.listingPrice
        : secondary.listingPrice !== undefined && secondary.listingPrice > 0
          ? secondary.listingPrice
          : undefined;
    const mergedLiteSources = Array.from(
      new Set([
        ...(primary.sources ?? []).map(sanitizeSourceName),
        ...(secondary.sources ?? []).map(sanitizeSourceName)
      ])
    ).sort();
    const resolvedLogoUrl =
      sanitizeStoredLogoUrl(primary.logoUrl) ?? sanitizeStoredLogoUrl(secondary.logoUrl);
    return toListedLiteItem({
      ...primary,
      id: primary.id || secondary.id,
      companyName,
      boardType: primary.boardType,
      status: "LISTED",
      listingDate: (primary.listingDate ?? "").trim() || (secondary.listingDate ?? "").trim(),
      priceHigh: primary.priceHigh > 0 ? primary.priceHigh : secondary.priceHigh,
      ...(resolvedListingPrice !== undefined ? { listingPrice: resolvedListingPrice } : {}),
      ...(resolvedLogoUrl ? { logoUrl: resolvedLogoUrl } : {}),
      sources: mergedLiteSources
    });
  }

  const primaryHasRealBand = isRealPriceBand(primary.priceLow, primary.priceHigh);
  const secondaryHasRealBand = isRealPriceBand(secondary.priceLow, secondary.priceHigh);
  const primaryHistory = resolveStoredLastRealBand(primary);
  const secondaryHistory = resolveStoredLastRealBand(secondary);
  let priceLow: number;
  let priceHigh: number;
  let lastRealPriceLow: number;
  let lastRealPriceHigh: number;
  let priceBandIncomplete: boolean | undefined;
  if (primaryHasRealBand) {
    priceLow = primary.priceLow;
    priceHigh = primary.priceHigh;
    lastRealPriceLow = primary.priceLow;
    lastRealPriceHigh = primary.priceHigh;
  } else if (secondaryHasRealBand) {
    priceLow = secondary.priceLow;
    priceHigh = secondary.priceHigh;
    lastRealPriceLow = secondary.priceLow;
    lastRealPriceHigh = secondary.priceHigh;
  } else if (primaryHistory.lastRealPriceLow > 0) {
    priceLow = primaryHistory.lastRealPriceLow;
    priceHigh = primaryHistory.lastRealPriceHigh;
    lastRealPriceLow = primaryHistory.lastRealPriceLow;
    lastRealPriceHigh = primaryHistory.lastRealPriceHigh;
  } else if (secondaryHistory.lastRealPriceLow > 0) {
    priceLow = secondaryHistory.lastRealPriceLow;
    priceHigh = secondaryHistory.lastRealPriceHigh;
    lastRealPriceLow = secondaryHistory.lastRealPriceLow;
    lastRealPriceHigh = secondaryHistory.lastRealPriceHigh;
  } else {
    priceLow = primary.priceLow > 0 ? primary.priceLow : secondary.priceLow;
    priceHigh = primary.priceHigh > 0 ? primary.priceHigh : secondary.priceHigh;
    lastRealPriceLow = 0;
    lastRealPriceHigh = 0;
    priceBandIncomplete =
      primary.priceBandIncomplete || secondary.priceBandIncomplete || undefined;
  }

  const resolvedListingPrice =
    primary.listingPrice !== undefined && primary.listingPrice > 0
      ? primary.listingPrice
      : secondary.listingPrice !== undefined && secondary.listingPrice > 0
        ? secondary.listingPrice
        : undefined;

  const pickKnownSub = (p: number | null | undefined, s: number | null | undefined): number | null => {
    const pv = p ?? null;
    const sv = s ?? null;
    if (pv !== null && sv !== null) return Math.max(pv, sv);
    return pv !== null ? pv : sv;
  };

  const pickKnownTs = (p: number | null | undefined, s: number | null | undefined): number | null => {
    const pv = p ?? null;
    const sv = s ?? null;
    if (pv !== null && sv !== null) return Math.max(pv, sv);
    return pv !== null ? pv : sv;
  };

  const qibSubX = pickKnownSub(primary.qibSubX, secondary.qibSubX);
  const bNiiSubX = pickKnownSub(primary.bNiiSubX, secondary.bNiiSubX);
  const sNiiSubX = pickKnownSub(primary.sNiiSubX, secondary.sNiiSubX);
  const niiSubX = pickKnownSub(primary.niiSubX, secondary.niiSubX);
  const retailSubX = pickKnownSub(primary.retailSubX, secondary.retailSubX);
  const employeeSubX = pickKnownSub(primary.employeeSubX, secondary.employeeSubX);
  const totalSubX = pickKnownSub(primary.totalSubX, secondary.totalSubX);
  const primaryEmpSubX = toNullableNonNegativeFiniteNumber(primary.empSubX);
  const secondaryEmpSubX = toNullableNonNegativeFiniteNumber(secondary.empSubX);
  const empOwner =
    primaryEmpSubX !== null
      ? primary
      : secondaryEmpSubX !== null
        ? secondary
        : primary;
  const mergedEmpSubX = toNullableNonNegativeFiniteNumber(empOwner.empSubX);
  const mergedEmpShares =
    mergedEmpSubX !== null ? toNullableNonNegativeFiniteNumber(empOwner.empShares) : null;
  const mergedEmpLots =
    mergedEmpSubX !== null ? toNullableNonNegativeFiniteNumber(empOwner.empLots) : null;
  const mergedEmpPctOfTotal =
    mergedEmpSubX !== null ? toNullableNonNegativeFiniteNumber(empOwner.empPctOfTotal) : null;

  const primaryAnchors = normalizeAnchorInvestorsList(primary.anchorInvestors);
  const secondaryAnchors = normalizeAnchorInvestorsList(secondary.anchorInvestors);
  const mergedAnchorInvestors =
    primaryAnchors.length >= secondaryAnchors.length ? primaryAnchors : secondaryAnchors;
  const mergedAnchorTotalCr = computeAnchorTotalCr(mergedAnchorInvestors);
  const mergedAnchorCount = mergedAnchorInvestors.length;

  const mergedHasAnySubMetric =
    totalSubX !== null ||
    qibSubX !== null ||
    bNiiSubX !== null ||
    sNiiSubX !== null ||
    niiSubX !== null ||
    retailSubX !== null ||
    employeeSubX !== null;

  // Keep subUpdatedAtMs, subscriptionSource, and subscriptionScope together with the owner of the winning value
  const secondaryOwnsTotal =
    secondary.totalSubX !== null &&
    (primary.totalSubX === null || secondary.totalSubX > primary.totalSubX);
  const subOwner = secondaryOwnsTotal ? secondary : primary;
  const subFallbackOwner = secondaryOwnsTotal ? primary : secondary;

  const rawSubTotalSource = mergedHasAnySubMetric
    ? subOwner.subTotalSource || subFallbackOwner.subTotalSource
    : undefined;
  const subTotalSource = rawSubTotalSource ? sanitizeSourceName(rawSubTotalSource) : undefined;
  const mergedSubscriptionSource = mergedHasAnySubMetric
    ? toSubscriptionSource(subOwner.subscriptionSource) ??
      toSubscriptionSource(subOwner.subTotalSource) ??
      toSubscriptionSource(subFallbackOwner.subscriptionSource) ??
      toSubscriptionSource(subTotalSource)
    : undefined;

  const mergedSmeExchange =
    primary.boardType === "SME"
      ? primary.smeExchange || secondary.smeExchange
      : undefined;
  const mergedSubscriptionScope = mergedHasAnySubMetric
    ? normalizeSubscriptionScope(subOwner.subscriptionScope) ??
      normalizeSubscriptionScope(subFallbackOwner.subscriptionScope)
    : undefined;
  const mergedSubUpdatedAtMs = mergedHasAnySubMetric
    ? subOwner.subUpdatedAtMs ?? pickKnownTs(primary.subUpdatedAtMs, secondary.subUpdatedAtMs)
    : null;
  const mergedNseSubscription =
    primary.nseSubscription && secondary.nseSubscription
      ? (secondary.nseSubscription.updatedAtMs ?? -1) >
        (primary.nseSubscription.updatedAtMs ?? -1)
        ? secondary.nseSubscription
        : primary.nseSubscription
      : primary.nseSubscription || secondary.nseSubscription;

  const mergedDailySubscriptions = normalizeDailySubscriptionsList([
    ...(primary.dailySubscriptions ?? []),
    ...(secondary.dailySubscriptions ?? [])
  ]);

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
    lastRealPriceLow,
    lastRealPriceHigh,
    ...(resolvedListingPrice !== undefined ? { listingPrice: resolvedListingPrice } : {}),
    lotSize: primary.lotSize > 0 ? primary.lotSize : secondary.lotSize,
    issueSizeCr:
      primary.issueSizeCr > 0 && secondary.issueSizeCr > 0
        ? Math.max(primary.issueSizeCr, secondary.issueSizeCr)
        : primary.issueSizeCr > 0
          ? primary.issueSizeCr
          : secondary.issueSizeCr,
    qibSubX,
    bNiiSubX,
    sNiiSubX,
    niiSubX,
    retailSubX,
    employeeSubX,
    empSubX: mergedEmpSubX,
    empShares: mergedEmpShares,
    empLots: mergedEmpLots,
    empPctOfTotal: mergedEmpPctOfTotal,
    totalSubX,
    subUpdatedAtMs: mergedSubUpdatedAtMs,
    anchorInvestors: mergedAnchorInvestors,
    anchorTotalCr: mergedAnchorTotalCr,
    anchorCount: mergedAnchorCount,
    ...(subTotalSource ? { subTotalSource } : {}),
    ...(mergedSubscriptionSource ? { subscriptionSource: mergedSubscriptionSource } : {}),
    ...(mergedSubscriptionScope ? { subscriptionScope: mergedSubscriptionScope } : {}),
    ...(mergedNseSubscription ? { nseSubscription: mergedNseSubscription } : {}),
    ...(mergedDailySubscriptions.length > 0
      ? { dailySubscriptions: mergedDailySubscriptions }
      : {}),
    ...(primary.subPostCloseEveningRefreshed || secondary.subPostCloseEveningRefreshed
      ? { subPostCloseEveningRefreshed: true }
      : {}),
    ...(primary.subNextMorningRefreshed || secondary.subNextMorningRefreshed
      ? { subNextMorningRefreshed: true }
      : {}),
    ...(primary.subFrozen || secondary.subFrozen ? { subFrozen: true } : {}),
    ...mergeRegistrarPair(primary, secondary),
    ...(primary.nseSymbol || secondary.nseSymbol
      ? { nseSymbol: primary.nseSymbol || secondary.nseSymbol }
      : {}),
    ...(primary.investorgainId || secondary.investorgainId
      ? { investorgainId: primary.investorgainId || secondary.investorgainId }
      : {}),
    ...(primary.subscriptionPagePath || secondary.subscriptionPagePath
      ? { subscriptionPagePath: primary.subscriptionPagePath || secondary.subscriptionPagePath }
      : {}),
    sources: Array.from(
      new Set([
        ...primary.sources.map(sanitizeSourceName),
        ...secondary.sources.map(sanitizeSourceName)
      ])
    ).sort(),
    lastSeenAtMs: Math.max(primary.lastSeenAtMs ?? 0, secondary.lastSeenAtMs ?? 0) || undefined
  });
  const mergedDrhp =
    sanitizeAllowedOfferDocumentUrl(primary.drhpUrl) ||
    sanitizeAllowedOfferDocumentUrl(secondary.drhpUrl);
  const mergedRhp =
    sanitizeAllowedOfferDocumentUrl(primary.rhpUrl) ||
    sanitizeAllowedOfferDocumentUrl(secondary.rhpUrl);
  const mergedProspectus =
    sanitizeAllowedOfferDocumentUrl(primary.prospectusUrl) ||
    sanitizeAllowedOfferDocumentUrl(secondary.prospectusUrl);
  const hasAnyDoc = Boolean(mergedDrhp || mergedRhp || mergedProspectus);
  const mergedDocsUpdatedAt =
    Math.max(primary.documentsUpdatedAtMs ?? 0, secondary.documentsUpdatedAtMs ?? 0) || null;
  merged.drhpUrl = mergedDrhp;
  merged.rhpUrl = mergedRhp;
  merged.prospectusUrl = mergedProspectus;
  merged.documentsSource = hasAnyDoc
    ? deriveOfferDocumentSourceFromUrls({
        drhpUrl: mergedDrhp,
        rhpUrl: mergedRhp,
        prospectusUrl: mergedProspectus
      })
    : "";
  merged.documentsUpdatedAtMs = hasAnyDoc ? mergedDocsUpdatedAt : null;
  if (hasAnyDoc) {
    const mergedDocFormat = primary.docFormat ?? secondary.docFormat;
    if (mergedDocFormat === "pdf" || mergedDocFormat === "zip") {
      merged.docFormat = mergedDocFormat;
    }
  } else {
    delete merged.docFormat;
  }
  if (primary.businessOverview?.text?.trim()) {
    merged.businessOverview = primary.businessOverview;
  } else if (secondary.businessOverview?.text?.trim()) {
    merged.businessOverview = secondary.businessOverview;
  }
  if (primary.objectsOfIssue && primary.objectsOfIssue.length > 0) {
    merged.objectsOfIssue = primary.objectsOfIssue;
  } else if (secondary.objectsOfIssue && secondary.objectsOfIssue.length > 0) {
    merged.objectsOfIssue = secondary.objectsOfIssue;
  } else if (Array.isArray(primary.objectsOfIssue)) {
    merged.objectsOfIssue = primary.objectsOfIssue;
  } else if (Array.isArray(secondary.objectsOfIssue)) {
    merged.objectsOfIssue = secondary.objectsOfIssue;
  }
  if (primary.faceValue !== undefined) {
    merged.faceValue = primary.faceValue;
  } else if (secondary.faceValue !== undefined) {
    merged.faceValue = secondary.faceValue;
  }
  if (primary.freshIssueCr !== undefined) {
    merged.freshIssueCr = primary.freshIssueCr;
  } else if (secondary.freshIssueCr !== undefined) {
    merged.freshIssueCr = secondary.freshIssueCr;
  }
  if (primary.ofsCr !== undefined) {
    merged.ofsCr = primary.ofsCr;
  } else if (secondary.ofsCr !== undefined) {
    merged.ofsCr = secondary.ofsCr;
  }
  if (primary.brlms && primary.brlms.length > 0) {
    merged.brlms = primary.brlms;
  } else if (secondary.brlms && secondary.brlms.length > 0) {
    merged.brlms = secondary.brlms;
  }
  if (primary.bidCloseTimeIst?.trim()) {
    merged.bidCloseTimeIst = primary.bidCloseTimeIst.trim();
  } else if (secondary.bidCloseTimeIst?.trim()) {
    merged.bidCloseTimeIst = secondary.bidCloseTimeIst.trim();
  }
  if (primary.upiCutoffTimeIst?.trim()) {
    merged.upiCutoffTimeIst = primary.upiCutoffTimeIst.trim();
  } else if (secondary.upiCutoffTimeIst?.trim()) {
    merged.upiCutoffTimeIst = secondary.upiCutoffTimeIst.trim();
  }
  const mergedLogoUrl =
    sanitizeStoredLogoUrl(primary.logoUrl) ?? sanitizeStoredLogoUrl(secondary.logoUrl);
  if (mergedLogoUrl) {
    merged.logoUrl = mergedLogoUrl;
  } else {
    delete merged.logoUrl;
  }
  if (!mergedHasAnySubMetric) {
    delete merged.subTotalSource;
    delete merged.subscriptionSource;
    delete merged.subscriptionScope;
  }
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

  for (const rawItem of items) {
    const item = normalizeStoredSubscriptionFields(rawItem);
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
      deduped.push({ ...item, sources: [...item.sources] });
    }
  }

  return { items: deduped, duplicatesMerged };
}

function mergeRegistrarPair(
  primary: Pick<IpoBundleItem, "registrarName" | "registrarUrl">,
  secondary: Pick<IpoBundleItem, "registrarName" | "registrarUrl">
): { registrarName: string; registrarUrl: string } {
  const fromPrimary = resolveRegistrarFromFields(primary.registrarName, primary.registrarUrl);
  if (fromPrimary) {
    return { registrarName: fromPrimary.name, registrarUrl: fromPrimary.portalUrl };
  }
  const fromSecondary = resolveRegistrarFromFields(secondary.registrarName, secondary.registrarUrl);
  if (fromSecondary) {
    return { registrarName: fromSecondary.name, registrarUrl: fromSecondary.portalUrl };
  }
  return { registrarName: "", registrarUrl: "" };
}

function resolveRegistrarFromRecords(records: RawIpoRecord[]): RegistrarEntry | null {
  const ordered = [...records].sort((a, b) => {
    const prioDiff =
      getSourcePriority(a.source, a.isAuthoritative) -
      getSourcePriority(b.source, b.isAuthoritative);
    if (prioDiff !== 0) return prioDiff;
    return a.source.localeCompare(b.source);
  });

  for (const rec of ordered) {
    const matched = resolveRegistrarFromFields(rec.registrarName, rec.registrarUrl);
    if (matched) return matched;
  }
  return null;
}

/**
 * Canonicalizes every override key on load using the same `canonicalComparisonName`
 * used by the merge so human company names like "Foodlink F&B Holdings" match
 * "Foodlink F&B Holdings (India) Limited".
 */
export function canonicalizeOverridesOnLoad(
  overrides: readonly IpoOverrideRecord[]
): IpoOverrideRecord[] {
  return overrides.map((ov) => {
    const rawKey =
      ov.canonicalKey?.trim() ||
      ov.companyName?.trim() ||
      ov.normalizedKey?.trim() ||
      ov.targetIpoId?.trim() ||
      ov.id?.trim() ||
      "";
    const canonicalKey = canonicalComparisonName(rawKey) || undefined;
    return canonicalKey ? { ...ov, canonicalKey } : ov;
  });
}

interface OverrideLookup {
  byExactId: Map<string, IpoOverrideRecord>;
  byCanonicalKey: Map<string, IpoOverrideRecord>;
  byCompactCanonicalKey: Map<string, IpoOverrideRecord>;
  publishedList: IpoOverrideRecord[];
}

function buildOverrideLookup(
  overrides: readonly IpoOverrideRecord[],
  options: { requireExplicitPublished?: boolean } = {}
): OverrideLookup {
  const byExactId = new Map<string, IpoOverrideRecord>();
  const byCanonicalKey = new Map<string, IpoOverrideRecord>();
  const byCompactCanonicalKey = new Map<string, IpoOverrideRecord>();
  const publishedList: IpoOverrideRecord[] = [];

  for (const ov of canonicalizeOverridesOnLoad(overrides)) {
    if (options.requireExplicitPublished) {
      if (ov.published !== true) continue;
    } else if (ov.published === false) {
      continue;
    }
    publishedList.push(ov);

    const exactIds = [ov.targetIpoId, ov.id];
    for (const rawId of exactIds) {
      const trimmed = rawId?.trim();
      if (trimmed && !byExactId.has(trimmed)) {
        byExactId.set(trimmed, ov);
      }
    }

    const nameKeys = [
      ov.canonicalKey,
      ov.companyName,
      ov.normalizedKey,
      ov.targetIpoId?.replace(/-(?:mainboard|sme)$/i, ""),
      ov.id?.replace(/-(?:mainboard|sme)$/i, ""),
      ov.targetIpoId,
      ov.id
    ];
    for (const rawKey of nameKeys) {
      const trimmed = rawKey?.trim();
      if (!trimmed) continue;
      const canonical = canonicalComparisonName(trimmed);
      if (canonical) {
        if (!byCanonicalKey.has(canonical)) {
          byCanonicalKey.set(canonical, ov);
        }
        const compact = canonical.replace(/\s+/g, "");
        if (compact && !byCompactCanonicalKey.has(compact)) {
          byCompactCanonicalKey.set(compact, ov);
        }
      }
    }
  }

  return { byExactId, byCanonicalKey, byCompactCanonicalKey, publishedList };
}

function findMatchingOverride(
  item: IpoBundleItem,
  lookup: OverrideLookup
): IpoOverrideRecord | undefined {
  if (item.id) {
    const exact = lookup.byExactId.get(item.id);
    if (exact) return exact;
  }

  const itemCanonical = canonicalComparisonName(item.companyName || item.normalizedKey);
  if (itemCanonical) {
    const byCanon = lookup.byCanonicalKey.get(itemCanonical);
    if (byCanon) return byCanon;
    const byCompact = lookup.byCompactCanonicalKey.get(itemCanonical.replace(/\s+/g, ""));
    if (byCompact) return byCompact;
  }

  for (const ov of lookup.publishedList) {
    const ovName = ov.companyName?.trim() || ov.id?.trim() || "";
    if (
      ovName &&
      areSameCompanyName({ companyName: ovName, normalizedKey: ov.normalizedKey }, item)
    ) {
      return ov;
    }
  }
  return undefined;
}

export interface ApplyRegistrarOverridesResult {
  items: IpoBundleItem[];
  overridesApplied: number;
}

/**
 * Enforces registrar invariants across the final selected IPO list:
 * - File overrides from `registrars/overrides.json` (keyed by canonicalComparisonName)
 *   and admin overrides from `ipo_overrides` always win over text detection.
 * - Blocked aggregator domains (chittorgarh.com, investorgain.com, ipowatch.in) and any
 *   URL not present in `REGISTRAR_MAP` are NEVER written as `registrarUrl`.
 * - For non-overridden items, `registrarName` and `registrarUrl` are written ONLY when both
 *   come from the same static registrar map entry; otherwise both are `""`.
 */
export function applyRegistrarOverridesWithStats(
  items: IpoBundleItem[],
  overrides: readonly IpoOverrideRecord[] = [],
  fileOverrides?: LoadedRegistrarOverrides,
  nowMs?: number
): ApplyRegistrarOverridesResult {
  const lookup = buildOverrideLookup(overrides);
  let overridesApplied = 0;

  const updated = items.map((item) => {
    if (nowMs !== undefined ? isItemEffectivelyListed(item, nowMs) : item.status === "LISTED") {
      return item;
    }

    // 1. Repo-level registrars/overrides.json (canonicalized on load) always wins over text detection
    if (fileOverrides && fileOverrides.byCanonicalName.size > 0) {
      const itemCanonical = canonicalComparisonName(item.companyName || item.normalizedKey);
      const fileMatched = itemCanonical
        ? fileOverrides.byCanonicalName.get(itemCanonical)
        : undefined;
      if (fileMatched) {
        overridesApplied += 1;
        return {
          ...item,
          registrarName: fileMatched.name,
          registrarUrl: fileMatched.portalUrl
        };
      }
    }

    // 2. Firestore ipo_overrides fallback (strictly resolved to a REGISTRAR_MAP entry; never writes non-map URLs)
    const matchedOverride = findMatchingOverride(item, lookup);
    const overrideName = matchedOverride?.registrarName?.trim() ?? "";
    const rawOverrideUrl = matchedOverride?.registrarUrl?.trim() ?? "";
    const overrideUrl =
      rawOverrideUrl && !isBlockedRegistrarUrl(rawOverrideUrl) ? rawOverrideUrl : "";

    if (overrideName || overrideUrl) {
      const resolvedOverride =
        (overrideName ? registrarByName(overrideName) : null) ??
        (overrideUrl ? registrarFromUrl(overrideUrl) : null) ??
        (overrideName ? detectRegistrar(overrideName) : null);
      if (resolvedOverride) {
        overridesApplied += 1;
        return {
          ...item,
          registrarName: resolvedOverride.name,
          registrarUrl: resolvedOverride.portalUrl
        };
      }
    }

    // 3. Text/field detection from scraped sources (must resolve to a REGISTRAR_MAP entry)
    const mapped = resolveRegistrarFromFields(item.registrarName, item.registrarUrl);
    if (mapped) {
      return {
        ...item,
        registrarName: mapped.name,
        registrarUrl: mapped.portalUrl
      };
    }

    if (item.registrarName || item.registrarUrl) {
      return {
        ...item,
        registrarName: "",
        registrarUrl: ""
      };
    }
    return item;
  });

  return { items: updated, overridesApplied };
}

export function applyRegistrarOverrides(
  items: IpoBundleItem[],
  overrides: readonly IpoOverrideRecord[] = [],
  fileOverrides?: LoadedRegistrarOverrides,
  nowMs?: number
): IpoBundleItem[] {
  return applyRegistrarOverridesWithStats(items, overrides, fileOverrides, nowMs).items;
}

function parsePositiveOverridePrice(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[₹,\s]/g, "").trim();
    if (!cleaned) return undefined;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export interface ApplyPriceOverridesResult {
  items: IpoBundleItem[];
  applied: OverridePriceAppliedNotice[];
}

/**
 * Applies published admin price band overrides (`ipo_overrides` with `published == true`
 * and `pricing.priceLow` / `pricing.priceHigh`) to the selected IPO list:
 * - Both `priceLow` and `priceHigh` set: sets both, clears `priceBandIncomplete`, sets
 *   `lastRealPriceLow`/`lastRealPriceHigh`, and records `overridePriceApplied`.
 * - Only `priceLow` set: sets `priceLow`, keeps stored `priceHigh`, and clears
 *   `priceBandIncomplete` / updates `lastRealPriceLow`/`lastRealPriceHigh` when `priceHigh > priceLow`.
 */
export function applyPriceOverridesWithStats(
  items: IpoBundleItem[],
  overrides: readonly IpoOverrideRecord[] = [],
  nowMs?: number
): ApplyPriceOverridesResult {
  const pricingOverrides = overrides.filter((ov) => {
    if (ov.published !== true) return false;
    const low = parsePositiveOverridePrice(ov.pricing?.priceLow ?? ov.priceLow);
    const high = parsePositiveOverridePrice(ov.pricing?.priceHigh ?? ov.priceHigh);
    return low !== undefined || high !== undefined;
  });

  if (pricingOverrides.length === 0) {
    return { items, applied: [] };
  }

  const lookup = buildOverrideLookup(pricingOverrides, { requireExplicitPublished: true });
  const applied: OverridePriceAppliedNotice[] = [];

  const updated = items.map((item) => {
    if (nowMs !== undefined ? isItemEffectivelyListed(item, nowMs) : item.status === "LISTED") {
      return item;
    }
    const matched = findMatchingOverride(item, lookup);
    if (!matched) return item;

    const ovLow = parsePositiveOverridePrice(matched.pricing?.priceLow ?? matched.priceLow);
    const ovHigh = parsePositiveOverridePrice(matched.pricing?.priceHigh ?? matched.priceHigh);

    if (ovLow !== undefined && ovHigh !== undefined) {
      if (ovHigh < ovLow) return item;
      const next: IpoBundleItem = {
        ...item,
        priceLow: ovLow,
        priceHigh: ovHigh,
        lastRealPriceLow: ovLow,
        lastRealPriceHigh: ovHigh
      };
      delete next.priceBandIncomplete;
      applied.push({
        id: next.id,
        companyName: next.companyName,
        priceLow: ovLow,
        priceHigh: ovHigh,
        overrideId: matched.id
      });
      return next;
    }

    if (ovLow !== undefined && ovHigh === undefined) {
      const effectiveHigh = item.priceHigh > 0 ? item.priceHigh : ovLow;
      if (effectiveHigh < ovLow) return item;
      const next: IpoBundleItem = {
        ...item,
        priceLow: ovLow,
        priceHigh: effectiveHigh
      };
      if (effectiveHigh > ovLow) {
        next.lastRealPriceLow = ovLow;
        next.lastRealPriceHigh = effectiveHigh;
        delete next.priceBandIncomplete;
      }
      applied.push({
        id: next.id,
        companyName: next.companyName,
        priceLow: ovLow,
        priceHigh: effectiveHigh,
        overrideId: matched.id
      });
      return next;
    }

    return item;
  });

  return { items: updated, applied };
}

export function applyPriceOverrides(
  items: IpoBundleItem[],
  overrides: readonly IpoOverrideRecord[] = [],
  nowMs?: number
): IpoBundleItem[] {
  return applyPriceOverridesWithStats(items, overrides, nowMs).items;
}

function deduplicateBundleItems(
  items: IpoBundleItem[],
  nowMs: number = Date.now()
): IpoBundleItem[] {
  return deduplicateBundleItemsWithStats(items, nowMs).items;
}

/**
 * Identifies non-IPO exchange listings (e.g. NCDs/debentures/OFS) that appear ONLY in
 * `nse_current` (no InvestorGain, IPOWatch, or other source) with no lotSize (0/missing),
 * and both `allotmentDate` and `listingDate` empty — regardless of `openDate`/`closeDate`.
 */
export function isNonIpoNseCurrentOnlyEntry(
  item: Pick<IpoBundleItem, "sources" | "lotSize" | "allotmentDate" | "listingDate">
): boolean {
  const normalizedSources = Array.from(
    new Set(
      (item.sources ?? [])
        .map((s) => sanitizeSourceName(s).trim().toLowerCase())
        .filter(Boolean)
    )
  );
  if (normalizedSources.length !== 1 || normalizedSources[0] !== "nse_current") {
    return false;
  }
  const hasLotSize =
    typeof item.lotSize === "number" && Number.isFinite(item.lotSize) && item.lotSize > 0;
  const hasAllotmentDate =
    typeof item.allotmentDate === "string" && item.allotmentDate.trim().length > 0;
  const hasListingDate =
    typeof item.listingDate === "string" && item.listingDate.trim().length > 0;
  return !hasLotSize && !hasAllotmentDate && !hasListingDate;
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
  droppedNonIpo: DroppedNonIpoNotice[];
  junkPurged: number;
  duplicatesMerged: number;
} {
  const purgedIds: string[] = [];
  const droppedNonIpo: DroppedNonIpoNotice[] = [];
  const kept: IpoBundleItem[] = [];

  for (const rawItem of items) {
    const stripped = normalizeStoredSubscriptionFields(rawItem);
    if (isNonIpoNseCurrentOnlyEntry(stripped)) {
      const id = stripped.id || makeIpoId(stripped.normalizedKey || normalizeCompanyKey(stripped.companyName), stripped.boardType);
      purgedIds.push(id || stripped.companyName);
      droppedNonIpo.push({ id, companyName: stripped.companyName });
      continue;
    }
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
    droppedNonIpo,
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
  if (isListedLiteItemShape(item)) {
    return JSON.stringify({
      isLite: true,
      id: item.id,
      companyName: item.companyName,
      boardType: item.boardType,
      status: item.status,
      listingDate: item.listingDate ?? "",
      priceHigh: item.priceHigh ?? 0,
      listingPrice: item.listingPrice ?? 0,
      logoUrl: item.logoUrl ?? "",
      sources: [...(item.sources ?? [])].map(sanitizeSourceName).sort()
    });
  }
  const { lastRealPriceLow, lastRealPriceHigh } = resolveStoredLastRealBand(item);
  return JSON.stringify({
    isLite: false,
    id: item.id,
    companyName: item.companyName,
    normalizedKey: item.normalizedKey ?? "",
    boardType: item.boardType,
    smeExchange: item.smeExchange ?? "",
    status: item.status,
    openDate: item.openDate ?? "",
    closeDate: item.closeDate ?? "",
    allotmentDate: item.allotmentDate ?? "",
    listingDate: item.listingDate ?? "",
    priceLow: item.priceLow ?? 0,
    priceHigh: item.priceHigh ?? 0,
    lastRealPriceLow,
    lastRealPriceHigh,
    listingPrice: item.listingPrice ?? 0,
    priceBandIncomplete: Boolean(item.priceBandIncomplete),
    lotSize: item.lotSize ?? 0,
    issueSizeCr: item.issueSizeCr ?? 0,
    qibSubX: item.qibSubX ?? null,
    bNiiSubX: item.bNiiSubX ?? null,
    sNiiSubX: item.sNiiSubX ?? null,
    niiSubX: item.niiSubX ?? null,
    retailSubX: item.retailSubX ?? null,
    employeeSubX: item.employeeSubX ?? null,
    empSubX: item.empSubX ?? null,
    empShares: item.empShares ?? null,
    empLots: item.empLots ?? null,
    empPctOfTotal: item.empPctOfTotal ?? null,
    totalSubX: item.totalSubX ?? null,
    subUpdatedAtMs: item.subUpdatedAtMs ?? null,
    subscriptionSource: item.subscriptionSource ?? null,
    subscriptionScope: normalizeSubscriptionScope(item.subscriptionScope) ?? "",
    nseSubscription: item.nseSubscription ?? null,
    dailySubscriptions: item.dailySubscriptions ?? [],
    anchorInvestors: normalizeAnchorInvestorsList(item.anchorInvestors),
    anchorTotalCr: computeAnchorTotalCr(normalizeAnchorInvestorsList(item.anchorInvestors)),
    anchorCount: normalizeAnchorInvestorsList(item.anchorInvestors).length,
    subPostCloseEveningRefreshed: Boolean(item.subPostCloseEveningRefreshed),
    subNextMorningRefreshed: Boolean(item.subNextMorningRefreshed),
    subFrozen: Boolean(item.subFrozen),
    registrarName: item.registrarName ?? "",
    registrarUrl: item.registrarUrl ?? "",
    nseSymbol: item.nseSymbol ?? "",
    investorgainId: item.investorgainId ?? "",
    subscriptionPagePath: item.subscriptionPagePath ?? "",
    logoUrl: item.logoUrl ?? "",
    sources: [...(item.sources ?? [])].map(sanitizeSourceName).sort()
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
  maxIposActive: number,
  droppedByReason: DroppedByReason,
  sourceCounts?: ItemSourceCounts,
  groupMetrics?: {
    maxIposListed: number;
    activeBeforeCap: number;
    listedBeforeCap: number;
    activeCount: number;
    listedCount: number;
  }
): SelectionStats {
  const byStatus: Record<IpoStatus, number> = {
    LIVE: 0,
    PRE_APPLY: 0,
    UPCOMING: 0,
    CLOSED: 0,
    LISTED: 0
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
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    byBoardType[item.boardType] += 1;
    if ((item.openDate ?? "").trim().length > 0) fieldCoverage.openDate += 1;
    if ((item.closeDate ?? "").trim().length > 0) fieldCoverage.closeDate += 1;
    if ((item.allotmentDate ?? "").trim().length > 0) fieldCoverage.allotmentDate += 1;
    if ((item.listingDate ?? "").trim().length > 0) fieldCoverage.listingDate += 1;
    if (item.totalSubX != null) fieldCoverage.totalSubX += 1;
    if (item.qibSubX != null) fieldCoverage.qibSubX += 1;
    if (item.bNiiSubX != null) fieldCoverage.bNiiSubX += 1;
    if (item.sNiiSubX != null) fieldCoverage.sNiiSubX += 1;
    if (item.niiSubX != null) fieldCoverage.niiSubX += 1;
    if (item.retailSubX != null) fieldCoverage.retailSubX += 1;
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

  const maxIposListed = groupMetrics?.maxIposListed ?? parseMaxIposListed();
  const activeCount = groupMetrics?.activeCount ?? selected.length;
  const listedCount = groupMetrics?.listedCount ?? 0;
  const activeBeforeCap = groupMetrics?.activeBeforeCap ?? beforeCap;
  const listedBeforeCap = groupMetrics?.listedBeforeCap ?? 0;

  return {
    maxIpos: maxIposActive,
    maxIposActive,
    maxIposListed,
    beforeCap,
    afterCap: selected.length,
    activeBeforeCap,
    listedBeforeCap,
    activeCount,
    listedCount,
    byStatus,
    byBoardType,
    droppedByReason: { ...droppedByReason },
    fieldCoverage,
    source
  };
}

/**
 * Selects only currently relevant IPOs (all dates in IST) split into TWO independent capped groups:
 *
 * 1. Active group (capped at MAX_IPOS_ACTIVE, default 20):
 *    - LIVE: bidding open today (closing soonest first).
 *    - Awaiting allotment or listing: closeDate within last 14 days AND listingDate not yet passed (listing soonest first).
 *    - PRE_APPLY / UPCOMING:
 *      - openDate within the next 30 days (nearest openDate first), OR
 *      - no confirmed openDate ONLY if price band is announced (capped at max 3).
 *
 * 2. Listed group (capped at MAX_IPOS_LISTED, default 16):
 *    - Recently listed: listingDate within the last 14 days (most recent listingDate first).
 *    - Listings older than 14 days are dropped under `droppedByReason.tooOld`.
 */
export function selectRelevantIpos(
  candidates: IpoBundleItem[],
  nowMs: number = Date.now(),
  maxIposActive: number = parseMaxIposActive(),
  preDropped?: Partial<DroppedByReason>,
  maxIposListed: number = parseMaxIposListed()
): {
  ipos: IpoBundleItem[];
  stats: SelectionStats;
  droppedNonIpo: DroppedNonIpoNotice[];
  listedCapDroppedIds: string[];
  activeDroppedByCap: Array<{ id: string; companyName: string }>;
} {
  const effectiveActiveCap = parseMaxIposActive(maxIposActive);
  const effectiveListedCap = parseMaxIposListed(maxIposListed);
  const droppedByReason: DroppedByReason = {
    tooOld: preDropped?.tooOld ?? 0,
    tooFarFuture: preDropped?.tooFarFuture ?? 0,
    noDates: preDropped?.noDates ?? 0,
    placeholder: preDropped?.placeholder ?? 0,
    withdrawn: preDropped?.withdrawn ?? 0,
    overCap: preDropped?.overCap ?? 0,
    overActiveCap: preDropped?.overActiveCap ?? 0,
    overListedCap: preDropped?.overListedCap ?? 0,
    overUndatedCap: preDropped?.overUndatedCap ?? 0,
    noCatalogMatch: preDropped?.noCatalogMatch ?? 0
  };
  const droppedNonIpo: DroppedNonIpoNotice[] = [];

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

    const itemId = rawItem.id || makeIpoId(normalizedKey, rawItem.boardType);
    if (isNonIpoNseCurrentOnlyEntry(rawItem)) {
      droppedNonIpo.push({ id: itemId, companyName: cleanedName });
      continue;
    }

    const openMs = parseFlexibleDateMs(rawItem.openDate, nowMs);
    const closeMs = parseFlexibleDateMs(rawItem.closeDate, nowMs);
    const allotMs = parseFlexibleDateMs(rawItem.allotmentDate, nowMs);
    const listingMs = parseFlexibleDateMs(rawItem.listingDate, nowMs);
    const hasAnyValidDate =
      openMs !== null || closeMs !== null || allotMs !== null || listingMs !== null;
    const status = computeIpoStatus(rawItem, nowMs, rawItem.status);
    const item: IpoBundleItem = {
      ...rawItem,
      companyName: cleanedName,
      normalizedKey,
      id: itemId,
      status
    };

    const hasPriceBand = item.priceLow > 0 && item.priceHigh >= item.priceLow;
    const listed = isIpoListed(item, nowMs);
    const hasInconsistentEarlierListingOnLive =
      status === "LIVE" &&
      listingMs !== null &&
      closeMs !== null &&
      listingMs < closeMs;

    // 1. Recently listed by listingDate (IST), not by status string:
    //    listingDate before today, or today at/after 10:00 IST.
    //    Within last 14 days -> Listed group (capped at MAX_IPOS_LISTED=16), never counts toward active cap.
    if (listed && !hasInconsistentEarlierListingOnLive && listingMs !== null) {
      const daysSinceListing = Math.round((today - listingMs) / DAY_MS);
      if (daysSinceListing >= 0 && daysSinceListing <= RECENTLY_LISTED_WINDOW_DAYS) {
        recentlyListedBucket.push({
          item: {
            ...item,
            status: "LISTED",
            listingDate:
              (item.listingDate ?? "").trim() || formatIstShortDate(listingMs)
          },
          sortPrimary: listingMs,
          sortSecondary: closeMs ?? listingMs
        });
        continue;
      }
      droppedByReason.tooOld += 1;
      continue;
    }

    // 2. LIVE: bidding open today (never dropped for missing lot/issueSize/priceBand if any valid open/close/listing date exists)
    if (status === "LIVE" && (openMs !== null || closeMs !== null || listingMs !== null)) {
      liveBucket.push({
        item,
        sortPrimary: closeMs ?? listingMs ?? allotMs ?? Number.MAX_SAFE_INTEGER,
        sortSecondary: openMs ?? Number.MAX_SAFE_INTEGER
      });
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

    // 3b. CLOSED allotment-phase item without closeDate (e.g. open/allotment/listing date only or carried over)
    //     whose listingDate has not arrived yet
    if (status === "CLOSED" && closeMs === null && (hasAnyValidDate || openMs === null)) {
      awaitingBucket.push({
        item: { ...item, status: "CLOSED" },
        sortPrimary: listingMs ?? allotMs ?? Number.MAX_SAFE_INTEGER,
        sortSecondary: Number.MAX_SAFE_INTEGER
      });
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

  const activeBeforeCap =
    liveBucket.length +
    awaitingBucket.length +
    upcomingDatedBucket.length +
    undatedPriceBandBucket.length;
  const listedBeforeCap = recentlyListedBucket.length;
  const beforeCap = activeBeforeCap + listedBeforeCap;

  // Group 1: Active IPOs — LIVE and CLOSED-not-listed are NEVER dropped by active cap;
  // only upcoming dated and undated price-band IPOs share the remaining slots up to effectiveActiveCap.
  const protectedActive: IpoBundleItem[] = [
    ...liveBucket.map((e) => e.item),
    ...awaitingBucket.map((e) => e.item)
  ];
  const droppableActive: IpoBundleItem[] = [
    ...upcomingDatedBucket.map((e) => e.item),
    ...keptUndated.map((e) => e.item)
  ];
  const remainingActiveSlots = Math.max(0, effectiveActiveCap - protectedActive.length);
  const keptDroppableActive = droppableActive.slice(0, remainingActiveSlots);
  const droppedActiveItems = droppableActive.slice(remainingActiveSlots);
  const selectedActive: IpoBundleItem[] = [...protectedActive, ...keptDroppableActive];
  const droppedActiveOverCap = droppedActiveItems.length;
  const activeDroppedByCap = droppedActiveItems.map((item) => ({
    id: item.id,
    companyName: item.companyName
  }));

  // Group 2: Recently listed IPOs (within last 14 days, most recent listingDate first, lite form)
  const prioritizedListed: IpoBundleItem[] = recentlyListedBucket.map((e) => e.item);
  const selectedListed = prioritizedListed
    .slice(0, effectiveListedCap)
    .map((item) => toListedLiteItem(item, nowMs));
  const droppedListedItems = prioritizedListed.slice(effectiveListedCap);
  const droppedListedOverCap = droppedListedItems.length;
  const listedCapDroppedIds = droppedListedItems.map((item) => item.id);

  const selected: IpoBundleItem[] = [...selectedActive, ...selectedListed];
  droppedByReason.overUndatedCap += droppedUndated;
  droppedByReason.overActiveCap += droppedActiveOverCap;
  droppedByReason.overListedCap += droppedListedOverCap;
  droppedByReason.overCap += droppedActiveOverCap + droppedListedOverCap;

  const stats = computeSelectionStats(
    selected,
    beforeCap,
    effectiveActiveCap,
    droppedByReason,
    undefined,
    {
      maxIposListed: effectiveListedCap,
      activeBeforeCap,
      listedBeforeCap,
      activeCount: selectedActive.length,
      listedCount: selectedListed.length
    }
  );
  return { ipos: selected, stats, droppedNonIpo, listedCapDroppedIds, activeDroppedByCap };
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
  maxIposActive: number = parseMaxIposActive(),
  didRunSubscriptionRefresh: boolean = true,
  maxIposListed: number = parseMaxIposListed()
): {
  ipos: IpoBundleItem[];
  stats: SelectionStats;
  conflicts: MergeConflict[];
  boardTypeConflicts: BoardTypeConflict[];
  priceBandIncomplete: PriceBandIncompleteNotice[];
  bandRestoredFromHistory: BandRestoredNotice[];
  overridePriceApplied: OverridePriceAppliedNotice[];
  keptStoredValue: KeptStoredValueNotice[];
  issueSizeChanged: IssueSizeChangedNotice[];
  subscriptionInconsistencies: SubscriptionInconsistencyNotice[];
  nseSetsRejected: NseSetRejectedNotice[];
  subscriptionKeptStored: SubscriptionKeptStoredNotice[];
  subscriptionNseIgnored: SubscriptionNseIgnoredNotice[];
  subscriptionFreezeDeferred: SubscriptionFreezeDeferredNotice[];
  listingPriceNameMismatch: ListingPriceNameMismatchNotice[];
  listingPriceSuspectIds: string[];
  listedCapDroppedIds: string[];
  activeDroppedByCap: Array<{ id: string; companyName: string }>;
  carriedByListingWindow: string[];
  allotmentCarriedOver: string[];
  listedFromIpowatch: string[];
  droppedNonIpo: DroppedNonIpoNotice[];
  empFetchedIds: string[];
  anchorFetchedIds: string[];
  empNotFoundIds: string[];
  subscriptionRowsMatched: number;
  duplicatesMerged: number;
} {
  const effectiveActiveCap = parseMaxIposActive(maxIposActive);
  const effectiveListedCap = parseMaxIposListed(maxIposListed);
  const droppedByReason: DroppedByReason = {
    tooOld: 0,
    tooFarFuture: 0,
    noDates: 0,
    placeholder: 0,
    withdrawn: 0,
    overCap: 0,
    overActiveCap: 0,
    overListedCap: 0,
    overUndatedCap: 0,
    noCatalogMatch: 0
  };
  const conflicts: MergeConflict[] = [];
  const subscriptionInconsistencies: SubscriptionInconsistencyNotice[] = [];
  const nseSetsRejected: NseSetRejectedNotice[] = [];
  const subscriptionKeptStored: SubscriptionKeptStoredNotice[] = [];
  const subscriptionNseIgnored: SubscriptionNseIgnoredNotice[] = [];
  const subscriptionFreezeDeferred: SubscriptionFreezeDeferredNotice[] = [];
  const bandRestoredFromHistory: BandRestoredNotice[] = [];
  let subscriptionRowsMatched = 0;

  const { items: workingList, duplicatesMerged } = deduplicateBundleItemsWithStats(
    baseItems.map((item) => normalizeStoredSubscriptionFields(item)),
    nowMs
  );

  const matchedSubByIndex = new Map<number, RawSubscriptionRecord[]>();

  for (const rawSub of newSubRecords) {
    const sub: RawSubscriptionRecord = {
      ...rawSub,
      source: sanitizeSourceName(rawSub.source)
    };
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
    if (isItemEffectivelyListed(workingList[idx], nowMs)) {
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
  const empFetchedIdsSet = new Set<string>();
  const anchorFetchedIdsSet = new Set<string>();
  const empNotFoundIdsSet = new Set<string>();

  const resultItems: IpoBundleItem[] = workingList.map((original, idx) => {
    if (isItemEffectivelyListed(original, nowMs)) {
      const lite = toListedLiteItem(original, nowMs);
      if (canonicalItemPayload(lite) !== canonicalItemPayload(original)) {
        updatedCount += 1;
      } else {
        carriedOverUnchangedCount += 1;
      }
      return lite;
    }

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
        didRunSubscriptionRefresh,
        nseSetsRejected,
        subscriptionKeptStored,
        subscriptionNseIgnored,
        subscriptionFreezeDeferred,
        empFetchedIdsSet,
        anchorFetchedIdsSet,
        empNotFoundIdsSet
      );
    }

    const storedHistory = resolveStoredLastRealBand(candidate);
    if (
      !isRealPriceBand(candidate.priceLow, candidate.priceHigh) &&
      storedHistory.lastRealPriceLow > 0 &&
      storedHistory.lastRealPriceHigh > storedHistory.lastRealPriceLow
    ) {
      const wrongBand = formatBandForLog(candidate.priceLow, candidate.priceHigh);
      const restoredBand = `${storedHistory.lastRealPriceLow}-${storedHistory.lastRealPriceHigh}`;
      candidate.priceLow = storedHistory.lastRealPriceLow;
      candidate.priceHigh = storedHistory.lastRealPriceHigh;
      candidate.lastRealPriceLow = storedHistory.lastRealPriceLow;
      candidate.lastRealPriceHigh = storedHistory.lastRealPriceHigh;
      delete candidate.priceBandIncomplete;
      bandRestoredFromHistory.push({
        id: candidate.id,
        companyName: candidate.companyName,
        wrongBand,
        restoredBand
      });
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

  const listedCount = resultItems.filter((item) => isIpoListed(item, nowMs)).length;
  const activeCount = resultItems.length - listedCount;
  const stats = computeSelectionStats(
    resultItems,
    resultItems.length,
    effectiveActiveCap,
    droppedByReason,
    sourceCounts,
    {
      maxIposListed: effectiveListedCap,
      activeBeforeCap: activeCount,
      listedBeforeCap: listedCount,
      activeCount,
      listedCount
    }
  );
  return {
    ipos: resultItems,
    stats,
    conflicts,
    boardTypeConflicts: [],
    priceBandIncomplete: [],
    bandRestoredFromHistory,
    overridePriceApplied: [],
    keptStoredValue: [],
    issueSizeChanged: [],
    subscriptionInconsistencies,
    nseSetsRejected,
    subscriptionKeptStored,
    subscriptionNseIgnored,
    subscriptionFreezeDeferred,
    listingPriceNameMismatch: [],
    listingPriceSuspectIds: [],
    listedCapDroppedIds: [],
    activeDroppedByCap: [],
    carriedByListingWindow: [],
    allotmentCarriedOver: [],
    listedFromIpowatch: [],
    droppedNonIpo: [],
    empFetchedIds: Array.from(empFetchedIdsSet),
    anchorFetchedIds: Array.from(anchorFetchedIdsSet),
    empNotFoundIds: Array.from(empNotFoundIdsSet),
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
 * 2. Restores real price band from lastRealPriceLow/lastRealPriceHigh whenever priceLow is
 *    unknown (<= 0) or equal to priceHigh and lastRealPriceLow > 0, clearing priceBandIncomplete
 *    and notifying via onBandRestored.
 * 3. If a real band is present, ensures lastRealPriceLow/lastRealPriceHigh are set and clears priceBandIncomplete.
 * 4. If no real band history exists and only a single price is present, writes priceLow = priceHigh
 *    and marks priceBandIncomplete: true.
 */
export function finalizePriceBandItemForWrite(
  item: IpoBundleItem,
  onBandRestored?: (notice: BandRestoredNotice) => void
): IpoBundleItem {
  if (item.status === "LISTED") {
    return toListedLiteItem(item);
  }
  const clean = normalizeStoredSubscriptionFields(item);
  const { lastRealPriceLow, lastRealPriceHigh } = resolveStoredLastRealBand(clean);
  const hasCurrentRealBand = isRealPriceBand(clean.priceLow, clean.priceHigh);

  if (!hasCurrentRealBand && lastRealPriceLow > 0 && lastRealPriceHigh > lastRealPriceLow) {
    const wrongBand = formatBandForLog(clean.priceLow, clean.priceHigh);
    const restoredBand = `${lastRealPriceLow}-${lastRealPriceHigh}`;
    const next: IpoBundleItem = {
      ...clean,
      priceLow: lastRealPriceLow,
      priceHigh: lastRealPriceHigh,
      lastRealPriceLow,
      lastRealPriceHigh
    };
    delete next.priceBandIncomplete;
    onBandRestored?.({
      id: next.id,
      companyName: next.companyName,
      wrongBand,
      restoredBand
    });
    return next;
  }

  if (hasCurrentRealBand) {
    const next: IpoBundleItem = {
      ...clean,
      lastRealPriceLow: clean.priceLow,
      lastRealPriceHigh: clean.priceHigh
    };
    delete next.priceBandIncomplete;
    return next;
  }

  if (clean.priceHigh > 0 && (clean.priceLow <= 0 || clean.priceLow === clean.priceHigh)) {
    return {
      ...clean,
      priceLow: clean.priceHigh,
      lastRealPriceLow: 0,
      lastRealPriceHigh: 0,
      priceBandIncomplete: true
    };
  }

  return {
    ...clean,
    lastRealPriceLow,
    lastRealPriceHigh
  };
}

export function finalizePriceBandsForWrite(
  ipos: IpoBundleItem[],
  onBandRestored?: (notice: BandRestoredNotice) => void
): IpoBundleItem[] {
  return ipos.map((item) => finalizePriceBandItemForWrite(item, onBandRestored));
}

/**
 * Computes a stable SHA-256 hash of the canonicalized ipos array to skip no-op Firestore writes.
 * Intentionally excludes lastSeenAtMs so unchanged runs do not cause spurious writes every cycle.
 */
export function computeIposHash(ipos: IpoBundleItem[]): string {
  const canonical = [...ipos]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => {
      if (isListedLiteItemShape(item)) {
        return {
          isLite: true,
          id: item.id,
          companyName: item.companyName,
          boardType: item.boardType,
          status: item.status,
          listingDate: item.listingDate ?? "",
          priceHigh: item.priceHigh ?? 0,
          listingPrice: item.listingPrice ?? 0,
          logoUrl: item.logoUrl ?? "",
          sources: [...(item.sources ?? [])].map(sanitizeSourceName).sort()
        };
      }
      const { lastRealPriceLow, lastRealPriceHigh } = resolveStoredLastRealBand(item);
      return {
        isLite: false,
        id: item.id,
        companyName: item.companyName,
        normalizedKey: item.normalizedKey ?? "",
        boardType: item.boardType,
        smeExchange: item.smeExchange ?? "",
        status: item.status,
        openDate: item.openDate ?? "",
        closeDate: item.closeDate ?? "",
        allotmentDate: item.allotmentDate ?? "",
        listingDate: item.listingDate ?? "",
        priceLow: item.priceLow ?? 0,
        priceHigh: item.priceHigh ?? 0,
        lastRealPriceLow,
        lastRealPriceHigh,
        listingPrice: item.listingPrice ?? 0,
        priceBandIncomplete: Boolean(item.priceBandIncomplete),
        lotSize: item.lotSize ?? 0,
        issueSizeCr: item.issueSizeCr ?? 0,
        qibSubX: item.qibSubX ?? null,
        bNiiSubX: item.bNiiSubX ?? null,
        sNiiSubX: item.sNiiSubX ?? null,
        niiSubX: item.niiSubX ?? null,
        retailSubX: item.retailSubX ?? null,
        employeeSubX: item.employeeSubX ?? null,
        empSubX: item.empSubX ?? null,
        empShares: item.empShares ?? null,
        empLots: item.empLots ?? null,
        empPctOfTotal: item.empPctOfTotal ?? null,
        totalSubX: item.totalSubX ?? null,
        subUpdatedAtMs: item.subUpdatedAtMs ?? null,
        subscriptionSource: item.subscriptionSource ?? null,
        subscriptionScope: normalizeSubscriptionScope(item.subscriptionScope) ?? "",
        nseSubscription: item.nseSubscription ?? null,
        dailySubscriptions: item.dailySubscriptions ?? [],
        anchorInvestors: normalizeAnchorInvestorsList(item.anchorInvestors),
        anchorTotalCr: computeAnchorTotalCr(normalizeAnchorInvestorsList(item.anchorInvestors)),
        anchorCount: normalizeAnchorInvestorsList(item.anchorInvestors).length,
        subPostCloseEveningRefreshed: Boolean(item.subPostCloseEveningRefreshed),
        subNextMorningRefreshed: Boolean(item.subNextMorningRefreshed),
        subFrozen: Boolean(item.subFrozen),
        registrarName: item.registrarName ?? "",
        registrarUrl: item.registrarUrl ?? "",
        nseSymbol: item.nseSymbol ?? "",
        investorgainId: item.investorgainId ?? "",
        subscriptionPagePath: item.subscriptionPagePath ?? "",
        drhpUrl: item.drhpUrl ?? "",
        rhpUrl: item.rhpUrl ?? "",
        prospectusUrl: item.prospectusUrl ?? "",
        documentsSource: item.documentsSource ?? "",
        docFormat: item.docFormat ?? "",
        faceValue: item.faceValue ?? null,
        freshIssueCr: item.freshIssueCr ?? null,
        ofsCr: item.ofsCr ?? null,
        brlms: item.brlms ?? [],
        bidCloseTimeIst: item.bidCloseTimeIst ?? "",
        upiCutoffTimeIst: item.upiCutoffTimeIst ?? "",
        businessOverview: item.businessOverview ?? null,
        objectsOfIssue: item.objectsOfIssue ?? [],
        logoUrl: item.logoUrl ?? "",
        sources: [...(item.sources ?? [])].map(sanitizeSourceName).sort()
      };
    });

  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Full catalog merge & selection pipeline (used when runCatalog === true):
 * 1. Builds candidates strictly from newly scraped records — NEVER appends or carries forward old array items.
 * 2. Deduplicates companies across sources by normalized name and boardType (areSameCompany).
 * 3. Drops placeholders and withdrawn/cancelled IPOs early and tracks drop counts.
 * 4. Allows per-field fallback from existingItems ONLY for items present in the new selection
 *    whose old item was lastSeenAtMs within the last 24 hours.
 * 5. Accepts valid single-source dates/fields with NSE > InvestorGain > IPOWatch conflict
 *    priority (and conflict logging), and merges subscription updates with NSE validation.
 * 6. Filters to strict IST relevance windows and caps at maxIpos (default 20) in priority order.
 * 7. Tracks item source counts: newlySelected, carriedOverUnchanged, updated, and dropped.
 */
export function mergeIpoCatalogWithStats(
  existingItems: IpoBundleItem[],
  newIpoRecords: RawIpoRecord[],
  newSubRecords: RawSubscriptionRecord[],
  nowMs: number = Date.now(),
  maxIposActive: number = parseMaxIposActive(),
  didRunSubscriptionRefresh: boolean = newSubRecords.length > 0,
  maxIposListed: number = parseMaxIposListed(),
  overrides: readonly IpoOverrideRecord[] = []
): {
  ipos: IpoBundleItem[];
  stats: SelectionStats;
  conflicts: MergeConflict[];
  boardTypeConflicts: BoardTypeConflict[];
  priceBandIncomplete: PriceBandIncompleteNotice[];
  bandRestoredFromHistory: BandRestoredNotice[];
  overridePriceApplied: OverridePriceAppliedNotice[];
  keptStoredValue: KeptStoredValueNotice[];
  issueSizeChanged: IssueSizeChangedNotice[];
  subscriptionInconsistencies: SubscriptionInconsistencyNotice[];
  nseSetsRejected: NseSetRejectedNotice[];
  subscriptionKeptStored: SubscriptionKeptStoredNotice[];
  subscriptionNseIgnored: SubscriptionNseIgnoredNotice[];
  subscriptionFreezeDeferred: SubscriptionFreezeDeferredNotice[];
  listingPriceNameMismatch: ListingPriceNameMismatchNotice[];
  listingPriceSuspectIds: string[];
  listedCapDroppedIds: string[];
  activeDroppedByCap: Array<{ id: string; companyName: string }>;
  carriedByListingWindow: string[];
  allotmentCarriedOver: string[];
  listedFromIpowatch: string[];
  droppedNonIpo: DroppedNonIpoNotice[];
  empFetchedIds: string[];
  anchorFetchedIds: string[];
  empNotFoundIds: string[];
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
  for (const rawRec of newIpoRecords) {
    const rec: RawIpoRecord = { ...rawRec, source: sanitizeSourceName(rawRec.source) };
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
  const bandRestoredFromHistory: BandRestoredNotice[] = [];
  const keptStoredValue: KeptStoredValueNotice[] = [];
  const issueSizeChanged: IssueSizeChangedNotice[] = [];
  const subscriptionInconsistencies: SubscriptionInconsistencyNotice[] = [];
  const nseSetsRejected: NseSetRejectedNotice[] = [];
  const subscriptionKeptStored: SubscriptionKeptStoredNotice[] = [];
  const subscriptionNseIgnored: SubscriptionNseIgnoredNotice[] = [];
  const subscriptionFreezeDeferred: SubscriptionFreezeDeferredNotice[] = [];
  const listingPriceNameMismatch: ListingPriceNameMismatchNotice[] = [];
  interface IpowatchEqualHighEntry {
    candidateIndex: number;
    priorListingPrice: number | undefined;
    nonSuspectCandidates: SourcedValue<number>[];
    withinRefreshWindow: boolean;
  }
  const ipowatchEqualHighEntries: IpowatchEqualHighEntry[] = [];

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
    const lotCandidates: SourcedValue<number>[] = [];
    const issueSizeCandidates: SourcedValue<number>[] = [];
    const zeroOrBlankIncoming: Partial<
      Record<KeptStoredValueField, { value: number | string; source: string }>
    > = {};
    const recordZeroOrBlank = (
      field: KeptStoredValueField,
      value: number | string,
      source: string
    ): void => {
      if (!zeroOrBlankIncoming[field]) {
        zeroOrBlankIncoming[field] = { value, source };
      }
    };

    for (const r of group.records) {
      const family = getSourceFamily(r.source);
      const authoritative = isAuthoritativeSource(r.source, r.isAuthoritative);
      const priority = getSourcePriority(r.source, r.isAuthoritative);
      const listedOnly = isListedOnlySource(r.source);

      // Run keptStoredValue zero/blank capture BEFORE listed-only source filtering so any
      // incoming 0 or blank from ipowatch_listed preserves stored catalog fields AND logs keptStoredValue.
      if (r.openDate !== undefined && r.openDate.trim() === "") {
        recordZeroOrBlank("openDate", "", r.source);
      } else if (!listedOnly && r.openDate && parseFlexibleDateMs(r.openDate, nowMs) !== null) {
        openCandidates.push({ value: r.openDate, source: r.source, family, priority, authoritative });
      }

      if (r.closeDate !== undefined && r.closeDate.trim() === "") {
        recordZeroOrBlank("closeDate", "", r.source);
      } else if (!listedOnly && r.closeDate && parseFlexibleDateMs(r.closeDate, nowMs) !== null) {
        closeCandidates.push({ value: r.closeDate, source: r.source, family, priority, authoritative });
      }

      if (r.allotmentDate !== undefined && r.allotmentDate.trim() === "") {
        recordZeroOrBlank("allotmentDate", "", r.source);
      } else if (
        !listedOnly &&
        r.allotmentDate &&
        parseFlexibleDateMs(r.allotmentDate, nowMs) !== null
      ) {
        allotCandidates.push({ value: r.allotmentDate, source: r.source, family, priority, authoritative });
      }

      if (r.listingDate && parseFlexibleDateMs(r.listingDate, nowMs) !== null) {
        listCandidates.push({ value: r.listingDate, source: r.source, family, priority, authoritative });
      } else if (r.listingDate !== undefined && r.listingDate.trim() === "") {
        recordZeroOrBlank("listingDate", "", r.source);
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
      } else if (r.priceHigh !== undefined && r.priceHigh <= 0) {
        recordZeroOrBlank("priceHigh", r.priceHigh, r.source);
      }
      if (r.priceLow !== undefined && r.priceLow <= 0) {
        recordZeroOrBlank("priceLow", r.priceLow, r.source);
      }

      if (r.listingPrice !== undefined && r.listingPrice <= 0) {
        recordZeroOrBlank("listingPrice", r.listingPrice, r.source);
      }

      if (r.lotSize !== undefined && r.lotSize <= 0) {
        recordZeroOrBlank("lotSize", r.lotSize, r.source);
      } else if (!listedOnly && r.lotSize !== undefined && r.lotSize > 0) {
        lotCandidates.push({ value: r.lotSize, source: r.source, family, priority, authoritative });
      }

      if (r.issueSizeCr !== undefined && r.issueSizeCr <= 0) {
        recordZeroOrBlank("issueSizeCr", r.issueSizeCr, r.source);
      } else if (!listedOnly && r.issueSizeCr !== undefined && r.issueSizeCr > 0) {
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
    let resolvedBoardType = boardResolution.boardType;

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

    // If all incoming records only have weak_hint boardType confidence (e.g., ipowatch_listed),
    // preserve the stored boardType so a previously known SME IPO is not flipped to MAINBOARD.
    if (
      matchedExisting &&
      group.records.length > 0 &&
      group.records.every((r) => (r.boardTypeConfidence ?? "weak_hint") === "weak_hint")
    ) {
      resolvedBoardType = matchedExisting.boardType;
    }

    // Per-field fallback from existing item is allowed if lastSeenAtMs is within 24 hours,
    // if the stored item is a listed IPO within the 14-day window, or if incoming records are
    // listed-only (ipowatch_listed) / mark the IPO as listed so stored catalog fields are never cleared.
    const allIncomingListedOnly =
      group.records.length > 0 && group.records.every((r) => isListedOnlySource(r.source));
    const incomingMarksListed =
      resolvedListing !== undefined &&
      isIpoListed(
        { listingDate: resolvedListing, closeDate: resolvedClose ?? matchedExisting?.closeDate ?? "" },
        nowMs
      );
    const freshExisting =
      matchedExisting &&
      (canMergeFromExisting(matchedExisting, nowMs) ||
        isIpoListed(matchedExisting, nowMs) ||
        allIncomingListedOnly ||
        incomingMarksListed)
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

    const existingNameMatchesGroup =
      freshExisting !== undefined &&
      areSameCompanyName(
        { companyName: freshExisting.companyName, normalizedKey: freshExisting.normalizedKey },
        { companyName: group.representativeName, normalizedKey: group.normalizedKey }
      );
    const targetNormalizedKey =
      freshExisting && !existingNameMatchesGroup
        ? freshExisting.normalizedKey || normalizeCompanyKey(freshExisting.companyName)
        : group.normalizedKey;
    const targetId =
      freshExisting && !existingNameMatchesGroup && freshExisting.id
        ? freshExisting.id
        : makeIpoId(targetNormalizedKey, resolvedBoardType);
    let target: IpoBundleItem;
    if (freshExisting) {
      target = normalizeStoredSubscriptionFields({
        ...freshExisting,
        id: targetId,
        boardType: resolvedBoardType,
        normalizedKey: targetNormalizedKey,
        sources: [...freshExisting.sources],
        lastSeenAtMs: nowMs
      });
    } else {
      target = createEmptyItem(baseName, group.normalizedKey, resolvedBoardType, nowMs);
      // Even when catalog fields from matchedExisting are stale (>24h / missing lastSeenAtMs),
      // NEVER wipe a stored real price band (priceLow < priceHigh) or stored non-null subscription values.
      if (matchedExisting) {
        const existingHistory = resolveStoredLastRealBand(matchedExisting);
        if (existingHistory.lastRealPriceLow > 0) {
          target.lastRealPriceLow = existingHistory.lastRealPriceLow;
          target.lastRealPriceHigh = existingHistory.lastRealPriceHigh;
          target.priceLow = matchedExisting.priceLow;
          target.priceHigh = matchedExisting.priceHigh;
        }
        const normalizedExisting = normalizeStoredSubscriptionFields(matchedExisting);
        if (normalizedExisting.subscriptionPagePath) {
          target.subscriptionPagePath = normalizedExisting.subscriptionPagePath;
        }
        if (normalizedExisting.empSubX !== undefined && normalizedExisting.empSubX !== null) {
          target.empSubX = normalizedExisting.empSubX;
          target.empShares = normalizedExisting.empShares ?? null;
          target.empLots = normalizedExisting.empLots ?? null;
          target.empPctOfTotal = normalizedExisting.empPctOfTotal ?? null;
        }
        if (normalizedExisting.anchorInvestors && normalizedExisting.anchorInvestors.length > 0) {
          target.anchorInvestors = normalizedExisting.anchorInvestors;
          target.anchorTotalCr = normalizedExisting.anchorTotalCr ?? computeAnchorTotalCr(normalizedExisting.anchorInvestors);
          target.anchorCount = normalizedExisting.anchorInvestors.length;
        }
        if (hasAnySubscriptionMetric(normalizedExisting)) {
          target.qibSubX = normalizedExisting.qibSubX;
          target.bNiiSubX = normalizedExisting.bNiiSubX;
          target.sNiiSubX = normalizedExisting.sNiiSubX;
          target.niiSubX = normalizedExisting.niiSubX;
          target.retailSubX = normalizedExisting.retailSubX;
          target.employeeSubX = normalizedExisting.employeeSubX;
          target.totalSubX = normalizedExisting.totalSubX;
          target.subUpdatedAtMs = normalizedExisting.subUpdatedAtMs;
          if (normalizedExisting.subTotalSource) {
            target.subTotalSource = normalizedExisting.subTotalSource;
          }
          if (normalizedExisting.subscriptionSource) {
            target.subscriptionSource = normalizedExisting.subscriptionSource;
          }
          if (normalizedExisting.subscriptionScope) {
            target.subscriptionScope = normalizedExisting.subscriptionScope;
          }
          if (normalizedExisting.nseSubscription) {
            target.nseSubscription = normalizedExisting.nseSubscription;
          }
          if (normalizedExisting.dailySubscriptions?.length) {
            target.dailySubscriptions = normalizedExisting.dailySubscriptions;
          }
          if (normalizedExisting.subPostCloseEveningRefreshed) {
            target.subPostCloseEveningRefreshed = true;
          }
          if (normalizedExisting.subNextMorningRefreshed) {
            target.subNextMorningRefreshed = true;
          }
          if (normalizedExisting.subFrozen) {
            target.subFrozen = true;
          }
        }
        // NEVER wipe stored valid offer document URLs (SEBI/NSE/BSE) when catalog entry is stale
        const existingDrhp = sanitizeAllowedOfferDocumentUrl(matchedExisting.drhpUrl);
        const existingRhp = sanitizeAllowedOfferDocumentUrl(matchedExisting.rhpUrl);
        const existingProspectus = sanitizeAllowedOfferDocumentUrl(matchedExisting.prospectusUrl);
        if (existingDrhp || existingRhp || existingProspectus) {
          target.drhpUrl = existingDrhp;
          target.rhpUrl = existingRhp;
          target.prospectusUrl = existingProspectus;
          target.documentsSource = deriveOfferDocumentSourceFromUrls({
            drhpUrl: existingDrhp,
            rhpUrl: existingRhp,
            prospectusUrl: existingProspectus
          });
          target.documentsUpdatedAtMs =
            typeof matchedExisting.documentsUpdatedAtMs === "number" &&
            Number.isFinite(matchedExisting.documentsUpdatedAtMs)
              ? matchedExisting.documentsUpdatedAtMs
              : null;
          if (matchedExisting.docFormat === "pdf" || matchedExisting.docFormat === "zip") {
            target.docFormat = matchedExisting.docFormat;
          }
        }
        if (matchedExisting.businessOverview?.text?.trim()) {
          target.businessOverview = matchedExisting.businessOverview;
        }
        if (Array.isArray(matchedExisting.objectsOfIssue)) {
          target.objectsOfIssue = matchedExisting.objectsOfIssue;
        }
        if (typeof matchedExisting.faceValue === "number" && matchedExisting.faceValue > 0) {
          target.faceValue = matchedExisting.faceValue;
        }
        if (matchedExisting.freshIssueCr !== undefined) {
          target.freshIssueCr = matchedExisting.freshIssueCr;
        }
        if (matchedExisting.ofsCr !== undefined) {
          target.ofsCr = matchedExisting.ofsCr;
        }
        if (Array.isArray(matchedExisting.brlms) && matchedExisting.brlms.length > 0) {
          target.brlms = matchedExisting.brlms;
        }
        if (matchedExisting.bidCloseTimeIst?.trim()) {
          target.bidCloseTimeIst = matchedExisting.bidCloseTimeIst.trim();
        }
        if (matchedExisting.upiCutoffTimeIst?.trim()) {
          target.upiCutoffTimeIst = matchedExisting.upiCutoffTimeIst.trim();
        }
        const existingLogoUrl = sanitizeStoredLogoUrl(matchedExisting.logoUrl);
        if (existingLogoUrl) {
          target.logoUrl = existingLogoUrl;
        }
      }
    }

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

    const recordKeptStored = (
      field: KeptStoredValueField,
      stored: number | string,
      incoming: number | string,
      source?: string
    ): void => {
      keptStoredValue.push({
        id: target.id,
        companyName: target.companyName,
        field,
        stored,
        incoming,
        ...(source ? { source } : {})
      });
    };

    const storedOpen = matchedExisting?.openDate?.trim() ?? "";
    const storedClose = matchedExisting?.closeDate?.trim() ?? "";
    const storedAllot = matchedExisting?.allotmentDate?.trim() ?? "";
    const storedListing = matchedExisting?.listingDate?.trim() ?? "";

    // 4) Apply resolved values (Rule 4: stored stale values MUST NOT block corrections;
    //    keep stored values whenever fresh sources gave empty/zero)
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

    if (!resolvedOpen && storedOpen && zeroOrBlankIncoming.openDate) {
      if (
        !target.openDate &&
        (!target.closeDate || areDatesConsistent(storedOpen, target.closeDate, nowMs))
      ) {
        target.openDate = storedOpen;
      }
      if (target.openDate === storedOpen) {
        recordKeptStored(
          "openDate",
          storedOpen,
          zeroOrBlankIncoming.openDate.value,
          zeroOrBlankIncoming.openDate.source
        );
      }
    }

    if (!resolvedClose && storedClose && zeroOrBlankIncoming.closeDate) {
      if (
        !target.closeDate &&
        (!target.openDate || areDatesConsistent(target.openDate, storedClose, nowMs))
      ) {
        target.closeDate = storedClose;
      }
      if (target.closeDate === storedClose) {
        recordKeptStored(
          "closeDate",
          storedClose,
          zeroOrBlankIncoming.closeDate.value,
          zeroOrBlankIncoming.closeDate.source
        );
      }
    }

    if (resolvedAllot) {
      target.allotmentDate = resolvedAllot;
    } else if (storedAllot && zeroOrBlankIncoming.allotmentDate) {
      target.allotmentDate = storedAllot;
      recordKeptStored(
        "allotmentDate",
        storedAllot,
        zeroOrBlankIncoming.allotmentDate.value,
        zeroOrBlankIncoming.allotmentDate.source
      );
    }

    if (resolvedListing) {
      target.listingDate = resolvedListing;
    } else if (storedListing && zeroOrBlankIncoming.listingDate) {
      target.listingDate = storedListing;
      recordKeptStored(
        "listingDate",
        storedListing,
        zeroOrBlankIncoming.listingDate.value,
        zeroOrBlankIncoming.listingDate.source
      );
    }

    const storedPriceLow = matchedExisting?.priceLow ?? 0;
    const storedPriceHigh = matchedExisting?.priceHigh ?? 0;
    const statusHint = group.records.find((r) => r.statusHint)?.statusHint;
    const isTargetListed = isItemEffectivelyListed(
      {
        status: target.status,
        openDate: target.openDate,
        closeDate: target.closeDate,
        listingDate: target.listingDate
      },
      nowMs
    );

    if (isTargetListed) {
      // Listed IPOs keep a minimal lite record: only companyName, boardType, status ("LISTED"),
      // listingDate, priceHigh (issue price for premium/discount), listingPrice (from ipowatch_listed), and sources.
      // Do NOT run band restore, issue size, lot size, registrar, or non-listed-source listingPrice updates.
      if (resolvedPrice && resolvedPrice.high > 0) {
        target.priceHigh = resolvedPrice.high;
      } else if (storedPriceHigh > 0 && target.priceHigh <= 0) {
        target.priceHigh = storedPriceHigh;
      }

      const matchedListingPriceCandidates: SourcedValue<number>[] = [];
      for (const r of group.records) {
        if (!isListedOnlySource(r.source)) {
          continue;
        }
        if (r.listingPrice === undefined || !Number.isFinite(r.listingPrice) || r.listingPrice <= 0) {
          continue;
        }
        const { nameMatches, dateMatches } = doesListingPriceRecordMatchCompany(target, r, nowMs);
        if (!nameMatches) {
          listingPriceNameMismatch.push({
            id: target.id,
            companyName: target.companyName,
            candidateCompanyName: r.companyName,
            candidateListingPrice: r.listingPrice,
            source: sanitizeSourceName(r.source)
          });
          continue;
        }
        if (!dateMatches) {
          continue;
        }
        matchedListingPriceCandidates.push({
          value: r.listingPrice,
          source: r.source,
          family: getSourceFamily(r.source),
          priority: getSourcePriority(r.source, r.isAuthoritative),
          authoritative: isAuthoritativeSource(r.source, r.isAuthoritative)
        });
      }
      const resolvedListingPrice = resolvePrioritizedValue(
        matchedListingPriceCandidates,
        (v) => String(v)
      );
      const priorListingPrice = target.listingPrice;
      const storedListingPrice = matchedExisting?.listingPrice ?? 0;
      const withinRefreshWindow = isWithinListingPriceRefreshWindow(target, nowMs);
      const hasIpowatchEqualToHigh =
        target.priceHigh > 0 &&
        matchedListingPriceCandidates.some(
          (c) => isListedOnlySource(c.source) && c.value === target.priceHigh
        );

      if (resolvedListingPrice !== undefined && resolvedListingPrice > 0) {
        if (withinRefreshWindow || !target.listingPrice || target.listingPrice <= 0) {
          target.listingPrice = resolvedListingPrice;
        }
      } else if (storedListingPrice > 0 && (!target.listingPrice || target.listingPrice <= 0)) {
        target.listingPrice = storedListingPrice;
      }

      target.status = "LISTED";
      target.sources = Array.from(
        new Set([
          ...(target.sources ?? []).map(sanitizeSourceName),
          ...group.records.map((r) => sanitizeSourceName(r.source))
        ])
      ).sort();

      if (hasIpowatchEqualToHigh) {
        ipowatchEqualHighEntries.push({
          candidateIndex: candidateItems.length,
          priorListingPrice,
          nonSuspectCandidates: [],
          withinRefreshWindow
        });
      }

      candidateItems.push(toListedLiteItem(target, nowMs));
      continue;
    }

    // Apply resolved price band with lastRealPriceLow/lastRealPriceHigh history protection:
    // - Real band (priceLow < priceHigh) from any source ALWAYS updates priceLow, priceHigh,
    //   lastRealPriceLow, and lastRealPriceHigh.
    // - Single-price NEVER replaces a real band: if incoming/merged priceLow is unknown or equal
    //   to priceHigh and lastRealPriceLow > 0, restore lastRealPriceLow/lastRealPriceHigh,
    //   clear priceBandIncomplete, and log bandRestoredFromHistory.
    // - Only when no real band history exists: keep priceLow = 0 during merge and mark
    //   priceBandIncomplete = true (final write sets priceLow = priceHigh).
    if (!resolvedPrice && storedPriceHigh > 0 && zeroOrBlankIncoming.priceHigh && target.priceHigh <= 0) {
      target.priceHigh = storedPriceHigh;
      if (target.priceLow <= 0 && storedPriceLow > 0) {
        target.priceLow = storedPriceLow;
      }
      if (matchedExisting?.priceBandIncomplete && !isRealPriceBand(target.priceLow, target.priceHigh)) {
        target.priceBandIncomplete = true;
      }
    }

    const storedHistory = resolveStoredLastRealBand(target);
    target.lastRealPriceLow = storedHistory.lastRealPriceLow;
    target.lastRealPriceHigh = storedHistory.lastRealPriceHigh;

    if (resolvedPrice) {
      if (resolvedPrice.isRealBand && resolvedPrice.low !== undefined) {
        target.priceLow = resolvedPrice.low;
        target.priceHigh = resolvedPrice.high;
        target.lastRealPriceLow = resolvedPrice.low;
        target.lastRealPriceHigh = resolvedPrice.high;
        delete target.priceBandIncomplete;
      } else if (
        target.lastRealPriceLow > 0 &&
        target.lastRealPriceHigh > target.lastRealPriceLow
      ) {
        const wrongBand =
          !isRealPriceBand(target.priceLow, target.priceHigh) && target.priceHigh > 0
            ? formatBandForLog(target.priceLow, target.priceHigh)
            : formatBandForLog(resolvedPrice.low, resolvedPrice.high);
        const restoredBand = `${target.lastRealPriceLow}-${target.lastRealPriceHigh}`;
        target.priceLow = target.lastRealPriceLow;
        target.priceHigh = target.lastRealPriceHigh;
        delete target.priceBandIncomplete;
        bandRestoredFromHistory.push({
          id: target.id,
          companyName: target.companyName,
          wrongBand,
          restoredBand
        });
      } else {
        target.priceLow = 0;
        target.priceHigh = resolvedPrice.high;
        target.lastRealPriceLow = 0;
        target.lastRealPriceHigh = 0;
        target.priceBandIncomplete = true;
        priceBandIncomplete.push({
          id: target.id,
          companyName: target.companyName,
          priceHigh: resolvedPrice.high,
          sources: resolvedPrice.allSources
        });
      }
    } else if (
      !isRealPriceBand(target.priceLow, target.priceHigh) &&
      target.lastRealPriceLow > 0 &&
      target.lastRealPriceHigh > target.lastRealPriceLow
    ) {
      const wrongBand = formatBandForLog(target.priceLow, target.priceHigh);
      const restoredBand = `${target.lastRealPriceLow}-${target.lastRealPriceHigh}`;
      target.priceLow = target.lastRealPriceLow;
      target.priceHigh = target.lastRealPriceHigh;
      delete target.priceBandIncomplete;
      bandRestoredFromHistory.push({
        id: target.id,
        companyName: target.companyName,
        wrongBand,
        restoredBand
      });
    } else if (isRealPriceBand(target.priceLow, target.priceHigh)) {
      delete target.priceBandIncomplete;
    }

    if (!resolvedPrice && storedPriceHigh > 0 && zeroOrBlankIncoming.priceHigh && target.priceHigh > 0) {
      recordKeptStored(
        "priceHigh",
        storedPriceHigh,
        zeroOrBlankIncoming.priceHigh.value,
        zeroOrBlankIncoming.priceHigh.source
      );
    }

    if (!(resolvedPrice?.isRealBand) && storedPriceLow > 0 && zeroOrBlankIncoming.priceLow) {
      if (target.priceLow <= 0 && (!resolvedPrice || resolvedPrice.high >= storedPriceLow)) {
        target.priceLow = storedPriceLow;
        if (target.priceHigh <= 0 && storedPriceHigh > 0) {
          target.priceHigh = storedPriceHigh;
        }
        if (isRealPriceBand(target.priceLow, target.priceHigh)) {
          target.lastRealPriceLow = target.priceLow;
          target.lastRealPriceHigh = target.priceHigh;
          delete target.priceBandIncomplete;
        }
      }
      if (target.priceLow > 0) {
        recordKeptStored(
          "priceLow",
          storedPriceLow,
          zeroOrBlankIncoming.priceLow.value,
          zeroOrBlankIncoming.priceLow.source
        );
      }
    }

    // Apply resolved lot size (Rule 4: new positive value wins over stale stored value; 0 never overwrites stored)
    const storedLot = matchedExisting?.lotSize ?? 0;
    if (resolvedLot !== undefined && resolvedLot > 0) {
      target.lotSize = resolvedLot;
    } else if (storedLot > 0 && zeroOrBlankIncoming.lotSize) {
      target.lotSize = storedLot;
      recordKeptStored(
        "lotSize",
        storedLot,
        zeroOrBlankIncoming.lotSize.value,
        zeroOrBlankIncoming.lotSize.source
      );
    }

    // Apply resolved total issue size (Rule 3 & Rule 4: new resolved value wins over stale stored value;
    // 0 never overwrites stored; log issueSizeChanged with winning source whenever a stored value changes)
    const storedIssueSize = matchedExisting?.issueSizeCr ?? 0;
    if (resolvedIssueSize !== undefined && resolvedIssueSize.value > 0) {
      if (
        storedIssueSize > 0 &&
        Math.abs(resolvedIssueSize.value - storedIssueSize) >= 0.005
      ) {
        issueSizeChanged.push({
          id: target.id,
          companyName: target.companyName,
          oldValue: storedIssueSize,
          newValue: resolvedIssueSize.value,
          source: resolvedIssueSize.source
        });
      }
      target.issueSizeCr = resolvedIssueSize.value;
    } else if (storedIssueSize > 0 && zeroOrBlankIncoming.issueSizeCr) {
      target.issueSizeCr = storedIssueSize;
      recordKeptStored(
        "issueSizeCr",
        storedIssueSize,
        zeroOrBlankIncoming.issueSizeCr.value,
        zeroOrBlankIncoming.issueSizeCr.source
      );
    }

    // Registrar: write ONLY when detected from a source naming a known registrar
    // (both registrarName and registrarUrl must come from the same map entry; never guess
    // from companyName, never write a default, never write blocked aggregator URLs).
    const detectedRegistrar = resolveRegistrarFromRecords(group.records);
    if (detectedRegistrar) {
      target.registrarName = detectedRegistrar.name;
      target.registrarUrl = detectedRegistrar.portalUrl;
    } else {
      const existingRegistrar = resolveRegistrarFromFields(
        target.registrarName,
        target.registrarUrl
      );
      if (existingRegistrar) {
        target.registrarName = existingRegistrar.name;
        target.registrarUrl = existingRegistrar.portalUrl;
      } else {
        target.registrarName = "";
        target.registrarUrl = "";
      }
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

    // Official actual listing price (decoded L@price from InvestorGain or IPOWatch listed):
    // - Never reject any listingPrice based on its distance from priceHigh (any premium or discount is valid).
    // - Match each listingPrice candidate to target by canonicalName and listing date.
    //   If the company name does not match, record listingPriceNameMismatch with target.id and skip it.
    // - Keep refreshing listingPrice for listed IPOs during their first 3 days after listing
    //   (and backfill whenever missing/0); 0 never overwrites a stored positive listingPrice.
    const matchedListingPriceCandidates: SourcedValue<number>[] = [];
    for (const r of group.records) {
      if (r.listingPrice === undefined || !Number.isFinite(r.listingPrice) || r.listingPrice <= 0) {
        continue;
      }
      const { nameMatches, dateMatches } = doesListingPriceRecordMatchCompany(target, r, nowMs);
      if (!nameMatches) {
        listingPriceNameMismatch.push({
          id: target.id,
          companyName: target.companyName,
          candidateCompanyName: r.companyName,
          candidateListingPrice: r.listingPrice,
          source: sanitizeSourceName(r.source)
        });
        continue;
      }
      if (!dateMatches) {
        continue;
      }
      matchedListingPriceCandidates.push({
        value: r.listingPrice,
        source: r.source,
        family: getSourceFamily(r.source),
        priority: getSourcePriority(r.source, r.isAuthoritative),
        authoritative: isAuthoritativeSource(r.source, r.isAuthoritative)
      });
    }
    const resolvedListingPrice = resolvePrioritizedValue(
      matchedListingPriceCandidates,
      (v) => String(v)
    );

    const priorListingPrice = target.listingPrice;
    const storedListingPrice = matchedExisting?.listingPrice ?? 0;
    const withinRefreshWindow = isWithinListingPriceRefreshWindow(target, nowMs);
    const hasIpowatchEqualToHigh =
      isIpoListed(target, nowMs) &&
      target.priceHigh > 0 &&
      matchedListingPriceCandidates.some(
        (c) => isListedOnlySource(c.source) && c.value === target.priceHigh
      );

    if (resolvedListingPrice !== undefined && resolvedListingPrice > 0) {
      if (withinRefreshWindow || !target.listingPrice || target.listingPrice <= 0) {
        target.listingPrice = resolvedListingPrice;
      }
    } else if (storedListingPrice > 0 && zeroOrBlankIncoming.listingPrice) {
      target.listingPrice = storedListingPrice;
      recordKeptStored(
        "listingPrice",
        storedListingPrice,
        zeroOrBlankIncoming.listingPrice.value,
        zeroOrBlankIncoming.listingPrice.source
      );
    }

    // Compute canonical status & merge source attribution
    target.status = computeIpoStatus(target, nowMs, statusHint ?? target.status);
    target.sources = Array.from(
      new Set([
        ...target.sources.map(sanitizeSourceName),
        ...group.records.map((r) => sanitizeSourceName(r.source))
      ])
    ).sort();
    target.lastSeenAtMs = nowMs;

    if (hasIpowatchEqualToHigh) {
      ipowatchEqualHighEntries.push({
        candidateIndex: candidateItems.length,
        priorListingPrice,
        nonSuspectCandidates: matchedListingPriceCandidates.filter(
          (c) => !(isListedOnlySource(c.source) && c.value === target.priceHigh)
        ),
        withinRefreshWindow
      });
    }

    candidateItems.push(stripLegacyGmpFields(target));
  }

  // Listing price sanity: if ipowatch_listed reports listingPrice === priceHigh for 3+ listed IPOs
  // in the same run, treat those values as suspect (do not write them and record their ids).
  const listingPriceSuspectIds: string[] = [];
  if (ipowatchEqualHighEntries.length >= 3) {
    const seenSuspectIds = new Set<string>();
    for (const entry of ipowatchEqualHighEntries) {
      const item = candidateItems[entry.candidateIndex];
      if (!item) continue;
      if (!seenSuspectIds.has(item.id)) {
        seenSuspectIds.add(item.id);
        listingPriceSuspectIds.push(item.id);
      }
      const fallbackResolved = resolvePrioritizedValue(
        entry.nonSuspectCandidates,
        (v) => String(v)
      );
      if (fallbackResolved !== undefined && fallbackResolved > 0) {
        if (
          entry.withinRefreshWindow ||
          !entry.priorListingPrice ||
          entry.priorListingPrice <= 0
        ) {
          item.listingPrice = fallbackResolved;
        } else {
          item.listingPrice = entry.priorListingPrice;
        }
      } else if (entry.priorListingPrice !== undefined && entry.priorListingPrice > 0) {
        item.listingPrice = entry.priorListingPrice;
      } else {
        delete item.listingPrice;
      }
    }
  }

  // Carry over stored listed IPOs whose listingDate is within the last 14 days (IST)
  // AND stored CLOSED allotment-phase IPOs whose listingDate has not arrived yet,
  // even if no source listed them in the current run.
  const todayIst = startOfIstDayMs(nowMs);
  const rawCarriedByListingWindowIds = new Set<string>();
  const rawAllotmentCarriedOverIds = new Set<string>();
  const withdrawnExistingKeys = groups
    .filter((g) => g.hasWithdrawn)
    .map((g) => ({
      normalizedKey: g.normalizedKey,
      companyName: g.representativeName
    }));

  for (const existing of existingItems) {
    const cleanedName = cleanCompanyName(existing.companyName);
    const normalizedKey = existing.normalizedKey || normalizeCompanyKey(cleanedName);
    if (
      isPlaceholderCompanyName(existing.companyName) ||
      isPlaceholderCompanyName(cleanedName) ||
      !normalizedKey ||
      isWithdrawnOrCancelled(existing.companyName)
    ) {
      continue;
    }

    const isMarkedWithdrawnByIncoming = withdrawnExistingKeys.some((w) =>
      areSameCompanyName(
        { companyName: cleanedName, normalizedKey },
        { companyName: w.companyName, normalizedKey: w.normalizedKey }
      )
    );
    if (isMarkedWithdrawnByIncoming) {
      continue;
    }

    const alreadyPresent = candidateItems.some((cand) => {
      if (cand.id && existing.id && cand.id === existing.id) return true;
      if (
        cand.investorgainId &&
        existing.investorgainId &&
        cand.investorgainId.trim() === existing.investorgainId.trim()
      ) {
        return true;
      }
      return (
        areSameCompany(cand, existing) ||
        areCanonicalSameCompanyWithDates(cand, existing, nowMs)
      );
    });
    if (alreadyPresent) continue;

    const listingMs = parseFlexibleDateMs(existing.listingDate, nowMs);
    if (listingMs !== null && isIpoListed(existing, nowMs)) {
      const daysSinceListing = Math.round((todayIst - listingMs) / DAY_MS);
      if (daysSinceListing < 0 || daysSinceListing > RECENTLY_LISTED_WINDOW_DAYS) continue;

      const carried = toListedLiteItem(
        {
          ...existing,
          companyName: cleanedName,
          normalizedKey,
          id: existing.id || makeIpoId(normalizedKey, existing.boardType),
          status: "LISTED",
          sources: [...(existing.sources ?? [])].map(sanitizeSourceName).sort()
        },
        nowMs
      );
      candidateItems.push(carried);
      rawCarriedByListingWindowIds.add(carried.id);
      continue;
    }

    const effectiveStatus = computeIpoStatus(existing, nowMs, existing.status);
    if (
      (existing.status === "CLOSED" || effectiveStatus === "CLOSED") &&
      !isIpoListed(existing, nowMs) &&
      existing.status !== "LISTED"
    ) {
      const normalizedExisting = normalizeStoredSubscriptionFields(existing);
      const carriedClosed: IpoBundleItem = stripLegacyGmpFields({
        ...normalizedExisting,
        id: existing.id || makeIpoId(normalizedKey, existing.boardType),
        companyName: cleanedName,
        normalizedKey,
        status: "CLOSED",
        sources: [...(existing.sources ?? [])].map(sanitizeSourceName).sort()
      });
      const storedHistory = resolveStoredLastRealBand(carriedClosed);
      if (
        !isRealPriceBand(carriedClosed.priceLow, carriedClosed.priceHigh) &&
        storedHistory.lastRealPriceLow > 0 &&
        storedHistory.lastRealPriceHigh > storedHistory.lastRealPriceLow
      ) {
        const wrongBand = formatBandForLog(carriedClosed.priceLow, carriedClosed.priceHigh);
        const restoredBand = `${storedHistory.lastRealPriceLow}-${storedHistory.lastRealPriceHigh}`;
        carriedClosed.priceLow = storedHistory.lastRealPriceLow;
        carriedClosed.priceHigh = storedHistory.lastRealPriceHigh;
        carriedClosed.lastRealPriceLow = storedHistory.lastRealPriceLow;
        carriedClosed.lastRealPriceHigh = storedHistory.lastRealPriceHigh;
        delete carriedClosed.priceBandIncomplete;
        bandRestoredFromHistory.push({
          id: carriedClosed.id,
          companyName: carriedClosed.companyName,
          wrongBand,
          restoredBand
        });
      }
      candidateItems.push(carriedClosed);
      rawAllotmentCarriedOverIds.add(carriedClosed.id);
    }
  }

  // Collapse any remaining canonical duplicates among candidate items before matching subscriptions
  const { items: dedupedCandidates, duplicatesMerged } = deduplicateBundleItemsWithStats(
    candidateItems,
    nowMs
  );

  // Match subscription records to catalog items by investorgainId first, then canonical name + boardType.
  // Unmatched rows go to droppedByReason.noCatalogMatch. Listed items are skipped entirely.
  const matchedSubByCandidate = new Map<number, RawSubscriptionRecord[]>();
  let subscriptionRowsMatched = 0;

  for (const rawSub of newSubRecords) {
    const sub: RawSubscriptionRecord = {
      ...rawSub,
      source: sanitizeSourceName(rawSub.source)
    };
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
    if (isItemEffectivelyListed(dedupedCandidates[idx], nowMs)) {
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

  // Apply subscription records with InvestorGain-only headlines, NSE informational snapshot & post-close freezing
  const empFetchedIdsSet = new Set<string>();
  const anchorFetchedIdsSet = new Set<string>();
  const empNotFoundIdsSet = new Set<string>();
  const withSubscriptions = dedupedCandidates.map((item, idx) => {
    if (isItemEffectivelyListed(item, nowMs)) {
      return item;
    }
    const matchingSubs = matchedSubByCandidate.get(idx) ?? [];
    return mergeSubscriptionsIntoItem(
      item,
      matchingSubs,
      nowMs,
      conflicts,
      subscriptionInconsistencies,
      didRunSubscriptionRefresh,
      nseSetsRejected,
      subscriptionKeptStored,
      subscriptionNseIgnored,
      subscriptionFreezeDeferred,
      empFetchedIdsSet,
      anchorFetchedIdsSet,
      empNotFoundIdsSet
    );
  });

  const selection = selectRelevantIpos(
    withSubscriptions,
    nowMs,
    maxIposActive,
    preDropped,
    maxIposListed
  );

  const priceOverrideResult = applyPriceOverridesWithStats(selection.ipos, overrides, nowMs);
  const registrarAppliedIpos = applyRegistrarOverrides(
    priceOverrideResult.items,
    overrides,
    undefined,
    nowMs
  );
  const issueSizeReconciled = reconcileIssueSizeChanges({
    previousItems: existingItems,
    nextItems: registrarAppliedIpos,
    recordedChanges: issueSizeChanged,
    ipoRecords: newIpoRecords,
    subRecords: newSubRecords,
    nowMs
  });
  const selectedIpos = applyListedLiteRecords(issueSizeReconciled.items, nowMs).items;
  const finalIssueSizeChanged = issueSizeReconciled.issueSizeChanged;
  const finalKeptStoredValue = [...keptStoredValue, ...issueSizeReconciled.keptStoredValue];
  const selectedIncompleteIds = new Set(
    selectedIpos.filter((item) => Boolean(item.priceBandIncomplete)).map((item) => item.id)
  );
  const finalPriceBandIncomplete = priceBandIncomplete.filter((n) =>
    selectedIncompleteIds.has(n.id)
  );
  const carriedByListingWindow = selectedIpos
    .filter((item) => rawCarriedByListingWindowIds.has(item.id))
    .map((item) => item.id);
  const allotmentCarriedOver = selectedIpos
    .filter((item) => rawAllotmentCarriedOverIds.has(item.id))
    .map((item) => item.id);
  const hasIncomingIpoWatchListed = newIpoRecords.some(
    (r) => sanitizeSourceName(r.source) === "ipowatch_listed"
  );
  const listedFromIpowatch = hasIncomingIpoWatchListed
    ? selectedIpos
        .filter((item) => isIpoListed(item, nowMs) && item.sources.includes("ipowatch_listed"))
        .map((item) => item.id)
    : [];

  // Compute source breakdown: newlySelected vs carriedOverUnchanged vs updated vs dropped
  let newlySelected = 0;
  let carriedOverUnchanged = 0;
  let updated = 0;
  for (const item of selectedIpos) {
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
    ipos: selectedIpos,
    stats,
    conflicts,
    boardTypeConflicts,
    priceBandIncomplete: finalPriceBandIncomplete,
    bandRestoredFromHistory,
    overridePriceApplied: priceOverrideResult.applied,
    keptStoredValue: finalKeptStoredValue,
    issueSizeChanged: finalIssueSizeChanged,
    subscriptionInconsistencies,
    nseSetsRejected,
    subscriptionKeptStored,
    subscriptionNseIgnored,
    subscriptionFreezeDeferred,
    listingPriceNameMismatch,
    listingPriceSuspectIds,
    listedCapDroppedIds: selection.listedCapDroppedIds,
    activeDroppedByCap: selection.activeDroppedByCap,
    carriedByListingWindow,
    allotmentCarriedOver,
    listedFromIpowatch,
    droppedNonIpo: selection.droppedNonIpo,
    empFetchedIds: Array.from(empFetchedIdsSet),
    anchorFetchedIds: Array.from(anchorFetchedIdsSet),
    empNotFoundIds: Array.from(empNotFoundIdsSet),
    subscriptionRowsMatched,
    duplicatesMerged
  };
}

/**
 * Finds which non-listed-only incoming record in the current run produced `issueSizeCr`
 * for `item` (checking catalog records first, then subscription records).
 */
export function findIssueSizeSourceInRecords(
  item: Pick<
    IpoBundleItem,
    "id" | "companyName" | "normalizedKey" | "boardType" | "investorgainId" | "openDate" | "closeDate"
  >,
  issueSizeCr: number,
  ipoRecords: readonly RawIpoRecord[],
  subRecords: readonly RawSubscriptionRecord[] = [],
  nowMs: number = Date.now()
): string | undefined {
  for (const r of ipoRecords) {
    if (isListedOnlySource(r.source)) continue;
    if (r.issueSizeCr === undefined || r.issueSizeCr <= 0) continue;
    if (Math.abs(r.issueSizeCr - issueSizeCr) >= 0.005) continue;
    const cleaned = cleanCompanyName(r.companyName);
    const normKey = normalizeCompanyKey(cleaned);
    const igMatch =
      Boolean(item.investorgainId && r.investorgainId) &&
      item.investorgainId!.trim() === r.investorgainId!.trim();
    if (
      igMatch ||
      areSameCompany(item, {
        companyName: cleaned,
        normalizedKey: normKey,
        boardType: r.boardType
      }) ||
      areCanonicalSameCompanyWithDates(
        item,
        {
          companyName: cleaned,
          normalizedKey: normKey,
          openDate: r.openDate,
          closeDate: r.closeDate
        },
        nowMs
      )
    ) {
      return sanitizeSourceName(r.source);
    }
  }

  for (const s of subRecords) {
    if (s.issueSizeCr === undefined || s.issueSizeCr <= 0) continue;
    if (Math.abs(s.issueSizeCr - issueSizeCr) >= 0.005) continue;
    const cleaned = cleanCompanyName(s.companyName);
    const normKey = normalizeCompanyKey(cleaned);
    const igMatch =
      Boolean(item.investorgainId && s.investorgainId) &&
      item.investorgainId!.trim() === s.investorgainId!.trim();
    if (
      igMatch ||
      areSameCompany(item, {
        companyName: cleaned,
        normalizedKey: normKey,
        boardType: s.boardType
      }) ||
      areCanonicalSameCompanyWithDates(
        item,
        {
          companyName: cleaned,
          normalizedKey: normKey,
          closeDate: s.closeDate
        },
        nowMs
      )
    ) {
      return sanitizeSourceName(s.source);
    }
  }

  return undefined;
}

/**
 * Guarantees that every `issueSizeCr` change between `previousItems` and `nextItems` is
 * attributed to a source from the current run (`issueSizeChanged`). If no source in the run
 * produced the changed value, reverts to the stored `issueSizeCr` and records `keptStoredValue`.
 */
export function reconcileIssueSizeChanges(params: {
  previousItems: readonly IpoBundleItem[];
  nextItems: IpoBundleItem[];
  recordedChanges: readonly IssueSizeChangedNotice[];
  ipoRecords: readonly RawIpoRecord[];
  subRecords?: readonly RawSubscriptionRecord[];
  nowMs?: number;
}): {
  items: IpoBundleItem[];
  issueSizeChanged: IssueSizeChangedNotice[];
  keptStoredValue: KeptStoredValueNotice[];
} {
  const nowMs = params.nowMs ?? Date.now();
  const subRecords = params.subRecords ?? [];
  const issueSizeChanged: IssueSizeChangedNotice[] = [];
  const keptStoredValue: KeptStoredValueNotice[] = [];
  const seenChangedIds = new Set<string>();

  const items = params.nextItems.map((item) => {
    if (isItemEffectivelyListed(item, nowMs)) {
      return item;
    }
    const prev =
      params.previousItems.find((e) => e.id && item.id && e.id === item.id) ??
      (item.investorgainId
        ? params.previousItems.find(
            (e) => e.investorgainId?.trim() === item.investorgainId?.trim()
          )
        : undefined) ??
      params.previousItems.find((e) => areSameCompany(e, item)) ??
      params.previousItems.find((e) => areCanonicalSameCompanyWithDates(e, item, nowMs));

    if (!prev || prev.issueSizeCr <= 0) {
      return item;
    }

    if (item.issueSizeCr > 0 && Math.abs(item.issueSizeCr - prev.issueSizeCr) >= 0.005) {
      const recorded = params.recordedChanges.find(
        (n) =>
          (n.id === item.id || n.id === prev.id) &&
          Math.abs(n.newValue - item.issueSizeCr) < 0.005
      );
      const source =
        recorded?.source ||
        findIssueSizeSourceInRecords(item, item.issueSizeCr, params.ipoRecords, subRecords, nowMs);

      if (source) {
        if (!seenChangedIds.has(item.id)) {
          seenChangedIds.add(item.id);
          issueSizeChanged.push({
            id: item.id,
            companyName: item.companyName,
            oldValue: prev.issueSizeCr,
            newValue: item.issueSizeCr,
            source: sanitizeSourceName(source)
          });
        }
        return item;
      }

      // No source in this run produced the changed value -> keep the stored value
      keptStoredValue.push({
        id: item.id,
        companyName: item.companyName,
        field: "issueSizeCr",
        stored: prev.issueSizeCr,
        incoming: item.issueSizeCr
      });
      return {
        ...item,
        issueSizeCr: prev.issueSizeCr
      };
    }

    return item;
  });

  return { items, issueSizeChanged, keptStoredValue };
}

/**
 * Convenience wrapper returning only the selected IPO array.
 */
export function mergeIpoCatalog(
  existingItems: IpoBundleItem[],
  newIpoRecords: RawIpoRecord[],
  newSubRecords: RawSubscriptionRecord[],
  nowMs: number = Date.now(),
  maxIposActive: number = parseMaxIposActive(),
  maxIposListed: number = parseMaxIposListed(),
  overrides: readonly IpoOverrideRecord[] = []
): IpoBundleItem[] {
  return mergeIpoCatalogWithStats(
    existingItems,
    newIpoRecords,
    newSubRecords,
    nowMs,
    maxIposActive,
    newSubRecords.length > 0,
    maxIposListed,
    overrides
  ).ipos;
}

export interface ApplyNseIpoDetailsResult {
  items: IpoBundleItem[];
  appliedIds: string[];
  registrarMismatchCount: number;
}

/**
 * Applies official NSE `/api/ipo-detail` offer facts to active (non-listed) IPO items.
 *
 * Precedence:
 * - Admin overrides (registrar overrides / confirmed registrar) ALWAYS win.
 * - NSE ipo-detail (official) wins over aggregator values for `faceValue`, `freshIssueCr`,
 *   `ofsCr`, `brlms`, `bidCloseTimeIst`, and `upiCutoffTimeIst`, logging `offerFactsFromNse`
 *   whenever a value changes.
 * - For `freshIssueCr` + `ofsCr`, enforces ±2% sanity check against `item.issueSizeCr` when
 *   `item.issueSizeCr > 0`; on mismatch, logs `nse_ipo_detail_issue_size_mismatch` and sets
 *   both to `null`.
 * - Registrar is verification-only: NEVER overwrites override/confirmed registrar; logs
 *   `registrarMismatch` if NSE differs from current/override registrar.
 * - NEVER writes any RHP archive URL into the bundle.
 */
export function applyNseIpoDetailsToBundle(
  items: IpoBundleItem[],
  details: readonly NseIpoDetailRecord[],
  overrides: readonly IpoOverrideRecord[] = [],
  fileOverrides?: LoadedRegistrarOverrides,
  nowMs: number = Date.now(),
  log?: (line: string) => void
): ApplyNseIpoDetailsResult {
  if (!details || details.length === 0) {
    return { items, appliedIds: [], registrarMismatchCount: 0 };
  }

  const lookup = buildOverrideLookup(overrides);
  const bySymbol = new Map<string, NseIpoDetailRecord>();
  for (const d of details) {
    const sym = d.symbol.trim().toUpperCase();
    if (sym && !bySymbol.has(sym)) {
      bySymbol.set(sym, d);
    }
  }

  const appliedIds: string[] = [];
  let registrarMismatchCount = 0;

  const updated = items.map((item) => {
    if (isItemEffectivelyListed(item, nowMs)) {
      return item;
    }

    const itemSym = item.nseSymbol?.trim().toUpperCase();
    const detail =
      (itemSym ? bySymbol.get(itemSym) : undefined) ??
      details.find((d) =>
        areSameCompany(
          {
            companyName: d.companyName,
            boardType: d.boardType ?? item.boardType
          },
          item
        )
      );
    if (!detail) return item;

    let changed = false;
    const next: IpoBundleItem = { ...item };

    if (typeof detail.faceValue === "number" && Number.isFinite(detail.faceValue) && detail.faceValue > 0) {
      if (next.faceValue !== detail.faceValue) {
        next.faceValue = detail.faceValue;
        changed = true;
      }
    }

    const resolvedSplit = detail.issueSizeRaw
      ? parseNseIssueSizeSplit(detail.issueSizeRaw, item.priceHigh)
      : detail.issueSizeParsed
        ? { freshIssueCr: detail.freshIssueCr, ofsCr: detail.ofsCr, parsed: true }
        : { freshIssueCr: null, ofsCr: null, parsed: false };

    if (resolvedSplit.parsed) {
      const sumCr = (resolvedSplit.freshIssueCr ?? 0) + (resolvedSplit.ofsCr ?? 0);
      const hasBaseline = typeof item.issueSizeCr === "number" && Number.isFinite(item.issueSizeCr) && item.issueSizeCr > 0;
      const withinTolerance =
        !hasBaseline || Math.abs(sumCr - item.issueSizeCr) / item.issueSizeCr <= 0.02;

      if (!withinTolerance) {
        log?.(
          JSON.stringify({
            event: "nse_ipo_detail_issue_size_mismatch",
            id: item.id,
            companyName: item.companyName,
            symbol: detail.symbol,
            freshIssueCr: resolvedSplit.freshIssueCr,
            ofsCr: resolvedSplit.ofsCr,
            sumCr: Math.round(sumCr * 10000) / 10000,
            issueSizeCr: item.issueSizeCr
          })
        );
        if (next.freshIssueCr !== null || next.ofsCr !== null) {
          next.freshIssueCr = null;
          next.ofsCr = null;
          changed = true;
        }
      } else {
        const nextFresh = resolvedSplit.freshIssueCr;
        const nextOfs = resolvedSplit.ofsCr;
        if (next.freshIssueCr !== nextFresh || next.ofsCr !== nextOfs) {
          next.freshIssueCr = nextFresh;
          next.ofsCr = nextOfs;
          changed = true;
        }
      }
    }

    if (Array.isArray(detail.brlms) && detail.brlms.length > 0) {
      const prevJson = JSON.stringify(next.brlms ?? []);
      const nextJson = JSON.stringify(detail.brlms);
      if (prevJson !== nextJson) {
        next.brlms = [...detail.brlms];
        changed = true;
      }
    }

    if (detail.bidCloseTimeIst?.trim()) {
      const val = detail.bidCloseTimeIst.trim();
      if (next.bidCloseTimeIst !== val) {
        next.bidCloseTimeIst = val;
        changed = true;
      }
    }

    if (detail.upiCutoffTimeIst?.trim()) {
      const val = detail.upiCutoffTimeIst.trim();
      if (next.upiCutoffTimeIst !== val) {
        next.upiCutoffTimeIst = val;
        changed = true;
      }
    }

    // ONE offerFactsFromNse event per matched IPO (no cap)
    log?.(
      JSON.stringify({
        event: "offerFactsFromNse",
        id: item.id,
        symbol: detail.symbol,
        faceValue: next.faceValue ?? null,
        freshIssueCr: next.freshIssueCr ?? null,
        ofsCr: next.ofsCr ?? null,
        brlmsCount: Array.isArray(next.brlms) ? next.brlms.length : 0,
        bidCloseTimeIst: next.bidCloseTimeIst ?? null,
        upiCutoffTimeIst: next.upiCutoffTimeIst ?? null
      })
    );

    // Registrar verification ONLY — never overwrite override or stored confirmed registrar!
    if (detail.detectedRegistrarName) {
      const itemCanonical = canonicalComparisonName(item.companyName || item.normalizedKey);
      const fileMatched =
        fileOverrides && fileOverrides.byCanonicalName.size > 0 && itemCanonical
          ? fileOverrides.byCanonicalName.get(itemCanonical)
          : undefined;

      const matchedOverride = findMatchingOverride(item, lookup);
      const overrideName = matchedOverride?.registrarName?.trim() ?? "";
      const rawOverrideUrl = matchedOverride?.registrarUrl?.trim() ?? "";
      const overrideUrl =
        rawOverrideUrl && !isBlockedRegistrarUrl(rawOverrideUrl) ? rawOverrideUrl : "";
      const firestoreMatched =
        overrideName || overrideUrl
          ? (overrideName ? registrarByName(overrideName) : null) ??
            (overrideUrl ? registrarFromUrl(overrideUrl) : null) ??
            (overrideName ? detectRegistrar(overrideName) : null)
          : null;

      const isOverride = Boolean(fileMatched || firestoreMatched);
      const currentRegistrarName =
        fileMatched?.name ??
        firestoreMatched?.name ??
        (item.registrarName?.trim() || "");

      if (
        currentRegistrarName &&
        currentRegistrarName.toLowerCase() !== detail.detectedRegistrarName.toLowerCase()
      ) {
        registrarMismatchCount += 1;
        log?.(
          JSON.stringify({
            event: "registrarMismatch",
            id: item.id,
            companyName: item.companyName,
            symbol: detail.symbol,
            nseRegistrar: detail.detectedRegistrarName,
            ...(detail.registrarRaw ? { nseRegistrarRaw: detail.registrarRaw } : {}),
            currentRegistrar: currentRegistrarName,
            isOverride
          })
        );
      }
    }

    if (changed) {
      appliedIds.push(item.id);
      return next;
    }
    return item;
  });

  return {
    items: updated,
    appliedIds,
    registrarMismatchCount
  };
}
