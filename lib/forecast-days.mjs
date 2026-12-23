// @ts-check
// Which AEST days the forecast scripts work on, and which IFS cycle, steps and parameters cover each day.
// Pure functions, shared by forecast/01.download.mjs and forecast/02.process.mjs so both see the same days.
//
// Notes:
//   - "AEST" is a fixed UTC+10. It ignores daylight saving, so in Sydney/Melbourne between October
//     and April the real local day is UTC+11.
//   - A day runs from 04:00 AEST to 04:00 the next day. Each step is the max over the period ending at
//     it, so a day's steps end at 07:00, 10:00 ... 01:00, 04:00 AEST.
//   - Why 04:00: it's near the coolest part of the night, so the previous evening's heat stays out of
//     the day's max. A 22:00 start let the evening before a cool change set the next day's max, up to
//     14 degC too hot.
//   - Up to step 144 h the output is 3-hourly (mx2t3). Beyond it is 6-hourly (mx2t6), and only the
//     00Z/12Z cycles run that far. Those periods end at 04:00, 10:00, 16:00 and 22:00 AEST, so a day
//     starting at 04:00 covers the same 24 hours either way.

// ---- Settings ----

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

const TZ_OFFSET_HOURS = 10; // AEST
const DAY_START_HOUR = 4; // AEST hour a day starts at. Must be 4, 10, 16 or 22, to line up with the 6-hourly steps
const PAST_DAYS = 1; // AEST days before today in the daily run
const FUTURE_DAYS = 6; // AEST days after today in the daily run
const MODEL_STEP = 3 * HOUR; // IFS open data is 3-hourly
const CYCLE_LENGTH = 6 * HOUR; // IFS runs at 00/06/12/18Z
const MAX_CYCLES_BACK = 4; // how many 6-hourly cycles to try before giving up
const THREE_HOURLY_UNTIL = 144; // IFS output is 3-hourly up to this step (h), 6-hourly after

/**
 * First day of the backfill. mx2t3 was only added to IFS open data on 2024-11-12
 * (IFS cycle 49r1), so the backfill can't start much earlier than this.
 */
export const BACKFILL_FROM = "2024-12-01";

/**
 * @typedef {object} DayWindow
 * @property {string} label local date, YYYY-MM-DD
 * @property {number[]} validTimes UTC end times (ms) of the 3 h periods that make up the day, 04:00 to 04:00 AEST
 */

// ---- Days ----

/**
 * The local (fixed-offset) date and the UTC end times of the 3 h periods it covers.
 * dayOffset 0 is today, 1 tomorrow, -1 yesterday, ... "Today" is the calendar date, so it changes at
 * midnight although the day's temperatures start at DAY_START_HOUR.
 * @param {number} nowMs
 * @param {number} dayOffset
 * @returns {DayWindow}
 */
export function dayWindow(nowMs, dayOffset) {
  const offset = TZ_OFFSET_HOURS * HOUR;
  // Local midnight today, as a UTC timestamp, shifted by dayOffset days.
  const midnight = Math.floor((nowMs + offset) / DAY) * DAY - offset + dayOffset * DAY;

  // A step covers the period before it, so the first one ends MODEL_STEP after the day starts.
  const dayStart = midnight + DAY_START_HOUR * HOUR;
  const validTimes = Array.from({ length: DAY / MODEL_STEP }, (_, i) => dayStart + (i + 1) * MODEL_STEP);

  const label = new Date(midnight + offset).toISOString().slice(0, 10);
  return { label, validTimes };
}

/**
 * The days to work on.
 * - Daily run: PAST_DAYS before today to FUTURE_DAYS after.
 * - Backfill: `from` (default BACKFILL_FROM) to `to` (default the day before the daily run's window,
 *   so the two never overlap).
 * @param {{ nowMs: number, backfill?: boolean, from?: string, to?: string }} options
 * @returns {DayWindow[]}
 */
export function forecastDays({ nowMs, backfill = false, from, to }) {
  const offsetOf = (/** @type {string} */ date) => {
    const offset = Math.round((Date.parse(date) - Date.parse(dayWindow(nowMs, 0).label)) / DAY);
    if (Number.isNaN(offset)) throw new Error(`Invalid date "${date}", expected YYYY-MM-DD`);
    return offset;
  };

  const [fromOffset, toOffset] = backfill
    ? [offsetOf(from ?? BACKFILL_FROM), to ? offsetOf(to) : -PAST_DAYS - 1]
    : [-PAST_DAYS, FUTURE_DAYS];

  return Array.from({ length: Math.max(0, toOffset - fromOffset + 1) }, (_, i) =>
    dayWindow(nowMs, fromOffset + i),
  );
}

// ---- Cycles ----

/**
 * e.g. { ymd: "20261012", cc: "06" }
 * @param {number} ms
 */
export function cycleParts(ms) {
  const iso = new Date(ms).toISOString();
  return { ymd: iso.slice(0, 10).replaceAll("-", ""), cc: iso.slice(11, 13) };
}

/**
 * Forecast lead time (hours) of a valid time relative to a cycle.
 * @param {number} cycleMs
 * @param {number} validMs
 */
export const stepHours = (cycleMs, validMs) => (validMs - cycleMs) / HOUR;

/**
 * Cycles to try for a day, newest first. Starts at the latest 6-hourly cycle at or before the earlier
 * of "now" and the day's first valid time, so future days start from the latest published cycle and
 * past days from the cycle at/just before the day began (a cycle can't forecast backwards).
 * @param {number} nowMs
 * @param {number[]} validTimes
 * @returns {number[]}
 */
export function candidateCycles(nowMs, validTimes) {
  const anchor = Math.min(nowMs, validTimes[0]);
  const newest = Math.floor(anchor / CYCLE_LENGTH) * CYCLE_LENGTH;
  return Array.from({ length: MAX_CYCLES_BACK + 1 }, (_, i) => newest - i * CYCLE_LENGTH);
}

/**
 * The cycle's steps that fall on the day's valid times and exist in the model output, grouped by
 * the parameter that covers them: mx2t3 (3 h max) up to step 144, mx2t6 (6 h max) in the 6-hourly
 * range beyond. These cover the whole day, unlike 2t snapshots, which miss peaks between steps.
 * Only groups with steps are returned.
 * @param {number} cycleMs
 * @param {number[]} validTimes
 * @returns {{ param: "mx2t3" | "mx2t6", steps: number[] }[]}
 */
export function stepsByParam(cycleMs, validTimes) {
  const steps = validTimes.map((t) => stepHours(cycleMs, t));
  const groups = [
    { param: /** @type {const} */ ("mx2t3"), steps: steps.filter((s) => s <= THREE_HOURLY_UNTIL) },
    {
      param: /** @type {const} */ ("mx2t6"),
      steps: steps.filter((s) => s > THREE_HOURLY_UNTIL && s % 6 === 0),
    },
  ];
  return groups.filter((group) => group.steps.length > 0);
}
