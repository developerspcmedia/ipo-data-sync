import type { IpoBundleItem, IpoStatus } from "./types.js";

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec"
] as const;

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

export interface IstDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  dayOfWeek: number; // 0=Sun .. 6=Sat
}

export function toIstParts(utcMs: number): IstDateParts {
  const shifted = new Date(utcMs + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    dayOfWeek: shifted.getUTCDay()
  };
}

/** Returns UTC epoch ms corresponding to 00:00:00.000 IST of (year, month, day). */
export function istDateToUtcMs(year: number, month: number, day: number): number | null {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return probe.getTime() - IST_OFFSET_MS;
}

export function startOfIstDayMs(utcMs: number): number {
  const p = toIstParts(utcMs);
  return Date.UTC(p.year, p.month - 1, p.day) - IST_OFFSET_MS;
}

/** Formats UTC ms into "dd MMM yyyy" in IST (e.g., "05 Nov 2026"). */
export function formatIstDate(utcMs: number): string {
  const p = toIstParts(utcMs);
  const dd = String(p.day).padStart(2, "0");
  const mmm = SHORT_MONTHS[p.month - 1];
  return `${dd} ${mmm} ${p.year}`;
}

function cleanDateToken(raw: string): string {
  return raw
    .replace(/\u00a0/g, " ")
    .replace(/(\d{1,2})(st|nd|rd|th)\b/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveYearlessDate(month: number, day: number, referenceMs: number): number | null {
  const refParts = toIstParts(referenceMs);
  const candidates = [refParts.year - 1, refParts.year, refParts.year + 1]
    .map((y) => istDateToUtcMs(y, month, day))
    .filter((ms): ms is number => ms !== null);

  if (candidates.length === 0) return null;
  const refStart = startOfIstDayMs(referenceMs);
  let best = candidates[0];
  let bestDiff = Math.abs(best - refStart);
  for (const c of candidates) {
    const diff = Math.abs(c - refStart);
    if (diff < bestDiff) {
      best = c;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * Flexible parser for Indian IPO date formats, normalizing all dates to 00:00:00 IST.
 * Supports: "25 Nov 2026", "25-Nov-2026", "Nov 25, 2026", "2026-11-25",
 * "25/11/2026", "25-11-2026", "25 Nov 26", yearless "25 Nov", ISO timestamps.
 */
export function parseFlexibleDateMs(raw: string | null | undefined, referenceMs: number = Date.now()): number | null {
  if (!raw) return null;
  const cleaned = cleanDateToken(raw);
  if (
    !cleaned ||
    /^(tba|na|n\/a|nil|none|[\-–—]+|upcoming|to be announced|expected|not announced)$/i.test(cleaned)
  ) {
    return null;
  }

  // Strip trailing time part like "10:30 AM" or "T00:00:00Z" after an ISO date
  const isoMatch = cleaned.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  if (isoMatch) {
    return istDateToUtcMs(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  // dd-MM-yyyy or dd/MM/yyyy
  const dmyNum = cleaned.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmyNum) {
    const day = Number(dmyNum[1]);
    const month = Number(dmyNum[2]);
    const rawYear = Number(dmyNum[3]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    return istDateToUtcMs(year, month, day);
  }

  // dd MMM yyyy or dd-MMM-yyyy or dd MMM yy (optional trailing time)
  const dmyText = cleaned.match(/^(\d{1,2})[\s\-\/,.]+([A-Za-z]{3,9})[\s\-\/,.]+(\d{2,4})(?:\s+.*)?$/);
  if (dmyText) {
    const day = Number(dmyText[1]);
    const month = MONTH_MAP[dmyText[2].toLowerCase()];
    const rawYear = Number(dmyText[3]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (month) return istDateToUtcMs(year, month, day);
  }

  // MMM dd, yyyy or MMM dd yyyy
  const mdyText = cleaned.match(/^([A-Za-z]{3,9})[\s\-\/]+(\d{1,2})(?:[\s,]+(\d{2,4}))(?:\s+.*)?$/);
  if (mdyText) {
    const month = MONTH_MAP[mdyText[1].toLowerCase()];
    const day = Number(mdyText[2]);
    const rawYear = Number(mdyText[3]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (month) return istDateToUtcMs(year, month, day);
  }

  // Yearless: "25 Nov" or "25-Nov"
  const dmText = cleaned.match(/^(\d{1,2})[\s\-]+([A-Za-z]{3,9})$/);
  if (dmText) {
    const day = Number(dmText[1]);
    const month = MONTH_MAP[dmText[2].toLowerCase()];
    if (month) return resolveYearlessDate(month, day, referenceMs);
  }

  // Yearless: "Nov 25"
  const mdText = cleaned.match(/^([A-Za-z]{3,9})[\s\-]+(\d{1,2})$/);
  if (mdText) {
    const month = MONTH_MAP[mdText[1].toLowerCase()];
    const day = Number(mdText[2]);
    if (month) return resolveYearlessDate(month, day, referenceMs);
  }

  return null;
}

export function normalizeDateString(raw: string | null | undefined, referenceMs: number = Date.now()): string | undefined {
  const ms = parseFlexibleDateMs(raw, referenceMs);
  return ms === null ? undefined : formatIstDate(ms);
}

function expectedOrdinalSuffix(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return "th";
  switch (day % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

/**
 * Parses an IST timestamp with optional ordinal suffix and 24h or 12h time, e.g.:
 * - "27th Nov 17:55"
 * - "1st Dec 09:30"
 * - "27 Nov 2026 17:55"
 * - "27-Nov 5:55 PM"
 * Infers the year closest to `referenceMs` in IST when year is omitted.
 */
export function parseOrdinalIstTimestampMs(
  raw: string | null | undefined,
  referenceMs: number = Date.now()
): number | null {
  if (!raw) return null;
  const trimmed = raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!trimmed) return null;

  // Match "27th Nov 17:55", "27 Nov 2026 17:55", "27-Nov 17:55", "27th Nov 5:55 PM"
  const m = trimmed.match(
    /^(\d{1,2})(st|nd|rd|th)?[\s\-]+([A-Za-z]{3,9})(?:[\s\-,]+(\d{2,4}))?\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i
  );
  if (!m) return null;

  const day = Number(m[1]);
  const ordinal = m[2]?.toLowerCase();
  const month = MONTH_MAP[m[3].toLowerCase()];
  const rawYear = m[4] ? Number(m[4]) : undefined;
  let hours = Number(m[5]);
  const minutes = Number(m[6]);
  const ampm = m[7]?.toUpperCase();

  if (!month || day < 1 || day > 31 || minutes < 0 || minutes > 59) return null;
  if (ordinal && expectedOrdinalSuffix(day) !== ordinal) return null;

  if (ampm) {
    if (hours < 1 || hours > 12) return null;
    if (ampm === "PM" && hours < 12) hours += 12;
    if (ampm === "AM" && hours === 12) hours = 0;
  } else if (hours < 0 || hours > 23) {
    return null;
  }

  let dateStartMs: number | null;
  if (rawYear !== undefined) {
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    dateStartMs = istDateToUtcMs(year, month, day);
  } else {
    dateStartMs = resolveYearlessDate(month, day, referenceMs);
  }

  if (dateStartMs === null) return null;
  return dateStartMs + (hours * 60 + minutes) * 60 * 1000;
}

/**
 * Parses NSE `updateTime` timestamps as IST, e.g.:
 * - "Updated as on 02-Dec-2026 10:20:11 hrs"
 * - "02-Dec-2026 10:20:11"
 * - "02 Dec 2026 10:20"
 * - "27-Nov-2026 17:55"
 */
export function parseNseUpdateTimeIstMs(
  raw: string | null | undefined,
  referenceMs: number = Date.now()
): number | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:updated\s+)?as\s+on\s+/i, "")
    .replace(/\s*(?:hrs\.?|hours?|ist)\s*$/i, "")
    .trim();
  if (!cleaned) return null;

  const m = cleaned.match(
    /^(\d{1,2})(st|nd|rd|th)?[\s\-\/]+([A-Za-z]{3,9})(?:[\s\-\/,]+(\d{2,4}))?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i
  );
  if (m) {
    const day = Number(m[1]);
    const ordinal = m[2]?.toLowerCase();
    const month = MONTH_MAP[m[3].toLowerCase()];
    const rawYear = m[4] ? Number(m[4]) : undefined;
    let hours = Number(m[5]);
    const minutes = Number(m[6]);
    const seconds = m[7] ? Number(m[7]) : 0;
    const ampm = m[8]?.toUpperCase();

    if (
      !month ||
      day < 1 ||
      day > 31 ||
      minutes < 0 ||
      minutes > 59 ||
      seconds < 0 ||
      seconds > 59
    ) {
      return null;
    }
    if (ordinal && expectedOrdinalSuffix(day) !== ordinal) return null;

    if (ampm) {
      if (hours < 1 || hours > 12) return null;
      if (ampm === "PM" && hours < 12) hours += 12;
      if (ampm === "AM" && hours === 12) hours = 0;
    } else if (hours < 0 || hours > 23) {
      return null;
    }

    let dateStartMs: number | null;
    if (rawYear !== undefined) {
      const year = rawYear < 100 ? 2000 + rawYear : rawYear;
      dateStartMs = istDateToUtcMs(year, month, day);
    } else {
      dateStartMs = resolveYearlessDate(month, day, referenceMs);
    }

    if (dateStartMs === null) return null;
    return dateStartMs + ((hours * 60 + minutes) * 60 + seconds) * 1000;
  }

  return parseOrdinalIstTimestampMs(cleaned, referenceMs);
}

/**
 * Splits a concatenated InvestorGain Total cell such as:
 * - "1.4927th Nov 17:55" -> { valueText: "1.49", timestampText: "27th Nov 17:55", subUpdatedAtMs }
 * - "0.827th Nov 17:55"  -> { valueText: "0.8",  timestampText: "27th Nov 17:55", subUpdatedAtMs }
 * - "12.31st Dec 14:20"  -> { valueText: "12.3", timestampText: "1st Dec 14:20",  subUpdatedAtMs }
 *
 * Evaluates candidate 2-digit and 1-digit day splits matching
 * `(\d{1,2}(st|nd|rd|th)\s+[A-Za-z]{3}\s+\d{1,2}:\d{2})` and chooses the valid split
 * whose day-of-month is within 4 days of today in IST.
 */
export function splitConcatenatedSubTotalAndTimestamp(
  raw: string,
  referenceMs: number = Date.now()
): { valueText: string; timestampText?: string; subUpdatedAtMs?: number } {
  const text = raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return { valueText: "" };

  // Locate the ordinal + month + HH:MM suffix
  const tailMatch = text.match(
    /(st|nd|rd|th)\s+([A-Za-z]{3,9})\s+(\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)$/i
  );
  if (!tailMatch || tailMatch.index === undefined) {
    return { valueText: text };
  }

  const tailIdx = tailMatch.index;
  const ordinal = tailMatch[1].toLowerCase();
  const monthText = tailMatch[2];
  const timeText = tailMatch[3];

  const todayStart = startOfIstDayMs(referenceMs);

  interface SplitCandidate {
    valueText: string;
    timestampText: string;
    subUpdatedAtMs: number;
    dayDiff: number;
    within4Days: boolean;
    decimalPlaces: number;
  }

  const candidates: SplitCandidate[] = [];

  for (const dayLen of [2, 1]) {
    const dayStart = tailIdx - dayLen;
    if (dayStart < 0) continue;

    const dayStr = text.slice(dayStart, tailIdx);
    if (!/^\d+$/.test(dayStr)) continue;
    // Disallow leading zero on 2-digit day like "07th" when splitting "1.07th" unless separated by space
    if (dayLen === 2 && dayStr.startsWith("0") && dayStart > 0 && !/\s/.test(text[dayStart - 1])) {
      continue;
    }

    const dayNum = Number(dayStr);
    if (dayNum < 1 || dayNum > 31) continue;
    if (expectedOrdinalSuffix(dayNum) !== ordinal) continue;

    const valuePart = text.slice(0, dayStart).trim();
    // Value prefix must be a valid complete number (not empty, not ending in ".")
    if (!valuePart || !/^[+-]?\d+(?:\.\d+)?x?$/i.test(valuePart)) continue;

    const timestampText = `${dayStr}${tailMatch[1]} ${monthText} ${timeText}`;
    const tsMs = parseOrdinalIstTimestampMs(timestampText, referenceMs);
    if (tsMs === null) continue;

    const dayDiff = Math.abs(Math.round((startOfIstDayMs(tsMs) - todayStart) / DAY_MS));
    const dotIdx = valuePart.indexOf(".");
    const cleanNumPart = valuePart.replace(/x$/i, "");
    const decimalPlaces = dotIdx === -1 ? 0 : cleanNumPart.length - dotIdx - 1;

    candidates.push({
      valueText: valuePart,
      timestampText,
      subUpdatedAtMs: tsMs,
      dayDiff,
      within4Days: dayDiff <= 4,
      decimalPlaces
    });
  }

  if (candidates.length === 0) {
    return { valueText: text };
  }

  candidates.sort((a, b) => {
    // 1. Prefer candidates within 4 days of today in IST
    if (a.within4Days !== b.within4Days) return a.within4Days ? -1 : 1;
    // 2. Prefer closest date in IST
    if (a.dayDiff !== b.dayDiff) return a.dayDiff - b.dayDiff;
    // 3. Tie-breaker: standard <= 2 decimal places (InvestorGain formats subscription to 2dp)
    const aStd = a.decimalPlaces <= 2 ? 0 : 1;
    const bStd = b.decimalPlaces <= 2 ? 0 : 1;
    if (aStd !== bStd) return aStd - bStd;
    return a.decimalPlaces - b.decimalPlaces;
  });

  const best = candidates[0];
  return {
    valueText: best.valueText,
    timestampText: best.timestampText,
    subUpdatedAtMs: best.subUpdatedAtMs
  };
}

function hasExplicitYear(raw: string): boolean {
  return (
    /\b20\d{2}\b/.test(raw) ||
    /^\d{1,2}[\s\-\/,.]+[A-Za-z]{3,9}[\s\-\/,.]+\d{2,4}\b/.test(raw) ||
    /^[A-Za-z]{3,9}[\s\-\/]+\d{1,2}[\s,]+\d{2,4}\b/.test(raw) ||
    /^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(raw)
  );
}

function extractExplicitYear(raw: string): number | null {
  const m4 = raw.match(/\b(20\d{2})\b/);
  if (m4) return Number(m4[1]);
  const dmy = raw.match(/^\d{1,2}[\s\-\/,.]+[A-Za-z]{3,9}[\s\-\/,.]+(\d{2})$/);
  if (dmy) return 2000 + Number(dmy[1]);
  const num = raw.match(/^\d{1,2}[\/\-]\d{1,2}[\/\-](\d{2})$/);
  if (num) return 2000 + Number(num[1]);
  return null;
}

function parseYearlessMonthDay(raw: string): { month: number; day: number } | null {
  const cleaned = cleanDateToken(raw);
  const dmText = cleaned.match(/^(\d{1,2})[\s\-]+([A-Za-z]{3,9})$/);
  if (dmText) {
    const day = Number(dmText[1]);
    const month = MONTH_MAP[dmText[2].toLowerCase()];
    if (month) return { month, day };
  }
  const mdText = cleaned.match(/^([A-Za-z]{3,9})[\s\-]+(\d{1,2})$/);
  if (mdText) {
    const month = MONTH_MAP[mdText[1].toLowerCase()];
    const day = Number(mdText[2]);
    if (month) return { month, day };
  }
  return null;
}

/**
 * Parses a date string, anchoring yearless dates (like "02-Jan") on or after an earlier
 * anchor date (like openDate "30 Dec 2026") so Dec -> Jan year rollover is resolved accurately.
 */
export function normalizeDateAfterAnchor(
  raw: string | null | undefined,
  anchorMs: number | null,
  referenceMs: number = Date.now()
): string | undefined {
  if (!raw) return undefined;
  const cleaned = cleanDateToken(raw);
  if (
    !cleaned ||
    /^(tba|na|n\/a|nil|none|[\-–—]+|upcoming|to be announced|expected|not announced)$/i.test(cleaned)
  ) {
    return undefined;
  }

  if (anchorMs !== null && !hasExplicitYear(cleaned)) {
    const md = parseYearlessMonthDay(cleaned);
    if (md) {
      const anchorYear = toIstParts(anchorMs).year;
      const sameYear = istDateToUtcMs(anchorYear, md.month, md.day);
      if (sameYear !== null && sameYear >= anchorMs) {
        return formatIstDate(sameYear);
      }
      const nextYear = istDateToUtcMs(anchorYear + 1, md.month, md.day);
      if (nextYear !== null && nextYear >= anchorMs && nextYear - anchorMs <= 90 * DAY_MS) {
        return formatIstDate(nextYear);
      }
      if (sameYear !== null) {
        return formatIstDate(sameYear);
      }
    }
  }

  return normalizeDateString(cleaned, anchorMs ?? referenceMs);
}

/**
 * Parses common Indian IPO date ranges such as:
 * - "1 Dec 2026 – 3 Dec 2026" (en dash U+2013)
 * - "25 Nov - 27 Nov" (yearless)
 * - "29 Dec – 2 Jan" (yearless Dec -> Jan rollover)
 * - "25-27 Nov 2026" / "25-27 Nov"
 * - "25 Nov to 27 Nov 2026"
 * - "Nov 25 - 27, 2026"
 * Always outputs IST "dd MMM yyyy" with closeDate >= openDate.
 */
export function parseDateRange(
  raw: string | null | undefined,
  referenceMs: number = Date.now()
): { openDate?: string; closeDate?: string } {
  if (!raw) return {};
  const cleaned = cleanDateToken(raw);
  if (
    !cleaned ||
    /^(tba|na|n\/a|nil|none|[\-–—]+|upcoming|to be announced|expected|not announced)$/i.test(cleaned)
  ) {
    return {};
  }

  // Compact same-month DMY range: "25-27 Nov 2026", "25 – 27 Nov", "25 to 27 Nov"
  const sameMonthDmy = cleaned.match(
    /^(\d{1,2})\s*(?:[\-–—]|to)\s*(\d{1,2})\s+([A-Za-z]{3,9})(?:\s*,?\s*(\d{2,4}))?$/i
  );
  if (sameMonthDmy) {
    const suffix = sameMonthDmy[4]
      ? `${sameMonthDmy[3]} ${sameMonthDmy[4]}`
      : sameMonthDmy[3];
    const openMs = parseFlexibleDateMs(`${sameMonthDmy[1]} ${suffix}`, referenceMs);
    const closeMs = parseFlexibleDateMs(`${sameMonthDmy[2]} ${suffix}`, openMs ?? referenceMs);
    return {
      openDate: openMs !== null ? formatIstDate(openMs) : undefined,
      closeDate: closeMs !== null ? formatIstDate(closeMs) : undefined
    };
  }

  // Compact same-month MDY range: "Nov 25-27, 2026" or "Nov 25 – 27"
  const sameMonthMdy = cleaned.match(
    /^([A-Za-z]{3,9})\s+(\d{1,2})\s*(?:[\-–—]|to)\s*(\d{1,2})(?:\s*,?\s*(\d{2,4}))?$/i
  );
  if (sameMonthMdy) {
    const yearPart = sameMonthMdy[4] ? `, ${sameMonthMdy[4]}` : "";
    const openMs = parseFlexibleDateMs(`${sameMonthMdy[1]} ${sameMonthMdy[2]}${yearPart}`, referenceMs);
    const closeMs = parseFlexibleDateMs(
      `${sameMonthMdy[1]} ${sameMonthMdy[3]}${yearPart}`,
      openMs ?? referenceMs
    );
    return {
      openDate: openMs !== null ? formatIstDate(openMs) : undefined,
      closeDate: closeMs !== null ? formatIstDate(closeMs) : undefined
    };
  }

  // Split two-part range:
  // 1) En-dash / em-dash (works with or without surrounding spaces, never splits "29-Nov")
  // 2) Spaced hyphen or "to" ("25 Nov - 27 Nov", "25 Nov to 27 Nov")
  let parts: string[] = [];
  if (/[–—]/.test(cleaned)) {
    parts = cleaned.split(/\s*[–—]\s*/);
  } else {
    parts = cleaned.split(/\s+(?:to|-)\s+/i);
  }

  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
    const leftRaw = parts[0].trim();
    const rightRaw = parts[1].trim();
    const leftYear = extractExplicitYear(leftRaw);
    const rightYear = extractExplicitYear(rightRaw);

    let openMs: number | null = null;
    let closeMs: number | null = null;

    if (leftYear !== null && rightYear !== null) {
      openMs = parseFlexibleDateMs(leftRaw, referenceMs);
      closeMs = parseFlexibleDateMs(rightRaw, referenceMs);
    } else if (rightYear !== null && leftYear === null) {
      closeMs = parseFlexibleDateMs(rightRaw, referenceMs);
      const md = parseYearlessMonthDay(leftRaw);
      if (md && closeMs !== null) {
        const sameYearOpen = istDateToUtcMs(rightYear, md.month, md.day);
        if (sameYearOpen !== null && sameYearOpen <= closeMs) {
          openMs = sameYearOpen;
        } else {
          // Handle Dec -> Jan rollover when only right side has year (e.g. "30 Dec – 2 Jan 2027")
          openMs = istDateToUtcMs(rightYear - 1, md.month, md.day);
        }
      } else {
        openMs = parseFlexibleDateMs(`${leftRaw} ${rightYear}`, closeMs ?? referenceMs);
      }
    } else if (leftYear !== null && rightYear === null) {
      openMs = parseFlexibleDateMs(leftRaw, referenceMs);
      const closeStr = normalizeDateAfterAnchor(rightRaw, openMs, referenceMs);
      closeMs = closeStr ? parseFlexibleDateMs(closeStr, referenceMs) : null;
    } else {
      // Neither side has a year: infer openDate from IST referenceMs, then anchor closeDate >= openDate
      openMs = parseFlexibleDateMs(leftRaw, referenceMs);
      if (openMs !== null) {
        const closeStr = normalizeDateAfterAnchor(rightRaw, openMs, referenceMs);
        closeMs = closeStr ? parseFlexibleDateMs(closeStr, referenceMs) : null;
      } else {
        closeMs = parseFlexibleDateMs(rightRaw, referenceMs);
      }
    }

    return {
      openDate: openMs !== null ? formatIstDate(openMs) : undefined,
      closeDate: closeMs !== null ? formatIstDate(closeMs) : undefined
    };
  }

  // Single date fallback
  const singleMs = parseFlexibleDateMs(cleaned, referenceMs);
  if (singleMs !== null) {
    return { openDate: formatIstDate(singleMs) };
  }
  return {};
}

/** Adds N working days (Mon–Fri) in IST to an IST start-of-day UTC ms timestamp. */
export function addWorkingDaysIst(istStartMs: number, workingDays: number): number {
  let current = startOfIstDayMs(istStartMs);
  let remaining = workingDays;
  while (remaining > 0) {
    current += DAY_MS;
    const dow = toIstParts(current).dayOfWeek;
    if (dow !== 0 && dow !== 6) {
      remaining -= 1;
    }
  }
  return current;
}

export const LISTING_PRICE_REFRESH_DAYS = 3;

/**
 * Returns true when an IPO's listingDate has arrived in IST:
 * listingDate strictly before today (IST), OR listingDate is today (IST) at or after 10:00 IST.
 */
export function isListingDateArrived(
  item: Pick<IpoBundleItem, "listingDate"> | string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  const rawDate = typeof item === "string" ? item : item?.listingDate;
  const listingMs = parseFlexibleDateMs(rawDate, nowMs);
  if (listingMs === null) return false;
  const today = startOfIstDayMs(nowMs);
  if (listingMs < today) return true;
  if (listingMs === today) {
    const parts = toIstParts(nowMs);
    return parts.hour >= 10;
  }
  return false;
}

/**
 * Determines whether an IPO is already listed by its listingDate (IST), not by status string.
 * - If listingDate is present: listed when isListingDateArrived(item, nowMs) is true
 *   (listingDate before today IST, or today at/after 10:00 IST).
 * - If listingDate is missing: uses closeDate + 3 working days (IST) and requires today > expectedListing.
 */
export function isIpoListed(
  item: { listingDate?: string; closeDate?: string },
  nowMs: number = Date.now()
): boolean {
  const listingMs = parseFlexibleDateMs(item.listingDate, nowMs);
  if (listingMs !== null) {
    return isListingDateArrived(item.listingDate, nowMs);
  }
  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
  if (closeMs !== null) {
    const today = startOfIstDayMs(nowMs);
    const expectedListing = addWorkingDaysIst(closeMs, 3);
    return today > expectedListing;
  }
  return false;
}

/**
 * Returns the number of calendar days (IST) elapsed since the IPO's listing date
 * (or closeDate + 3 working days fallback), or null if neither date is available.
 */
export function getDaysSinceListingIst(
  item: { listingDate?: string; closeDate?: string },
  nowMs: number = Date.now()
): number | null {
  const today = startOfIstDayMs(nowMs);
  const listingMs = parseFlexibleDateMs(item.listingDate, nowMs);
  if (listingMs !== null) {
    return Math.round((today - listingMs) / DAY_MS);
  }
  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
  if (closeMs !== null) {
    const expectedListing = addWorkingDaysIst(closeMs, 3);
    return Math.round((today - expectedListing) / DAY_MS);
  }
  return null;
}

/**
 * True when an IPO is already listed and within its first `refreshDays` (default 3) days
 * after listing in IST, so `listingPrice` keeps refreshing.
 */
export function isWithinListingPriceRefreshWindow(
  item: { listingDate?: string; closeDate?: string },
  nowMs: number = Date.now(),
  refreshDays: number = LISTING_PRICE_REFRESH_DAYS
): boolean {
  if (!isIpoListed(item, nowMs)) return false;
  const days = getDaysSinceListingIst(item, nowMs);
  return days !== null && days >= 0 && days <= refreshDays;
}

/**
 * Computes canonical status from IST dates:
 * - LIVE if open <= today <= close
 * - LISTED if listingDate has arrived (IST) (and not an inconsistent earlier listing on LIVE)
 * - UPCOMING if today < open
 * - CLOSED if today > close and listingDate has not arrived yet
 */
export function computeIpoStatus(
  item: { openDate?: string; closeDate?: string; listingDate?: string },
  nowMs: number = Date.now(),
  statusHint?: IpoStatus
): IpoStatus {
  const today = startOfIstDayMs(nowMs);
  const openMs = parseFlexibleDateMs(item.openDate, nowMs);
  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);

  if (openMs !== null && closeMs !== null) {
    if (today >= openMs && today <= closeMs) return "LIVE";
    if (isIpoListed(item, nowMs)) return "LISTED";
    if (today > closeMs) return "CLOSED";
    return "UPCOMING";
  }

  if (openMs !== null) {
    if (today === openMs) return "LIVE";
    if (isIpoListed(item, nowMs)) return "LISTED";
    if (today < openMs) return "UPCOMING";
    return "CLOSED";
  }

  if (closeMs !== null) {
    if (today <= closeMs) return "LIVE";
    if (isIpoListed(item, nowMs)) return "LISTED";
    return "CLOSED";
  }

  if (isIpoListed(item, nowMs)) return "LISTED";
  return statusHint ?? "UPCOMING";
}

/**
 * Canonical listed check matching the lite-record rule:
 * true when status === "LISTED" or when listingDate has arrived in IST
 * (without an inconsistent earlier-listing LIVE conflict).
 */
export function isListed(
  item: {
    status?: IpoStatus;
    openDate?: string;
    closeDate?: string;
    listingDate?: string;
  },
  nowMs: number = Date.now()
): boolean {
  if (item.status === "LISTED") return true;
  if (!isIpoListed(item, nowMs)) return false;
  const computedStatus = computeIpoStatus(item, nowMs, item.status);
  if (computedStatus === "LIVE") {
    const listingMs = parseFlexibleDateMs(item.listingDate, nowMs);
    const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
    if (listingMs !== null && closeMs !== null && listingMs < closeMs) {
      return false;
    }
  }
  return true;
}

/**
 * Returns true if subscription data should be fetched/applied for this IPO:
 * ONLY non-listed IPOs that are LIVE or closed within the last 2 days (IST).
 */
export function isEligibleForSubscription(
  item: { status?: IpoStatus; openDate?: string; closeDate?: string; listingDate?: string },
  nowMs: number = Date.now()
): boolean {
  if (item.status === "LISTED") return false;
  const status = computeIpoStatus(item, nowMs, item.status);
  if (status === "LISTED") return false;
  if (status === "LIVE") return true;
  if (status !== "CLOSED") return false;

  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
  if (closeMs === null) return false;
  const today = startOfIstDayMs(nowMs);
  const daysSinceClose = Math.round((today - closeMs) / DAY_MS);
  return daysSinceClose >= 0 && daysSinceClose <= 2;
}

export type SubscriptionRefreshPhase =
  | "live"
  | "post_close_evening"
  | "post_close_next_morning"
  | "frozen"
  | "ineligible";

export const SUBSCRIPTION_FREEZE_CUTOFF_MINUTES_IST = 17 * 60 + 30; // 17:30 IST

/**
 * Classifies an IPO's subscription refresh lifecycle in IST:
 * - A stored `subFrozen` or `subNextMorningRefreshed` freeze is honored ONLY when closeDate is
 *   strictly before today (IST) and `subUpdatedAtMs` is on or after 17:30 IST of closeDate
 *   (or fetched on/after the day after closeDate).
 * - On closing day at/after 17:30 IST: allows ONE evening refresh (`post_close_evening`)
 *   if `subPostCloseEveningRefreshed` is not yet true, otherwise holds (`frozen` for the rest
 *   of closing day without freezing the stored subscription).
 * - On the day(s) after closeDate (1..2 days): allows next-morning refresh
 *   (`post_close_next_morning`) until a post-17:30 IST / next-day snapshot is captured, then freezes.
 * - During live bidding (open <= today < close, or closing day before 17:30 IST): `live`.
 */
export function getSubscriptionRefreshPhase(
  item: {
    status?: IpoStatus;
    openDate?: string;
    closeDate?: string;
    listingDate?: string;
    subPostCloseEveningRefreshed?: boolean;
    subNextMorningRefreshed?: boolean;
    subFrozen?: boolean;
    subUpdatedAtMs?: number | null;
  },
  nowMs: number = Date.now()
): SubscriptionRefreshPhase {
  if (item.status === "LISTED") return "ineligible";
  const status = computeIpoStatus(item, nowMs, item.status);
  if (status === "LISTED") return "ineligible";
  const closeMs = parseFlexibleDateMs(item.closeDate, nowMs);
  const today = startOfIstDayMs(nowMs);
  const parts = toIstParts(nowMs);
  const minutesOfDay = parts.hour * 60 + parts.minute;
  const closeCutoffMs =
    closeMs !== null ? closeMs + SUBSCRIPTION_FREEZE_CUTOFF_MINUTES_IST * 60 * 1000 : null;
  const hasEligibleFreezeSnapshot =
    closeMs !== null &&
    closeMs < today &&
    (item.subUpdatedAtMs === undefined ||
      (item.subUpdatedAtMs !== null &&
        Number.isFinite(item.subUpdatedAtMs) &&
        closeCutoffMs !== null &&
        item.subUpdatedAtMs >= closeCutoffMs));

  if (item.subFrozen && hasEligibleFreezeSnapshot) return "frozen";

  if (closeMs !== null) {
    const daysSinceClose = Math.round((today - closeMs) / DAY_MS);
    if (daysSinceClose === 0 && minutesOfDay >= SUBSCRIPTION_FREEZE_CUTOFF_MINUTES_IST) {
      return item.subPostCloseEveningRefreshed ? "frozen" : "post_close_evening";
    }
    if (daysSinceClose >= 1 && daysSinceClose <= 2) {
      return item.subNextMorningRefreshed && hasEligibleFreezeSnapshot
        ? "frozen"
        : "post_close_next_morning";
    }
    if (daysSinceClose > 2) {
      return "frozen";
    }
  }

  if (status === "LIVE") return "live";
  return "ineligible";
}

/**
 * In "all" mode, subscription scraping runs only between 10:00 and 18:00 IST on weekdays (Mon-Fri).
 */
export function isSubscriptionWindowIst(nowMs: number = Date.now()): boolean {
  const p = toIstParts(nowMs);
  const isWeekday = p.dayOfWeek >= 1 && p.dayOfWeek <= 5;
  if (!isWeekday) return false;
  const minutesOfDay = p.hour * 60 + p.minute;
  return minutesOfDay >= 10 * 60 && minutesOfDay <= 18 * 60;
}

/**
 * In "all" mode, catalog scraping runs at most once per hour.
 */
export function shouldRunCatalogInAllMode(
  lastCatalogSyncAtMs: number | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!lastCatalogSyncAtMs || lastCatalogSyncAtMs <= 0) return true;
  return nowMs - lastCatalogSyncAtMs >= 60 * 60 * 1000;
}

export interface InvestorGainDateParams {
  mm: string;
  yyyy: string;
  fy: string;
  prevMm: string;
  prevYyyy: string;
  prevFy: string;
}

function toIndianFinancialYear(year: number, month: number): string {
  const startYear = month >= 4 ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, "0");
  return `${startYear}-${endShort}`;
}

export function getInvestorGainDateParams(nowMs: number = Date.now()): InvestorGainDateParams {
  const p = toIstParts(nowMs);
  const prevMonth = p.month === 1 ? 12 : p.month - 1;
  const prevYear = p.month === 1 ? p.year - 1 : p.year;

  return {
    mm: String(p.month).padStart(2, "0"),
    yyyy: String(p.year),
    fy: toIndianFinancialYear(p.year, p.month),
    prevMm: String(prevMonth).padStart(2, "0"),
    prevYyyy: String(prevYear),
    prevFy: toIndianFinancialYear(prevYear, prevMonth)
  };
}

/** Formats UTC epoch ms into IST "DD-MM-YY" (e.g., "01-12-26"). */
export function formatIstShortDate(utcMs: number): string {
  const p = toIstParts(utcMs);
  const dd = String(p.day).padStart(2, "0");
  const mm = String(p.month).padStart(2, "0");
  const yy = String(p.year % 100).padStart(2, "0");
  return `${dd}-${mm}-${yy}`;
}

/** Formats UTC epoch ms into IST 12-hour clock "hh:mm AM/PM" (e.g., "05:00 PM"). */
export function formatIstTime12h(utcMs: number): string {
  const p = toIstParts(utcMs);
  const suffix = p.hour >= 12 ? "PM" : "AM";
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${String(hour12).padStart(2, "0")}:${String(p.minute).padStart(2, "0")} ${suffix}`;
}

/**
 * Counts Mon–Fri trading days inclusively between two IST start-of-day timestamps (clamped 1..5).
 */
export function countTradingDaysInclusiveIst(startDayMs: number, endDayMs: number): number {
  const start = startOfIstDayMs(startDayMs);
  const end = startOfIstDayMs(endDayMs);
  if (end <= start) return 1;
  let count = 0;
  let cursor = start;
  while (cursor <= end && count < 10) {
    const dow = toIstParts(cursor).dayOfWeek;
    if (dow !== 0 && dow !== 6) {
      count += 1;
    }
    cursor += DAY_MS;
  }
  return Math.max(1, Math.min(5, count || 1));
}

