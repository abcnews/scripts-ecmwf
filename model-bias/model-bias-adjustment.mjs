// model-bias/model-bias-adjustment.mjs
//
// Average difference between the ECMWF IFS forecasts and the ERA5 observations, per pixel.
// For each day from FIRST_DATE to LAST_DATE that has both a forecast and an observation:
//   difference = forecast - observation   (positive = the forecast was too warm)
// then averages the daily differences into <BIAS_DIR>/global.tiff.
//
// Forecast days run 04:00 to 04:00 AEST and ERA5 days midnight to midnight. The max is usually in the
// afternoon, so this rarely matters.
//
// Both are the same ECMWF 0.25° grid (1440x721, -180..180), so they subtract pixel by pixel with no resampling.
//
// Run:  ./docker-run.sh model-bias model-bias-adjustment
// Needs historical/02.split.mjs (observations) and forecast/02.process.mjs --backfill (forecasts) first.
// Daily differences are kept and skipped on a re-run.

import { $, fs, os, path } from "zx";

// ---- Settings ----

/** Observations, as written by historical/02.split.mjs (env DAILY_DIR). */
const DAILY_DIR = process.env.DAILY_DIR ?? "/data/daily";

/** Where forecasts, daily differences and global.tiff go (env BIAS_DIR). */
const OUT_DIR = process.env.BIAS_DIR ?? "/data/model-bias-adjustment";

/** Forecasts, as written by forecast/02.process.mjs (env FORECAST_DIR). */
const FORECAST_DIR = process.env.FORECAST_DIR ?? "/data/forecast/ifs-mx2t-4am";

/** Two whole years (730 days, so every season counts equally), ending at the latest observation. */
const FIRST_DATE = "2024-12-10";
const LAST_DATE = "2026-12-09";

/** The forecasts are in Celsius and ERA5 is in Kelvin: add this to the forecast to match. */
const FORECAST_TO_KELVIN = 273.15;

const MS_PER_DAY = 86_400_000;

// ---- Main ----

$.verbose = true; // echo every command

await fs.ensureDir(`${OUT_DIR}/daily`);

/** Every date in the range, as YYYY-MM-DD. */
const dates = Array.from(
  { length: (Date.parse(LAST_DATE) - Date.parse(FIRST_DATE)) / MS_PER_DAY + 1 },
  (_, i) => new Date(Date.parse(FIRST_DATE) + i * MS_PER_DAY).toISOString().slice(0, 10),
);

const differenceFiles = [];

for (const date of dates) {
  const observationFile = `${DAILY_DIR}/${date.slice(0, 4)}/${date}.tif`;
  const forecastFile = `${FORECAST_DIR}/${date}/global.tiff`;
  const differenceFile = `${OUT_DIR}/daily/difference-${date}.tif`;

  if (!(await fs.pathExists(observationFile))) {
    console.log(`${date}: no observation, skipping`);
    continue;
  }

  // 1. Skip days the forecast backfill hasn't written
  if (!(await fs.pathExists(forecastFile))) {
    console.log(`${date}: no forecast, skipping`);
    continue;
  }

  differenceFiles.push(differenceFile);
  if (await fs.pathExists(differenceFile)) continue;

  // 2. forecast - observation.
  //    --no-check-srs: the ERA5 files carry no CRS and the forecast has GRIB's sphere CRS, but the grids are identical.
  const gdalCalculation = `forecast + ${FORECAST_TO_KELVIN} - observed`;
  await $`gdal raster calc --input forecast=${forecastFile} --input observed=${observationFile} --output ${differenceFile}.partial.tif --overwrite --no-check-srs --calc ${gdalCalculation} --nodata nan --ot Float32 --co COMPRESS=ZSTD --co PREDICTOR=3`;
  await fs.move(`${differenceFile}.partial.tif`, differenceFile);
}

if (differenceFiles.length === 0) throw new Error(`No days with both a forecast and an observation`);

// 3. Average every daily difference (NaN ignored), at maximum ZSTD compression.
const listFile = `${OUT_DIR}/global.inputs.txt`; // the exact files used, kept as a record
const stackFile = path.join(os.tmpdir(), "differences.vrt");
await fs.writeFile(listFile, differenceFiles.join("\n") + "\n");
const gdalCalculation = "mean";
await $`gdal raster stack --input ${"@" + listFile} --output ${stackFile} --overwrite`;
await $`gdal raster calc --input ${stackFile} --output ${OUT_DIR}/global.partial.tiff --overwrite --flatten --dialect builtin --calc ${gdalCalculation} --nodata nan --ot Float32 --co COMPRESS=ZSTD --co ZSTD_LEVEL=22 --co PREDICTOR=3`;

// 4. Record what the file covers in its own metadata (see it with `gdalinfo global.tiff`).
//    Dates come from the days actually used, so skipped days show up as MISSING_DATES.
const usedDates = differenceFiles.map((file) => file.match(/(\d{4}-\d\d-\d\d)\.tif$/)[1]);
const missingDates = dates.filter((date) => !usedDates.includes(date));
await $`gdal raster edit ${[
  `DESCRIPTION=Mean daily max 2 m temperature difference, ECMWF IFS forecast (mx2t3/mx2t6) (04:00 to 04:00 AEST days) minus ERA5 (midnight to midnight AEST days). Positive = forecast too warm`,
  "UNITS=degC",
  `FIRST_DATE=${usedDates[0]}`,
  `LAST_DATE=${usedDates.at(-1)}`,
  `DAY_COUNT=${usedDates.length}`,
  `MISSING_DATES=${missingDates.join(",") || "none"}`,
].flatMap((item) => ["--metadata", item])} ${OUT_DIR}/global.partial.tiff`;

await fs.move(`${OUT_DIR}/global.partial.tiff`, `${OUT_DIR}/global.tiff`, { overwrite: true });

console.log(`Wrote ${OUT_DIR}/global.tiff: mean of ${differenceFiles.length} daily differences`);
