// @ts-check
// forecast/01.download.mjs
//
// Downloads the ECMWF IFS open-data max 2 m temperature GRIBs for each AEST (UTC+10) day (04:00 to 04:00), for
// forecast/02.process.mjs: <GRIB_DIR>/<YYYY-MM-DD>/mx2t3.grib2 (and mx2t6.grib2 beyond step 144).
//
// Daily run (yesterday to 6 days ahead):  ./docker-run.sh forecast 01.download
// Backfill (2024-12-01 to the day before the daily run, skipping days that already have global.tiff):
//                                          ./docker-run.sh forecast 01.download --backfill
// Backfill a range:                        ./docker-run.sh forecast 01.download --backfill --from=2025-01-01 --to=2025-01-31
//
// For each day:
//   1. Try cycles newest first (see candidateCycles): future days use the latest published cycle,
//      past days the cycle at/just before the day began (shortest lead time).
//   2. Download just the day's mx2t3/mx2t6 messages from that cycle with ecmwf-opendata. If any is
//      missing (cycle not published yet, or not run that far), try the previous cycle.
// Data comes from the Google Cloud copy, which also keeps past forecasts. The AWS copy throttles
// parallel requests (503 SlowDown). Past days only work while the bucket still holds those cycles.
// A day that can't be fetched is reported and skipped; the rest still run.

import { argv, fs } from "zx";
import { candidateCycles, cycleParts, forecastDays, stepsByParam } from "../lib/forecast-days.mjs";
import { runPython } from "../lib/python.mjs";

// ---- Settings ----

/** Downloaded GRIBs, one folder per AEST day (env GRIB_DIR). 04.cleanup.mjs deletes them. */
const GRIB_DIR = process.env.GRIB_DIR ?? "/data/forecast/grib";

/** Final GeoTIFFs, written by 02.process.mjs (env FORECAST_DIR). Backfill skips days that already have global.tiff. */
const FORECAST_DIR = process.env.FORECAST_DIR ?? "/data/forecast/ifs-mx2t-4am";

/** ecmwf-opendata source: ECMWF open data on Google Cloud. */
const SOURCE = "google";

const log = (/** @type {unknown[]} */ ...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

// ---- Download one day ----

/**
 * Downloads each parameter's messages for the day from one cycle, into <dayDir>/<param>.grib2.
 * Throws if any is missing. Each file holds one message per step, so every request is a single
 * byte range (the Google copy rejects multi-range requests).
 * @param {{ ymd: string, cc: string, groups: ReturnType<typeof stepsByParam>, dayDir: string }} cycle
 */
async function downloadCycle({ ymd, cc, groups, dayDir }) {
  // Start empty, so a day's folder only ever holds one cycle's messages.
  await fs.emptyDir(dayDir);

  // In series: at most two parameters, and ECMWF asks for few parallel requests.
  for (const { param, steps } of groups) {
    const target = `${dayDir}/${param}.grib2`;
    await runPython(
      `
        from ecmwf.opendata import Client
        source = options.pop("source")
        Client(source=source).retrieve(**options)
      `,
      { source: SOURCE, date: ymd, time: Number(cc), type: "fc", stream: "oper", step: steps, param, target: `${target}.part` },
    );
    // Only a finished download gets the real name
    await fs.move(`${target}.part`, target);
  }
}

/**
 * Downloads every message for one day from the newest cycle that has them all, into <GRIB_DIR>/<label>/.
 * Throws if no candidate cycle has them.
 * @param {import("../lib/forecast-days.mjs").DayWindow} day
 * @param {number} nowMs
 */
async function downloadDay({ label, validTimes }, nowMs) {
  const tag = `[${label}]`;
  const dayDir = `${GRIB_DIR}/${label}`;

  // Newest first, stopping at the first cycle that has everything.
  for (const cycleMs of candidateCycles(nowMs, validTimes)) {
    const { ymd, cc } = cycleParts(cycleMs);
    const groups = stepsByParam(cycleMs, validTimes);
    const allSteps = groups.flatMap((group) => group.steps);

    // The reason for a failure is the last line of Python's error (e.g. the HTTP 404 for a missing file).
    const failure = await downloadCycle({ ymd, cc, groups, dayDir }).then(
      () => null,
      (/** @type {any} */ error) => String(error.stderr || error.message).trim().split("\n").at(-1),
    );

    if (!failure) {
      log(tag, `Using IFS ${ymd} ${cc}Z, ${allSteps.length} steps (f${allSteps[0]}..f${allSteps.at(-1)})`);
      return;
    }
    log(tag, `Cycle ${ymd} ${cc}Z not ready (f${allSteps.at(-1)}) - skipped: ${failure}`);
  }

  await fs.remove(dayDir);
  throw new Error("No suitable IFS cycle found.");
}

// ---- Main ----

const nowMs = Date.now();
const backfill = Boolean(argv.backfill);
const allDays = forecastDays({ nowMs, backfill, from: argv.from, to: argv.to });

// Backfill skips days that already have their world grid, so a stopped backfill can be resumed.
const isDone = await Promise.all(
  allDays.map((day) => (backfill ? fs.pathExists(`${FORECAST_DIR}/${day.label}/global.tiff`) : false)),
);
const days = allDays.filter((_, i) => !isDone[i]);
if (!days.length) {
  log("Nothing to fetch, every day is already written");
  process.exit(0);
}

log(`Fetching ${days.length} AEST days (UTC+10): ${days[0].label} to ${days.at(-1)?.label}`);
log("Python tracebacks with 404 errors are expected: a cycle that isn't published yet is skipped for an older one");

// One day at a time. A failed day is recorded rather than thrown, so it can't stop the others.
/** @type {{ label: string, message: string }[]} */
const failures = [];
for (const day of days) {
  await downloadDay(day, nowMs).catch((/** @type {Error} */ error) => {
    failures.push({ label: day.label, message: error.message });
    console.error(`[${day.label}] FAILED: ${error.message}`);
  });
}

// Cumulative summary
log(`${days.length - failures.length}/${days.length} days downloaded`);
if (failures.length) {
  console.error(`${failures.length} error(s):`);
  failures.forEach(({ label, message }) => console.error(`  [${label}] ${message}`));
  process.exitCode = 1;
}
