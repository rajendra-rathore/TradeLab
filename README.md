# TradeLab

TradeLab is a local SENSEX backtesting app. This repository includes the
minute-aligned spot, options, and futures Parquet files from 4 December 2023
through 3 December 2026.

## Run from a fresh clone

Install Python 3.12 and Node.js with npm. Run these commands from the repository
root in PowerShell:

```powershell
python -m venv work/.venv
work/.venv/Scripts/python.exe -m pip install -r requirements.txt
npm.cmd --prefix frontend ci
npm.cmd --prefix frontend run build
.\Start-Backtester.cmd
```

## SENSEX historical CSV importer

The importer reads unpacked daily CSVs recursively from one or more folders. It
recognizes `BSE_INDICES_DDMMYYYY.csv` and `BFO_CONTRACT_DDMMYYYY.csv`.
Pass both the original data folder and the workspace extraction folder to include
the full history. Run the same command again after adding newly unpacked CSVs.

From the workspace directory in PowerShell:

```powershell
pymanager exec -V:3.12 -m venv work\.venv
work\.venv\Scripts\python.exe -m pip install -r requirements.txt
work\.venv\Scripts\python.exe import_sensex.py --source 'C:\WorkData\Rajendra\SensexData' --source 'work\sensex-extracted-20261206-153710' --output 'work\sensex-parquet'
```

For a one-day trial, add `--date 2026-11-02` and use a separate output folder.
The report describes only the scope of the most recent run in its output folder.

- The spot, options and futures datasets use one Parquet file per date. The
  `bar_timestamp` column is a minute label in exchange-local wall time. Both
  `09:15:00` and `09:15:59` become `09:15:00` on the original date.
  The importer preserves pre-session rows and leaves session selection to the
  backtest. Use the completed candle for decisions timed at the minute's end.
- The options output has expiry, strike and CE/PE columns decoded from the
  ticker. SENSEX futures from the same contract files are written to
  `futures/date=YYYY-MM-DD/candles.parquet`, with ticker, expiry, OHLC, volume
  and open interest. The report counts these under `options.futures_rows`
  because the options and futures share one source file.
- Missing minutes stay missing. The gap count measures minutes between successive
  observations of the same ticker on the same date. It includes any interval
  between observed pre-session and session bars, and says nothing about minutes
  before the first or after the last observation.
- Byte-identical source copies are counted once. Files with the same dataset
  and date but different bytes are reported as errors. Identical normalized rows
  are collapsed, while conflicting rows at the same ticker and minute are
  retained in diagnostic Parquet with a reason code.
- Each date has a receipt with its source hash and counts. A rerun reuses files
  whose receipts match the source. Run only one importer per output directory.
  If a forced process termination leaves `.import.lock`, remove it only after
  confirming the importer has stopped.
- The full report lists errors, unpaired dates and row counts. The process
  returns a nonzero exit code for file failures or unpaired dates. Check the
  report before querying an output directory after an unsuccessful run, since
  it may contain previously imported partitions.

Example DuckDB query from the workspace:

```sql
SELECT ticker, expiry, strike, option_type, count(*) AS bars
FROM read_parquet('work/sensex-parquet/options/date=2026-11-02/*.parquet')
GROUP BY ALL
ORDER BY expiry, strike, option_type;

SELECT ticker, expiry, bar_timestamp, open, high, low, close, volume, open_interest
FROM read_parquet('work/sensex-parquet/futures/date=2026-11-02/candles.parquet')
ORDER BY ticker, bar_timestamp;
```

## First strategy backtest

From the project directory, after installing requirements in the virtual environment:

```powershell
work\.venv\Scripts\python.exe backtest.py --timeframe 15 --ema-period 9 --sma-period 26
```

The result files are `work/backtest/trades.csv` and `work/backtest/summary.json`.
Use `--start`, `--end`, `--lots` and `--output` to control the run.
Use the same indicator flags with `signal_engine.py` to export the signal candles.

- Signal candles start on the 09:15 session grid and only use complete
  buckets through 15:30 IST. EMA starts from the simple average of its warm-up
  closes. Both indicators carry forward across sessions. Entries use only
  completed candles from that session and the prior one-minute spot close.
- Attempt entries only when a completed spot candle meets the selected EMA/SMA
  condition. For the selected CALL or PUT and nearest observed eligible expiry,
  ATM is the observed strike closest to spot. The desired strike is ATM plus
  the signed offset. For example, ATM 80,000 and +500 requests 80,500.
  If that strike lacks a usable open, check observed strikes toward ATM in the
  same minute and expiry. Equal-distance ATM ties use the lower strike.
  At 15:15 new positions can only use a later expiry.
- Stop and target checks open after the configured delay from 09:15 IST every
  trading day. The default is 2 minutes, or 09:17 IST. The 15:15 cutoff still
  applies. Set the delay in the form or with `--exit-check-delay-minutes`.
  The 15:15 check uses
  only the bar open. If price gaps through the stop, the open is the stop fill.
  Target fills use the target price. If both levels are reached after the open
  in the same bar, the stop takes priority. After an intraminute exit, the
  earliest possible next entry is the following minute.
- Expiry exits use the 15:15 open. If unavailable, the last observed price
  through the cutoff is a separately labeled proxy and its timestamp is
  reported. The summary counts missing quote minutes and proxy exits.
- The simulation uses 20 units per lot for every expiry and date. Equity is gross realized equity
  before fees and after configured slippage. The simulation uses fixed lots and does not
  enforce historical margin or estimate intratrade drawdown.

## Run in your browser

Double-click `Start-Backtester.cmd` in the project folder. Keep its terminal
window open while using the app at http://127.0.0.1:8765. It listens on this
computer only. Close the terminal or press Ctrl+C to stop it.

The browser form runs the same historical simulator as the command line.
You can change dates, timeframe, EMA/SMA periods, strike offset, lots, stop,
target and starting capital. Completed results include realized equity,
data-coverage notes and a downloadable trade CSV.

## React frontend

The editable React and Vite project lives in `frontend/`. For local use,
`Start-Backtester.cmd` serves the built React app on port 8765. If the bundle
is absent, it serves the previous interface until the React app is built.

To rebuild after editing the React source, run from the project directory:

```powershell
cd frontend
npm.cmd ci
npm.cmd run build
```

For live reload while developing, keep the Python server running on port 8765
and run `npm.cmd run dev` in `frontend/`. Open the local URL printed by Vite.
Its proxy forwards API requests to the local Python server.

### Look up one-minute option prices

Select **Option Prices** in the React app. Enter the trading date, the contract
expiry, the exact strike, and CE or PE. The table shows recorded option OHLC,
volume, and open interest in minute order. Minutes without a recorded bar
are omitted.

### Read the signal counts

Each completed spot candle meeting the selected EMA/SMA condition counts as one signal.
The entry-window breakdown classifies each such candle completed from 09:45
through 15:15, using the position and daily limit at that minute. A missing
option price means the strategy was eligible to enter and selected a contract,
but none of the strikes from the selected strike through ATM had a usable
opening price in the signal minute. Fallback fills are counted separately and
the trade log includes the original requested strike.

The trade log displays the SENSEX spot close used at entry. The Strike fallback
entries table lists each skipped strike for the signal minute and the
actual fill strike and premium. The trade CSV includes both entry spot and
the skipped strikes.

### Entry and exit slippage

Both inputs default to 0.8%. Each applies to its own reference premium. For
a simulated short call, a sell reference of 100 becomes 99.20, and a buyback
reference of 60 becomes 60.48. The stop and target are calculated from the
adjusted entry fill. Set either input to 0% for no adjustment on that side.
The trade CSV records reference prices, adjusted fills, percentages and the
actual premium-point adjustments.

For the command line, for example, use `--entry-slippage-pct 0.8 --exit-slippage-pct 0.8`.

To run a PUT example from the command line, add "--option-type PE --ema-condition above --strike-offset 500" (without quotation marks).

### Overnight ATM straddle

Select **ATM straddle · Overnight** in the React strategy selector. The
default thresholds are 40% stop and 90% target per leg. A pair uses the
nearest observed expiry that can be held through the next trading session.
The entry and next trading day exit times are editable from 09:15 to 15:15
IST and default to 12:15 and 12:10. Both legs need usable opening prices at
the chosen entry time. Open legs exit at the selected time the next trading
session, using a labeled last-quote proxy if the scheduled quote is missing.
The engine skips a new pair if either leg is still open at the scheduled entry signal. At 09:15 the model uses the spot open to select ATM. At later entry
times it uses the prior minute's spot close. The final date in the range has no new
entry because its next session is outside the run. Trade rows and averages
are per leg.

### Option-premium signals

Choose **Single option · Option premium EMA/SMA**. The default inputs are
15 minutes, EMA 9, SMA 26, and a signed ATM offset in points (CE −500 or PE +500). The spot close determines ATM. The selected option’s own complete
candles supply the moving averages and warm up separately by contract.
Entries require its own signal and its own recorded opening price in the
same minute. A missing quote skips the entry.

### Re-entry after a stop-loss

The optional single-option rule allows one additional entry in the same
contract if a later one-minute bar reaches the original entry reference
premium. The original slippage, stop and target rules apply. While that
contract is waiting, new signals are skipped until it re-enters or expires.
The re-entry can occur on the stop day or a later trading day before expiry
within the normal entry hours. Stop and target checks for a re-entry resume
on the next bar because the order of prices inside the fill bar is unknown.

### Entry delay

A zero-minute delay uses the existing entry rules. With a positive delay, the
contract or straddle pair is chosen at the original signal or schedule time.
The engine uses that contract's open at the requested execution minute.
An unavailable price or an entry past the cutoff skips the attempt. For
single-option trades, positive delays require the originally selected strike,
with no strike substitution at the execution minute.

Choose **Expiry day at 15:15 IST** to keep remaining legs open through their
contract expiry. In this mode the nearest eligible expiry can be the entry
date when the fill is before 15:15. If the test ends before expiry and no
stop or target closed a leg, it remains open in the summary.
### Add-on lots after a favorable move

Enable the add-on in a single-option strategy or either side of the combined
backtest. The default is 5 additional lots after the premium falls 30% from
the original entry fill, with a separate 40% stop and 80% target. All four
settings are editable. A later recorded minute can trigger one add-on in the
same contract while the original position remains open. The original exit
takes priority if its level also hits in that minute. The added lots are
monitored from the next bar and appear separately in the trade log.

### Two-timeframe EMA/SMA confirmation

Enable **Confirm on a second timeframe** to evaluate the in-progress
secondary candle at each primary close, using minute bars available by
that time. The default confirmation interval is 60 minutes. Both
timeframes use the configured EMA and SMA periods and direction. Option
Premium mode checks the same contract on both timeframes. Earlier
completed secondary candles warm the averages, and the provisional
close adds a single value to each average. The last secondary candle
closes at 15:30 IST even if it is shorter than the configured interval.
Each new session starts a fresh candle at 09:15 IST.
