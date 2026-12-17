import { z } from "zod";
import { DAY_MS, parseFlexibleDateMs } from "./dates.js";
import { isPlaceholderCompanyName } from "./normalize.js";
import type { RawIpoRecord, RawSubscriptionRecord } from "./types.js";

export const MIN_SUB_X = 0;
export const MAX_SUB_X = 100000;
export const MAX_BIDDING_WINDOW_DAYS = 45;

export const BoardTypeSchema = z.enum(["MAINBOARD", "SME"]);
export const SmeExchangeSchema = z.enum(["NSE_SME", "BSE_SME"]);
export const BoardTypeConfidenceSchema = z.enum(["explicit", "badge", "min_app", "weak_hint"]);
export const IpoStatusSchema = z.enum(["LIVE", "PRE_APPLY", "UPCOMING", "CLOSED"]);

export const RawIpoRecordSchema = z.object({
  companyName: z.string().min(2),
  boardType: BoardTypeSchema,
  smeExchange: SmeExchangeSchema.optional(),
  boardTypeConfidence: BoardTypeConfidenceSchema.optional(),
  source: z.string().min(1),
  isAuthoritative: z.boolean().optional(),
  isWithdrawn: z.boolean().optional(),
  statusHint: IpoStatusSchema.optional(),
  nseSymbol: z.string().optional(),
  investorgainId: z.string().min(1).optional(),
  openDate: z.string().optional(),
  closeDate: z.string().optional(),
  allotmentDate: z.string().optional(),
  listingDate: z.string().optional(),
  priceLow: z.number().finite().optional(),
  priceHigh: z.number().finite().optional(),
  listingPrice: z.number().finite().nonnegative().optional(),
  lotSize: z.number().finite().optional(),
  issueSizeCr: z.number().finite().optional(),
  registrarName: z.string().optional(),
  registrarUrl: z.string().optional()
});

export const DailySubscriptionEntrySchema = z.object({
  dayLabel: z.string().min(1),
  dateLabel: z.string(),
  timeLabel: z.string().optional(),
  qibX: z.number().finite().nonnegative(),
  niiX: z.number().finite().nonnegative(),
  bNiiX: z.number().finite().nonnegative(),
  sNiiX: z.number().finite().nonnegative(),
  retailX: z.number().finite().nonnegative(),
  totalX: z.number().finite().nonnegative()
});

export const AnchorInvestorEntrySchema = z.object({
  name: z.string().min(1),
  sharesAllotted: z.number().finite().nonnegative().nullable(),
  amountCr: z.number().finite().nonnegative().nullable(),
  pctAllocated: z.number().finite().nonnegative().nullable(),
  pctOfIssue: z.number().finite().nonnegative().nullable()
});

export const RawSubscriptionRecordSchema = z.object({
  companyName: z.string().min(2),
  boardType: BoardTypeSchema,
  smeExchange: SmeExchangeSchema.optional(),
  source: z.string().min(1),
  isAuthoritative: z.boolean().optional(),
  nseSymbol: z.string().optional(),
  nseSeries: z.string().optional(),
  investorgainId: z.string().min(1).optional(),
  subscriptionPagePath: z.string().min(1).optional(),
  qibSubX: z.number().finite().optional(),
  bNiiSubX: z.number().finite().optional(),
  sNiiSubX: z.number().finite().optional(),
  niiSubX: z.number().finite().optional(),
  retailSubX: z.number().finite().optional(),
  employeeSubX: z.number().finite().optional(),
  empSubX: z.number().finite().nullable().optional(),
  empShares: z.number().finite().nonnegative().nullable().optional(),
  empLots: z.number().finite().nonnegative().nullable().optional(),
  empPctOfTotal: z.number().finite().nonnegative().nullable().optional(),
  empNotFound: z.boolean().optional(),
  totalSubX: z.number().finite().optional(),
  qibBid: z.number().finite().nonnegative().optional(),
  niiBid: z.number().finite().nonnegative().optional(),
  bNiiBid: z.number().finite().nonnegative().optional(),
  sNiiBid: z.number().finite().nonnegative().optional(),
  totalBid: z.number().finite().nonnegative().optional(),
  issueSizeCr: z.number().finite().optional(),
  priceHigh: z.number().finite().optional(),
  closeDate: z.string().optional(),
  subUpdatedAtMs: z.number().finite().nonnegative(),
  hasExplicitTimestamp: z.boolean().optional(),
  dailySubscriptions: z.array(DailySubscriptionEntrySchema).optional(),
  anchorInvestors: z.array(AnchorInvestorEntrySchema).max(60).optional()
});

export interface ValidationResult<T> {
  valid: boolean;
  value?: T;
  errors: string[];
}

export function isValidSubscriptionValue(sub: number): boolean {
  return Number.isFinite(sub) && sub >= MIN_SUB_X && sub <= MAX_SUB_X;
}

export function validateRawIpoRecord(
  record: RawIpoRecord,
  referenceMs: number = Date.now()
): ValidationResult<RawIpoRecord> {
  const errors: string[] = [];

  const parsed = RawIpoRecordSchema.safeParse(record);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)
    };
  }

  const r = parsed.data;

  // Company name placeholder / header check
  if (isPlaceholderCompanyName(r.companyName)) {
    errors.push(`Invalid or placeholder company name: "${r.companyName}"`);
  }

  // Price band checks
  if (r.priceLow !== undefined && r.priceLow < 0) {
    errors.push(`Negative priceLow: ${r.priceLow}`);
  }
  if (r.priceHigh !== undefined && r.priceHigh < 0) {
    errors.push(`Negative priceHigh: ${r.priceHigh}`);
  }
  if (
    r.priceLow !== undefined &&
    r.priceHigh !== undefined &&
    r.priceHigh < r.priceLow
  ) {
    errors.push(`priceHigh (${r.priceHigh}) < priceLow (${r.priceLow})`);
  }

  // Lot size check: allow 0 (unknown/missing) while rejecting negative or non-integer values
  if (r.lotSize !== undefined && (!Number.isInteger(r.lotSize) || r.lotSize < 0)) {
    errors.push(`Invalid lotSize (must be non-negative integer): ${r.lotSize}`);
  }

  // Issue size check
  if (r.issueSizeCr !== undefined && r.issueSizeCr < 0) {
    errors.push(`Negative issueSizeCr: ${r.issueSizeCr}`);
  }

  // Date ordering & bidding window checks
  const openMs = r.openDate ? parseFlexibleDateMs(r.openDate, referenceMs) : null;
  const closeMs = r.closeDate ? parseFlexibleDateMs(r.closeDate, referenceMs) : null;

  if (r.openDate && openMs === null) {
    errors.push(`Unparseable openDate: "${r.openDate}"`);
  }
  if (r.closeDate && closeMs === null) {
    errors.push(`Unparseable closeDate: "${r.closeDate}"`);
  }
  if (openMs !== null && closeMs !== null) {
    if (closeMs < openMs) {
      errors.push(`closeDate (${r.closeDate}) is before openDate (${r.openDate})`);
    } else {
      const windowDays = Math.round((closeMs - openMs) / DAY_MS);
      if (windowDays > MAX_BIDDING_WINDOW_DAYS) {
        errors.push(`Bidding window (${windowDays} days) exceeds ${MAX_BIDDING_WINDOW_DAYS} days`);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, value: r, errors: [] };
}

export function validateRawSubscriptionRecord(
  record: RawSubscriptionRecord
): ValidationResult<RawSubscriptionRecord> {
  const errors: string[] = [];

  const parsed = RawSubscriptionRecordSchema.safeParse(record);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)
    };
  }

  const r = parsed.data;

  if (isPlaceholderCompanyName(r.companyName)) {
    errors.push(`Invalid or placeholder company name: "${r.companyName}"`);
  }

  const subFields: Array<[string, number | undefined]> = [
    ["qibSubX", r.qibSubX],
    ["bNiiSubX", r.bNiiSubX],
    ["sNiiSubX", r.sNiiSubX],
    ["niiSubX", r.niiSubX],
    ["retailSubX", r.retailSubX],
    ["employeeSubX", r.employeeSubX],
    ["empSubX", r.empSubX ?? undefined],
    ["totalSubX", r.totalSubX]
  ];

  for (const [label, val] of subFields) {
    if (val !== undefined && !isValidSubscriptionValue(val)) {
      errors.push(`${label} (${val}) outside [${MIN_SUB_X}, ${MAX_SUB_X}]`);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, value: r, errors: [] };
}

export function filterValidIpoRecords(
  records: RawIpoRecord[],
  referenceMs: number = Date.now()
): { valid: RawIpoRecord[]; rejectedCount: number } {
  const valid: RawIpoRecord[] = [];
  let rejectedCount = 0;
  for (const rec of records) {
    const res = validateRawIpoRecord(rec, referenceMs);
    if (res.valid && res.value) {
      valid.push(res.value);
    } else {
      rejectedCount += 1;
    }
  }
  return { valid, rejectedCount };
}

export function filterValidSubscriptionRecords(
  records: RawSubscriptionRecord[]
): { valid: RawSubscriptionRecord[]; rejectedCount: number } {
  const valid: RawSubscriptionRecord[] = [];
  let rejectedCount = 0;
  for (const rec of records) {
    const res = validateRawSubscriptionRecord(rec);
    if (res.valid && res.value) {
      valid.push(res.value);
    } else {
      rejectedCount += 1;
    }
  }
  return { valid, rejectedCount };
}
