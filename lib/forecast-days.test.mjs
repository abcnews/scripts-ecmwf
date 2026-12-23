import assert from "node:assert/strict";
import { test } from "node:test";
import { candidateCycles, cycleParts, dayWindow, forecastDays, HOUR, stepsByParam } from "./forecast-days.mjs";

// 15:00 AEST on 2026-12-16
const NOW = Date.parse("2026-12-16T05:00:00Z");
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString().slice(0, 16);

test("dayWindow: today is 8 periods, ending 07:00 AEST to 04:00 the next day", () => {
  const { label, validTimes } = dayWindow(NOW, 0);
  assert.equal(label, "2026-12-16");
  assert.deepEqual(validTimes.map(iso), [
    "2026-12-15T21:00",
    "2026-12-16T00:00",
    "2026-12-16T03:00",
    "2026-12-16T06:00",
    "2026-12-16T09:00",
    "2026-12-16T12:00",
    "2026-12-16T15:00",
    "2026-12-16T18:00",
  ]);
});

test("dayWindow: the daily run just before 04:00 AEST is already on the new date", () => {
  assert.equal(dayWindow(Date.parse("2026-12-15T17:54:00Z"), 0).label, "2026-12-16");
});

test("dayWindow: just after AEST midnight is already the next day", () => {
  assert.equal(dayWindow(Date.parse("2026-12-16T14:30:00Z"), 0).label, "2026-12-17");
});

test("forecastDays: daily run is yesterday to 6 days ahead", () => {
  const labels = forecastDays({ nowMs: NOW }).map((day) => day.label);
  assert.equal(labels.length, 8);
  assert.equal(labels[0], "2026-12-15");
  assert.equal(labels.at(-1), "2026-12-22");
});

test("forecastDays: backfill runs from BACKFILL_FROM to the day before the daily window", () => {
  const labels = forecastDays({ nowMs: NOW, backfill: true }).map((day) => day.label);
  assert.equal(labels[0], "2024-12-01");
  assert.equal(labels.at(-1), "2026-12-14");
});

test("forecastDays: backfill with from and to", () => {
  const labels = forecastDays({ nowMs: NOW, backfill: true, from: "2025-01-30", to: "2025-02-02" }).map(
    (day) => day.label,
  );
  assert.deepEqual(labels, ["2025-01-30", "2025-01-31", "2025-02-01", "2025-02-02"]);
});

test("forecastDays: invalid date throws", () => {
  assert.throws(() => forecastDays({ nowMs: NOW, backfill: true, from: "nope" }), /Invalid date/);
});

test("candidateCycles: future day starts from the latest cycle before now", () => {
  const cycles = candidateCycles(NOW, dayWindow(NOW, 3).validTimes).map(iso);
  assert.deepEqual(cycles, [
    "2026-12-16T00:00",
    "2026-12-15T18:00",
    "2026-12-15T12:00",
    "2026-12-15T06:00",
    "2026-12-15T00:00",
  ]);
});

test("candidateCycles: past day starts from the cycle at or before the day began", () => {
  const cycles = candidateCycles(NOW, dayWindow(NOW, -1).validTimes).map(iso);
  // Yesterday starts at 2026-12-14T18:00Z (04:00 AEST), exactly when a cycle does
  assert.equal(cycles[0], "2026-12-14T18:00");
});

test("cycleParts", () => {
  assert.deepEqual(cycleParts(Date.parse("2026-10-12T06:00:00Z")), { ymd: "20261012", cc: "06" });
});

test("stepsByParam: near day is all mx2t3", () => {
  const cycle = Date.parse("2026-12-15T18:00:00Z");
  assert.deepEqual(stepsByParam(cycle, dayWindow(NOW, 0).validTimes), [
    { param: "mx2t3", steps: [3, 6, 9, 12, 15, 18, 21, 24] },
  ]);
});

test("stepsByParam: day crossing step 144 uses mx2t3 then 6-hourly mx2t6", () => {
  const cycle = Date.parse("2026-12-16T00:00:00Z");
  // Day 6 (2026-12-22 AEST) starts at 2026-12-21T18:00Z, step 138 of the 00Z cycle
  assert.deepEqual(stepsByParam(cycle, dayWindow(NOW, 6).validTimes), [
    { param: "mx2t3", steps: [141, 144] },
    { param: "mx2t6", steps: [150, 156, 162] },
  ]);
});

test("stepsByParam: day beyond step 144 is all mx2t6", () => {
  const cycle = Date.parse("2026-12-15T12:00:00Z");
  assert.deepEqual(stepsByParam(cycle, dayWindow(NOW, 6).validTimes), [
    { param: "mx2t6", steps: [156, 162, 168, 174] },
  ]);
});

test("stepsByParam: every day's steps cover exactly 04:00 to 04:00 AEST, from any cycle", () => {
  for (const day of forecastDays({ nowMs: NOW })) {
    for (const cycle of candidateCycles(NOW, day.validTimes)) {
      const periods = stepsByParam(cycle, day.validTimes)
        .flatMap(({ param, steps }) => steps.map((step) => ({ end: step, start: step - (param === "mx2t3" ? 3 : 6) })))
        .toSorted((a, b) => a.end - b.end);
      const dayStart = (Date.parse(`${day.label}T04:00:00+10:00`) - cycle) / HOUR;

      assert.ok(periods[0].start >= 0, "can't start before the cycle does");
      assert.equal(periods[0].start, dayStart);
      assert.equal(periods.at(-1)?.end, dayStart + 24);
      periods.slice(1).forEach(({ start }, i) => assert.equal(start, periods[i].end, "no gaps or overlaps"));
    }
  }
});
