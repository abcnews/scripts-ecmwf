# scripts-ecmwf

Download and process ECMWF data. Everything runs in Docker: `./docker-run.sh <folder> <script> [arguments]`.

- Run `./docker-run.sh` with no arguments to list the scripts
- Re-run a script to continue after an interruption; finished files are skipped
- Delete a file and re-run to rebuild it
- `DATA_DIR=<path> ./docker-run.sh ...` uses another data folder (default `./data`, mounted at `/data`)
- Keys go in `.env` (copy `.env.example`), which is passed to the container
- `npm test` runs the tests (needs Node and `python3` on the host)
- [ARCHITECTURE.md](ARCHITECTURE.md) explains the layout and how to add a step

## Historical baselines

`01.fetch` needs `CDS_API_KEY` in `.env` and the dataset licence accepted on the [dataset's Download tab](https://cds.climate.copernicus.eu/datasets/derived-era5-single-levels-daily-statistics?tab=download). Each year can take hours in the CDS queue.

| Command | Outcome |
| --- | --- |
| `./docker-run.sh historical 01.fetch` | `data/yearly/era5-t2m-daymax-<YYYY>.nc`: ERA5 daily max temperature (AEST days) for 1960-1991 |
| `./docker-run.sh historical 01.fetch --year=1961` | The same, for one year (`--from=1970 --to=1975` for a range) |
| `./docker-run.sh historical 02.split` | `data/daily/<year>/<YYYY-MM-DD>.tif`: one max temperature GeoTIFF per day, every year |
| `./docker-run.sh historical 02.split --year=1961` | The same, for one year |
| `./docker-run.sh historical 03.baseline` | `data/baselines/baseline-MM-DD.tif`: 1961-1990 average for all 366 days of the year (+/- 15 days) |
| `./docker-run.sh historical 03.baseline 07-01` | The same, for one day |

Run them in order.

## Forecasts

Daily max temperature for each AEST (UTC+10) day, from the ECMWF IFS open-data forecast. A day runs from 04:00 to 04:00 the next day, so the previous evening's heat isn't counted (see `lib/forecast-days.mjs`). Run `01.download` then `02.process` with the same arguments, then `03.anomaly` (daily run only), then `04.cleanup`.

| Command | Outcome |
| --- | --- |
| `./docker-run.sh forecast 01.download` | `data/forecast/grib/<YYYY-MM-DD>/`: the forecast GRIBs for yesterday to 6 days ahead |
| `./docker-run.sh forecast 02.process` | `data/forecast/ifs-mx2t-4am/<YYYY-MM-DD>/`: `global.tiff`, `aus.tiff`, `global-banded.tiff` and `aus-banded.tiff` (°C, 5 °C bands) for the same days |
| `./docker-run.sh forecast 01.download --backfill` | GRIBs for every day from 2024-12-01 to the day before the daily run that has no `global.tiff` yet |
| `./docker-run.sh forecast 02.process --backfill` | `global.tiff` only, for those days |
| `... --backfill --from=2025-01-01 --to=2025-01-31` | The same, for a range |
| `./docker-run.sh forecast 03.anomaly` | `data/forecast/ifs-mx2t-4am-anomaly/<YYYY-MM-DD>/`: `global.tiff`, `aus.tiff`, `global-bucketed.tiff` and `aus-bucketed.tiff`: forecast minus the model bias and the 1961-1990 baseline (°C; the bucketed files are floored into 1 °C buckets, e.g. 0 is 0 to 1) for yesterday to 6 days ahead. Needs `historical 03.baseline` and `model-bias model-bias-adjustment` |
| `./docker-run.sh forecast 04.cleanup` | `data/forecast/grib/` deleted |

- `./daily-fetch.sh` runs the daily `01.download`, `02.process`, `03.anomaly` and `04.cleanup`, then uploads `data/forecast/` to the bucket
- The daily run rebuilds every day each time, because the forecast changes
- GRIBs stay on disk until `04.cleanup`, so backfill a month or so at a time

## Model bias adjustment

Uses the two years from 2024-12-10 to 2026-12-09. Needs the observations split into `data/daily/` (`historical 02.split`) and the forecasts backfilled into `data/forecast/ifs-mx2t-4am/` (`forecast 01.download --backfill` then `forecast 02.process --backfill`).

| Command | Outcome |
| --- | --- |
| `./docker-run.sh model-bias model-bias-adjustment` | `data/model-bias-adjustment/global.tiff`: average `forecast - observation` for each pixel, in °C. Positive means the forecast was too warm, negative too cool. The dates used are in the file's metadata (`gdalinfo`) |
