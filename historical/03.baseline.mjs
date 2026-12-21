// historical/03.baseline.mjs
//
// Calculates the "normal" daily max temperature for each day of the year from the 1961-1990
// ERA5 archive, writing one GeoTIFF per calendar day to <BASELINES_DIR>/baseline-MM-DD.tif (in Kelvin).
//
// Each day's baseline averages a 31-day window (+/- 15 days) across all 30 years (930 days total)
// to smooth out day-to-day weather noise. Feb 29 is calculated separately as the average of Feb 28 and Mar 1.
//
// All 366 days:  ./docker-run.sh historical 03.baseline
// One day:       ./docker-run.sh historical 03.baseline 07-01
//
// Needs daily files from historical/02.split.mjs first (including Dec 1960 and Jan 1991 for the year-end
// windows) and GDAL >= 3.12. Existing baselines are skipped, so an interrupted run can be resumed.

import { $ } from "zx";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---- Settings ----

/** Daily max-temperature GeoTIFFs (<year>/<YYYY-MM-DD>.tif) from historical/02.split.mjs (env DAILY_DIR). */
const DAILY_DIR = process.env.DAILY_DIR ?? "/data/daily";

/** Output folder for baseline-MM-DD.tif files (env BASELINES_DIR). */
const OUT_DIR = process.env.BASELINES_DIR ?? "/data/baselines";

// Standard 30-year climate reference period (1961-1990), smoothed with a 15-day window on each side (31 days per year).
const FIRST_YEAR = 1961;
const LAST_YEAR = 1990;
const HALF_WINDOW = 15;

// ---- Build one day ----

/**
 * Builds baseline-MM-DD.tif for one calendar day (month 1-12), skipping it if already written.
 */
async function buildBaseline(month, day) {
  const name = `baseline-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const outFile = path.resolve(OUT_DIR, `${name}.tif`);
  if (fs.existsSync(outFile))
    return console.log(`${name}: already exists, skipping`);

  const reference = new Date(Date.UTC(2001, month - 1, day));
  if (reference.getUTCMonth() !== month - 1 || reference.getUTCDate() !== day) {
    throw new Error(
      `month=${month} day=${day} is not a valid date (Feb 29 is not allowed)`,
    );
  }

  // 2. Collect all 930 calendar dates to average: for each year in 1961-1990, take the target day
  //    plus 15 days and after. Date.UTC handles month and year rollovers automatically
  //    (so Jan 1 reaches back into Dec of the previous year, and Dec 31 reaches into Jan of the next).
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

  // 3. Map each date to its daily GeoTIFF path. Folders follow each date's own year,
  //    so a rolled-over date like 1960-12-20 resolves to 1960/, not 1961/.
  const files = dates.map((date) =>
    path.resolve(DAILY_DIR, date.slice(0, 4), `${date}.tif`),
  );

  // Stop early and show a sample of missing files before invoking GDAL.
  const missing = files.filter((file) => !fs.existsSync(file));
  if (missing.length > 0) {
    throw new Error(
      `${name}: ${missing.length} of ${files.length} files are missing, e.g.\n  ${missing.slice(0, 10).join("\n  ")}`,
    );
  }

  // 4. Average all 930 daily files into one GeoTIFF.
  //    - inputs.txt keeps a record of the exact files used and avoids shell command-length limits via @listFile.
  //    - stack.vrt is a temporary virtual file listing all 930 inputs as bands without copying any pixel data.
  //    - partial.tif is renamed only after GDAL finishes, so an interrupted run never leaves a half-written file.
  const listFile = path.resolve(OUT_DIR, `${name}.inputs.txt`);
  const stackFile = path.join(os.tmpdir(), "stack.vrt");
  const partialFile = path.resolve(OUT_DIR, `${name}.partial.tif`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(listFile, files.join("\n") + "\n");

  // Stack all 930 inputs into one virtual multi-band file, then average across every band at each pixel
  // (--flatten collapses all 930 bands back into a single band; NaN pixels are ignored).
  const gdalCalculation = "mean";
  await $`gdal raster stack --input ${"@" + listFile} --output ${stackFile} --overwrite`;
  await $`gdal raster calc --input ${stackFile} --output ${partialFile} --overwrite --flatten --dialect builtin --calc ${gdalCalculation} --nodata nan --ot Float32 --co COMPRESS=DEFLATE --co PREDICTOR=3`;
  fs.renameSync(partialFile, outFile);

  console.log(`${name}: wrote ${outFile}`);
}

// ---- Main ----

$.verbose = true; // print every GDAL command as it runs

// Check all required year folders exist before starting: 1961-1990 plus 1960 and 1991
// for the +/- 15-day windows at the start and end of the year (32 folders total).
const missingYears = Array.from(
  { length: LAST_YEAR - FIRST_YEAR + 3 },
  (_, i) => FIRST_YEAR - 1 + i,
).filter((year) => !fs.existsSync(path.resolve(DAILY_DIR, String(year))));
if (missingYears.length > 0)
  throw new Error(
    `No daily files in ${DAILY_DIR} for ${missingYears.join(", ")}. Run historical 01.fetch then historical 02.split first`,
  );

/** Optional MM-DD argument to build a single day, e.g. "07-01". */
const [monthDayArg] = process.argv.slice(2);
const [month, day] = (monthDayArg ?? "").split("-").map(Number);

// Build either the single requested day or all 365 days of a non-leap year (2001).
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

// Leap day (Feb 29) only occurs 7 times in 1961-1990, so instead of averaging a smaller sample,
// a full run builds baseline-02-29.tif as the midpoint of the Feb 28 and Mar 1 baselines.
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
