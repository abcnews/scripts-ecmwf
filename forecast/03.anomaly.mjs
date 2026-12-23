// @ts-check
// forecast/03.anomaly.mjs
//
// How far each AEST day's forecast max temperature is from the 1961-1990 baseline for that day of
// the year, written to <ANOMALY_DIR>/<YYYY-MM-DD>/<name>.tiff (degC, positive = warmer than usual):
//   - global.tiff          forecast - model bias - baseline (Float32)
//   - aus.tiff             global.tiff clipped to aus.json, keeping every pixel the outline touches
//   - global-bucketed.tiff floored into 1 degC buckets (Int16): 0 is 0 to 1, -1 is -1 to 0, and so on
//   - aus-bucketed.tiff    the same, for aus.tiff
//
// Run after the daily 02.process (yesterday to 6 days ahead):  ./docker-run.sh forecast 03.anomaly
// There is no backfill: every day is rebuilt each run, because the forecast changes.
//
// Needs the baselines from historical/03.baseline.mjs, the model bias from
// model-bias/model-bias-adjustment.mjs and the forecasts' global.tiff from forecast/02.process.mjs.
// All are the same ECMWF 0.25 degree grid (1440x721, -180..180), so they subtract pixel by pixel
// with no resampling. A day that fails is reported; the rest still run.

import { $, fs } from "zx";
import { clipToAustralia, CUTLINE } from "../lib/clip-to-australia.mjs";
import { forecastDays } from "../lib/forecast-days.mjs";

// ---- Settings ----

/** Baselines, baseline-MM-DD.tif, as written by historical/03.baseline.mjs (env BASELINES_DIR). In Kelvin. */
const BASELINES_DIR = process.env.BASELINES_DIR ?? "/data/baselines";

/** Forecasts, <YYYY-MM-DD>/global.tiff, as written by 02.process.mjs (env FORECAST_DIR). In degC. */
const FORECAST_DIR = process.env.FORECAST_DIR ?? "/data/forecast/ifs-mx2t-4am";

/** Mean forecast minus ERA5 (degC), from model-bias/model-bias-adjustment.mjs (env BIAS_FILE). */
const BIAS_FILE =
  process.env.BIAS_FILE ?? "/data/model-bias-adjustment/global.tiff";

/** Anomaly GeoTIFFs: <ANOMALY_DIR>/<YYYY-MM-DD>/<name>.tiff (env ANOMALY_DIR). */
const ANOMALY_DIR =
  process.env.ANOMALY_DIR ?? "/data/forecast/ifs-mx2t-4am-anomaly";

/** The baselines are ERA5, in Kelvin: subtract this to get degC. */
const KELVIN_TO_CELSIUS = 273.15;

const NODATA = -9999; // same as the forecast GeoTIFFs and lib/clip-to-australia.mjs

// Same compression as the forecast GeoTIFFs. PREDICTOR=3 is for floats, PREDICTOR=2 for integers.
const FLOAT_OPTIONS = [
  "COMPRESS=ZSTD",
  "ZSTD_LEVEL=22",
  "PREDICTOR=3",
  "TILED=YES",
].flatMap((o) => ["--co", o]);
const INT_OPTIONS = [
  "COMPRESS=ZSTD",
  "ZSTD_LEVEL=22",
  "PREDICTOR=2",
  "TILED=YES",
].flatMap((o) => ["--co", o]);

const log = (/** @type {unknown[]} */ ...args) =>
  console.log(new Date().toISOString().slice(11, 19), ...args);

// ---- One day ----

/**
 * Builds the four anomaly GeoTIFFs for one day, one GDAL command at a time. Each is written to a
 * .partial.tiff first and then renamed, so an interrupted run never leaves a half-written file.
 * @param {string} label AEST date, YYYY-MM-DD
 * @returns {Promise<string[]>} the output paths
 */
async function anomalyDay(label) {
  const forecastFile = `${FORECAST_DIR}/${label}/global.tiff`;
  const baselineFile = `${BASELINES_DIR}/baseline-${label.slice(5)}.tif`; // YYYY-MM-DD -> MM-DD
  if (!(await fs.pathExists(forecastFile)))
    throw new Error(
      `No forecast ${forecastFile} (run forecast 02.process first)`,
    );
  if (!(await fs.pathExists(baselineFile)))
    throw new Error(
      `No baseline ${baselineFile} (run historical 03.baseline first)`,
    );
  if (!(await fs.pathExists(BIAS_FILE)))
    throw new Error(
      `No model bias ${BIAS_FILE} (run model-bias model-bias-adjustment first)`,
    );

  const dayDir = `${ANOMALY_DIR}/${label}`;
  await fs.ensureDir(dayDir);
  const outPath = (/** @type {string} */ name) => `${dayDir}/${name}.tiff`;
  const partial = (/** @type {string} */ file) =>
    file.replace(/\.tiff$/, ".partial.tiff");

  // 1. forecast (degC) - model bias (degC) - baseline (Kelvin -> degC).
  //    The baselines are ERA5, so removing the forecast's average difference from ERA5 stops model error
  //    (mostly on mountains, coasts and lakes) showing up as an anomaly.
  //    --no-check-srs: the ERA5 baselines carry no CRS and the forecast has GRIB's sphere CRS, but the grids are identical.
  const global = outPath("global");
  const gdalCalculation = `forecast - bias - (baseline - ${KELVIN_TO_CELSIUS})`;
  await $`gdal raster calc --input forecast=${forecastFile} --input bias=${BIAS_FILE} --input baseline=${baselineFile} --output ${partial(global)} --overwrite --no-check-srs --propagate-nodata --calc ${gdalCalculation} --nodata ${NODATA} --ot Float32 ${FLOAT_OPTIONS}`;
  await fs.move(partial(global), global, { overwrite: true });

  // 2. Clip to Australia
  const aus = outPath("aus");
  await clipToAustralia({ input: global, outfile: partial(aus) });
  await fs.move(partial(aus), aus, { overwrite: true });

  // 3. Floor each into 1 degC buckets, labelled by lower edge: 0.4 -> 0 (0 to 1), -0.4 -> -1 (-1 to 0).
  const bucketed = [];
  for (const source of [global, aus]) {
    const out = source.replace(/\.tiff$/, "-bucketed.tiff");
    // GDAL's muparser has rint() (round to nearest) but no floor(), so step down 1 whenever rint() rounded up.
    const gdalCalculation =
      "rint(anomaly) > anomaly ? rint(anomaly) - 1 : rint(anomaly)";
    await $`gdal raster calc --input anomaly=${source} --output ${partial(out)} --overwrite --propagate-nodata --calc ${gdalCalculation} --nodata ${NODATA} --ot Int16 ${INT_OPTIONS}`;
    await fs.move(partial(out), out, { overwrite: true });
    bucketed.push(out);
  }

  return [global, aus, ...bucketed];
}

// ---- Main ----

$.verbose = true; // echo every GDAL command
await fs.access(CUTLINE); // fail fast, before processing anything

const labels = forecastDays({ nowMs: Date.now(), backfill: false }).map(
  (day) => day.label,
);
log(
  `Anomalies for ${labels.length} AEST days: ${labels[0]} to ${labels.at(-1)}`,
);

// One day at a time. A failed day is recorded rather than thrown, so it can't stop the others.
/** @type {{ label: string, message: string }[]} */
const failures = [];
for (const label of labels) {
  await anomalyDay(label).then(
    (outputs) => outputs.forEach((file) => log(`[${label}]`, `Done: ${file}`)),
    (/** @type {Error} */ error) => {
      failures.push({ label, message: error.message });
      console.error(`[${label}] FAILED: ${error.message}`);
    },
  );
}

// Cumulative summary
log(`${labels.length - failures.length}/${labels.length} days written`);
if (failures.length) {
  console.error(`${failures.length} error(s):`);
  failures.forEach(({ label, message }) =>
    console.error(`  [${label}] ${message}`),
  );
  process.exitCode = 1;
}
