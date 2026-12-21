// historical/03.baseline.mjs
//
// For each month/day, averages the daily files for 1961-1990, +/- 15 days around that day
// (30 years x 31 days = 930 files), into one raster: <BASELINES_DIR>/baseline-MM-DD.tif
//
// Every day of the year (365), then Feb 29 as the mean of the Feb 28 and Mar 1 baselines:  ./docker-run.sh historical 03.baseline
// One day:                                 ./docker-run.sh historical 03.baseline 07-01
// Run historical/02.split.mjs first. Requires GDAL >= 3.12. Days that already have an output are skipped, so an interrupted run can be restarted.

import { $ } from "zx";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Folder containing <year>/<YYYY-MM-DD>.tif, as written by historical/02.split.mjs (env DAILY_DIR). */
const DAILY_DIR = process.env.DAILY_DIR ?? "/data/daily";

/** Folder the baselines are written to (env BASELINES_DIR). */
const OUT_DIR = process.env.BASELINES_DIR ?? "/data/baselines";

/** First year of the baseline period. */
const FIRST_YEAR = 1961;

/** Last year of the baseline period. */
const LAST_YEAR = 1990;

/** Days either side of the centre day. */
const HALF_WINDOW = 15;

/** Builds baseline-MM-DD.tif for one month (1-12) and day, unless it already exists. */
async function buildBaseline(month, day) {
  const name = `baseline-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const outFile = path.resolve(OUT_DIR, `${name}.tif`);
  if (fs.existsSync(outFile))
    return console.log(`${name}: already exists, skipping`);

  // 1. Check the date exists in a non-leap year (2001), which rejects Feb 29, Feb 30, month 13 and so on.
  const reference = new Date(Date.UTC(2001, month - 1, day));
  if (reference.getUTCMonth() !== month - 1 || reference.getUTCDate() !== day) {
    throw new Error(
      `month=${month} day=${day} is not a valid date (Feb 29 is not allowed)`,
    );
  }

  // 2. Work out every date to average: for each year, the same month/day +/- HALF_WINDOW real calendar days.
  //    Date.UTC rolls over month and year ends, so Jan 1 reaches back into December of the previous year.
  const years = Array.from(
    { length: LAST_YEAR - FIRST_YEAR + 1 },
    (_, i) => FIRST_YEAR + i,
  );
  const offsets = Array.from(
    { length: 2 * HALF_WINDOW + 1 },
    (_, i) => i - HALF_WINDOW,
  );
  const dates = years.flatMap((year) =>
    offsets.map((offset) =>
      new Date(Date.UTC(year, month - 1, day + offset))
        .toISOString()
        .slice(0, 10),
    ),
  );

  // 3. Turn each date into its filename (the folder is the year of the date itself).
  const files = dates.map((date) =>
    path.resolve(DAILY_DIR, date.slice(0, 4), `${date}.tif`),
  );

  // Stop early, listing the problem, if any file hasn't been downloaded.
  const missing = files.filter((file) => !fs.existsSync(file));
  if (missing.length > 0) {
    throw new Error(
      `${name}: ${missing.length} of ${files.length} files are missing, e.g.\n  ${missing.slice(0, 10).join("\n  ")}`,
    );
  }

  // 4. Run GDAL.
  const listFile = path.resolve(OUT_DIR, `${name}.inputs.txt`); // the exact files used, kept as a record
  const stackFile = path.join(os.tmpdir(), "stack.vrt"); // scratch, overwritten for each day
  const partialFile = path.resolve(OUT_DIR, `${name}.partial.tif`); // so an interrupted run never leaves a half-written output

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(listFile, files.join("\n") + "\n");

  // Present the files as one virtual raster with a band per file, then take the mean across all bands (NaN ignored).
  const gdalCalculation = "mean";
  await $`gdal raster stack --input ${"@" + listFile} --output ${stackFile} --overwrite`;
  await $`gdal raster calc --input ${stackFile} --output ${partialFile} --overwrite --flatten --dialect builtin --calc ${gdalCalculation} --nodata nan --ot Float32 --co COMPRESS=DEFLATE --co PREDICTOR=3`;
  fs.renameSync(partialFile, outFile);

  // 5. Done.
  console.log(`${name}: wrote ${outFile}`);
}

// ---------------------------------------------------------------------------
// RUN

$.verbose = true; // echo every GDAL command

// Check the daily files exist before starting. The ±15-day window reaches into Dec 1960 and Jan 1991.
const missingYears = Array.from({ length: LAST_YEAR - FIRST_YEAR + 3 }, (_, i) => FIRST_YEAR - 1 + i)
  .filter((year) => !fs.existsSync(path.resolve(DAILY_DIR, String(year))));
if (missingYears.length > 0)
  throw new Error(`No daily files in ${DAILY_DIR} for ${missingYears.join(", ")}. Run historical 01.fetch then historical 02.split first`);

/** Optional MM-DD argument, e.g. "07-01". */
const [monthDayArg] = process.argv.slice(2);
const [month, day] = (monthDayArg ?? "").split("-").map(Number);

/** Every day of a non-leap year as { month, day }, or just the MM-DD argument if given. */
const days = monthDayArg
  ? [{ month, day }]
  : Array.from(
      { length: 365 },
      (_, i) => new Date(Date.UTC(2001, 0, 1 + i)),
    ).map((d) => ({
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
    }));

for (const [i, { month, day }] of days.entries()) {
  console.log(`\n[${i + 1}/${days.length}]`);
  await buildBaseline(month, day);
}

// Leap day: after a full run, baseline-02-29.tif is the mean of the Feb 28 and Mar 1 baselines.
if (!monthDayArg) {
  const leapFile = path.resolve(OUT_DIR, "baseline-02-29.tif");
  if (fs.existsSync(leapFile)) {
    console.log("baseline-02-29: already exists, skipping");
  } else {
    const partialFile = path.resolve(OUT_DIR, "baseline-02-29.partial.tif");
    const stackFile = path.join(os.tmpdir(), "stack.vrt");
    const gdalCalculation = "mean";
    await $`gdal raster stack --input ${path.resolve(OUT_DIR, "baseline-02-28.tif")} --input ${path.resolve(OUT_DIR, "baseline-03-01.tif")} --output ${stackFile} --overwrite`;
    await $`gdal raster calc --input ${stackFile} --output ${partialFile} --overwrite --flatten --dialect builtin --calc ${gdalCalculation} --nodata nan --ot Float32 --co COMPRESS=DEFLATE --co PREDICTOR=3`;
    fs.renameSync(partialFile, leapFile);
    console.log(`baseline-02-29: wrote ${leapFile}`);
  }
}