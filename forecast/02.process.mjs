// @ts-check
// forecast/02.process.mjs
//
// Turns each AEST day's GRIBs from forecast/01.download.mjs into GeoTIFFs (degC) at
// <FORECAST_DIR>/<YYYY-MM-DD>/<name>.tiff:
//   - global.tiff         per-pixel max across every message of the day (the day's max temperature)
//   - aus.tiff            global.tiff clipped to aus.json, keeping every pixel the outline touches
//   - global-banded.tiff  5 degC bands (Int16, capped at 45, so the top band means "45 and above")
//   - aus-banded.tiff     the same, for aus.tiff
//
// Daily run (yesterday to 6 days ahead):  ./docker-run.sh forecast 02.process
// Backfill (global.tiff only, skipping days that already have one):
//                                          ./docker-run.sh forecast 02.process --backfill [--from=YYYY-MM-DD] [--to=YYYY-MM-DD]
// Use the same arguments as 01.download.mjs, so both work on the same days.
//
// All GeoTIFFs are ZSTD-compressed (level 22). Every GDAL command runs strictly in series, to keep
// peak memory low on small hosts. A day that fails is reported; the rest still run.
// The GRIBs are left in place: forecast/04.cleanup.mjs deletes them.
//
// Requires gdal_calc.py (GDAL's Python utilities, with numpy). GDAL's GRIB driver must be able to
// read CCSDS-packed GRIB2 (ECMWF's format).

import { $, argv, fs, glob } from "zx";
import { clipToAustralia, CUTLINE } from "../lib/clip-to-australia.mjs";
import { forecastDays } from "../lib/forecast-days.mjs";

// ---- Settings ----

/** Downloaded GRIBs, one folder per AEST day, as written by 01.download.mjs (env GRIB_DIR). */
const GRIB_DIR = process.env.GRIB_DIR ?? "/data/forecast/grib";

/** Final GeoTIFFs: <FORECAST_DIR>/<YYYY-MM-DD>/<name>.tiff (env FORECAST_DIR). */
const FORECAST_DIR = process.env.FORECAST_DIR ?? "/data/forecast/ifs-mx2t";

const GDAL_CALC = process.env.GDAL_CALC ?? "gdal_calc.py"; // may be "gdal_calc" on some installs
const NODATA = -9999;
const ZSTD_LEVEL = 22;
const BAND_WIDTH = 5; // degC per band
const BAND_CAP = 45; // banded values are capped here; top band = "45 and above"
const FULL_NAME = "global"; // output name of the full grid
const CLIP_NAME = "aus"; // output name of the clipped grid
const BANDED_SUFFIX = "-banded"; // appended to the name of each banded variant

// PREDICTOR=3 is the floating-point predictor, PREDICTOR=2 the horizontal-differencing one for integers.
const FLOAT_PREDICTOR = 3;
const INT_PREDICTOR = 2;
const ASCII_A = 65; // gdal_calc.py names each input band with a single uppercase letter (-A, -B, ...)

const log = (/** @type {unknown[]} */ ...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

// ---- gdal_calc ----

/**
 * gdal_calc.py arguments. Each input band gets a single-letter flag (-A file --A_band=1 -B ...)
 * that becomes its name inside the --calc expression.
 * @param {{ bandInputs: { bandName: string, file: string, band: number }[], calc: string, outfile: string, type: "Float32" | "Int16", predictor: number }} options
 */
const gdalCalcArgs = ({ bandInputs, calc, outfile, type, predictor }) => [
  ...bandInputs.flatMap(({ bandName, file, band }) => [`-${bandName}`, file, `--${bandName}_band=${band}`]),
  `--calc=${calc}`,
  "--outfile",
  outfile,
  `--type=${type}`,
  "--overwrite",
  `--NoDataValue=${NODATA}`,
  ...["COMPRESS=ZSTD", `ZSTD_LEVEL=${ZSTD_LEVEL}`, `PREDICTOR=${predictor}`, "TILED=YES"].map(
    (option) => `--co=${option}`,
  ),
];

/**
 * Per-pixel max across every message (GRIB band) of the day. The values are degC because GDAL's
 * GRIB driver converts K -> degC on read (GRIB_NORMALIZE_UNITS, on by default); the expression
 * itself does no unit conversion.
 * numpy.max((A,B,C,...),axis=0) reduces across the inputs. (--allBands would NOT work here: it
 * applies the expression to each band separately instead of combining them.)
 * IFS longitudes are already -180..180, so no shifting is needed.
 * @param {{ file: string, band: number }[]} messages
 * @param {string} outfile
 */
const maxCelsiusArgs = (messages, outfile) => {
  const bandInputs = messages.map((message, index) => ({
    ...message,
    bandName: String.fromCharCode(ASCII_A + index), // A, B, C, ...
  }));
  const temperatureBands = bandInputs.map(({ bandName }) => bandName).join(",");
  const gdalCalculation = `numpy.max((${temperatureBands},),axis=0)`;
  return gdalCalcArgs({
    bandInputs,
    calc: gdalCalculation,
    outfile,
    type: "Float32",
    predictor: FLOAT_PREDICTOR,
  });
};

/**
 * Banded variant of a grid.
 * floor(A/w)*w snaps each pixel to the bottom of its band (e.g. 27.3 -> 25 for w=5), and
 * minimum(..., cap) caps everything at the cap, so the top band means "cap and above".
 * Stored as Int16. Pixels that are nodata in the input stay nodata in the output.
 * @param {string} inputTif
 * @param {string} outfile
 */
const bandedArgs = (inputTif, outfile) => {
  const gdalCalculation = `numpy.minimum(numpy.floor(A/${BAND_WIDTH})*${BAND_WIDTH}, ${BAND_CAP})`;
  return gdalCalcArgs({
    bandInputs: [{ bandName: "A", file: inputTif, band: 1 }],
    calc: gdalCalculation,
    outfile,
    type: "Int16",
    predictor: INT_PREDICTOR,
  });
};

// ---- Process one day ----

/**
 * Every message in a GRIB file, as { file, band } (bands are numbered from 1).
 * @param {string} file
 */
async function messagesOf(file) {
  const { stdout } = await $({ verbose: false })`gdalinfo -json ${file}`;
  const { bands } = /** @type {{ bands: unknown[] }} */ (JSON.parse(stdout));
  return bands.map((_, i) => ({ file, band: i + 1 }));
}

/**
 * Builds every GeoTIFF for one day, strictly one after another: full -> clipped -> banded full ->
 * banded clipped. With globalOnly (backfill), only the full grid is written (the raw world max
 * temperature, e.g. for model bias adjustment).
 * @param {string} label AEST date, YYYY-MM-DD
 * @param {boolean} globalOnly
 * @returns {Promise<string[]>} the output paths
 */
async function processDay(label, globalOnly) {
  const dayGribDir = `${GRIB_DIR}/${label}`;
  const distDir = `${FORECAST_DIR}/${label}`;

  // *.grib2 doesn't match leftover *.grib2.part files from an interrupted download
  const gribs = (await glob(`${dayGribDir}/*.grib2`)).sort();
  if (!gribs.length) throw new Error(`No GRIBs in ${dayGribDir} (run 01.download first)`);
  const messages = (await Promise.all(gribs.map(messagesOf))).flat();

  await fs.ensureDir(distDir);
  const outPath = (/** @type {string} */ name) => `${distDir}/${name}.tiff`;
  // Each output is written to a .partial.tiff and then renamed. Backfill skips days that have
  // global.tiff, so a half-written one left by an interrupted run would never be rebuilt.
  const partial = (/** @type {string} */ file) => file.replace(/\.tiff$/, ".partial.tiff");

  const full = outPath(FULL_NAME);
  await $`${GDAL_CALC} ${maxCelsiusArgs(messages, partial(full))}`;
  await fs.move(partial(full), full, { overwrite: true });
  const outputs = [full];

  if (!globalOnly) {
    const clipped = outPath(CLIP_NAME);
    await clipToAustralia({ input: full, outfile: partial(clipped) });
    await fs.move(partial(clipped), clipped, { overwrite: true });
    outputs.push(clipped);

    // Banded variant of each grid (full, then clipped)
    for (const src of [full, clipped]) {
      const out = src.replace(/\.tiff$/, `${BANDED_SUFFIX}.tiff`);
      await $`${GDAL_CALC} ${bandedArgs(src, partial(out))}`;
      await fs.move(partial(out), out, { overwrite: true });
      outputs.push(out);
    }
  }

  return outputs;
}

// ---- Main ----

$.verbose = true; // echo every GDAL command

const backfill = Boolean(argv.backfill);
if (!backfill) await fs.access(CUTLINE); // fail fast, before processing anything

const allDays = forecastDays({ nowMs: Date.now(), backfill, from: argv.from, to: argv.to });

// Backfill skips days that already have their world grid, so a stopped backfill can be resumed.
const isDone = await Promise.all(
  allDays.map((day) => (backfill ? fs.pathExists(`${FORECAST_DIR}/${day.label}/${FULL_NAME}.tiff`) : false)),
);
const labels = allDays.filter((_, i) => !isDone[i]).map((day) => day.label);
if (!labels.length) {
  log("Nothing to process, every day is already written");
  process.exit(0);
}

log(`Processing ${labels.length} AEST days: ${labels[0]} to ${labels.at(-1)}`);

// One day at a time. A failed day is recorded rather than thrown, so it can't stop the others.
/** @type {{ label: string, message: string }[]} */
const failures = [];
for (const label of labels) {
  await processDay(label, backfill).then(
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
  failures.forEach(({ label, message }) => console.error(`  [${label}] ${message}`));
  process.exitCode = 1;
}
