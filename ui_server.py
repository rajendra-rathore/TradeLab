"""Serve the historical backtester on this computer."""
import argparse
from dataclasses import asdict
from datetime import date, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import re
from pathlib import Path
import threading
import webbrowser
from urllib.parse import parse_qs

import duckdb

from backtest import DEFAULT_EXIT_CHECK_DELAY, DEFAULT_SLIPPAGE_PCT, DEFAULT_TARGET_PCT, LOT_SIZE, MAX_EXIT_CHECK_DELAY, simulate
from combined_report import combined_report
from signal_engine import SESSION_OPEN, SignalSettings, build_signals
from straddle import DEFAULT_ENTRY_TIME, DEFAULT_NEXT_EXIT_TIME, SESSION_CUTOFF, simulate_straddle


ROOT = Path(__file__).resolve().parent
DATA = ROOT / "work" / "sensex-parquet"
FRONTEND = ROOT / "frontend" / "dist"
BUNDLE_ASSET = re.compile(r"/assets/[A-Za-z0-9_-]+\.(js|css)")
RUN_LOCK = threading.Lock()
STATIC = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/style.css": ("style.css", "text/css")}


def coverage():
    dates = sorted(
        path.parent.name.removeprefix("date=")
        for path in (DATA / "spot").glob("date=*/candles.parquet")
        if (DATA / "options" / path.parent.name / path.name).is_file()
    )
    if not dates:
        raise ValueError("No paired spot and option files found under work/sensex-parquet.")
    return dates[0], dates[-1]


def number(raw, key, minimum, maximum, integer=False):
    value = raw.get(key)
    if (type(value) not in (int, float) or not minimum <= value <= maximum
            or not math.isfinite(value) or (integer and int(value) != value)):
        raise ValueError(f"{key} must be {' a whole number' if integer else ' a number'} "
                         f"between {minimum} and {maximum}.")
    return int(value) if integer else value


def session_time(raw, field, default):
    value = raw.get(field, default.strftime("%H:%M"))
    if not isinstance(value, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", value):
        raise ValueError(f"{field} must use HH:MM in IST.")
    result = time.fromisoformat(value)
    if not SESSION_OPEN <= result <= SESSION_CUTOFF:
        raise ValueError(f"{field} must be between 09:15 and 15:15 IST.")
    return result


def run_backtest(raw):
    start = date.fromisoformat(raw["start"])
    end = date.fromisoformat(raw["end"])
    first, last = map(date.fromisoformat, coverage())
    if not (first <= start <= end <= last):
        raise ValueError(f"Choose a date range between {first} and {last}.")
    strategy = raw.get("strategy", "single")
    if strategy == "combined":
        runs = []
        for side in ("CE", "PE"):
            config = raw.get(side.lower())
            if not isinstance(config, dict):
                raise ValueError(f"Provide settings for {side}.")
            runs.append(run_backtest(config | {
                "strategy": "single", "optionType": side, "start": str(start), "end": str(end),
            }))
        sessions = sorted(
            day for path in (DATA / "spot").glob("date=*/candles.parquet")
            if start <= (day := date.fromisoformat(path.parent.name.removeprefix("date="))) <= end
        )
        report = combined_report(*runs, sessions, start, end)
        report["chart_runs"] = [
            {"summary": run["summary"], "trades": run["trades"]} for run in runs
        ]
        return report
    raw = {
        "targetPct": 90 if strategy == "straddle" else DEFAULT_TARGET_PCT,
        "entrySlippagePct": DEFAULT_SLIPPAGE_PCT, "exitSlippagePct": DEFAULT_SLIPPAGE_PCT,
        "exitCheckDelayMinutes": DEFAULT_EXIT_CHECK_DELAY, "entryDelayMinutes": 0,
    } | raw
    params = {
        "entry_delay_minutes": number(raw, "entryDelayMinutes", 0, MAX_EXIT_CHECK_DELAY, True),
        "exit_check_delay_minutes": number(raw, "exitCheckDelayMinutes", 0, MAX_EXIT_CHECK_DELAY, True),
        "entry_slippage_pct": number(raw, "entrySlippagePct", 0, 99.99),
        "exit_slippage_pct": number(raw, "exitSlippagePct", 0, 100000),
        "capital": number(raw, "capital", 1, 1_000_000_000_000),
        "stop_pct": number(raw, "stopPct", 0.01, 10000),
        "target_pct": number(raw, "targetPct", 0.01, 99.99),
    }
    lots = number(raw, "lots", 1, 10000, True)
    with duckdb.connect(config={"threads": 2}) as db:
        if strategy == "straddle":
            trades, summary = simulate_straddle(
                db, DATA, start, end, lots,
                entry_time=session_time(raw, "straddleEntryTime", DEFAULT_ENTRY_TIME),
                next_exit_time=session_time(raw, "straddleExitTime", DEFAULT_NEXT_EXIT_TIME),
                exit_mode=raw.get("straddleExitMode", "next_session"),
                **params,
            )
        elif strategy in ("single", "premium"):
            settings = SignalSettings(number(raw, "timeframe", 1, 375, True),
                                      number(raw, "emaPeriod", 1, 10000, True),
                                      number(raw, "smaPeriod", 1, 10000, True))
            reentry = raw.get("reentryOnStop", False)
            if type(reentry) is not bool:
                raise ValueError("Re-entry after stop must be enabled or disabled.")
            params.update(
                reentry_on_stop=reentry,
                strike_offset=number(raw, "strikeOffset", -100000, 100000, True) if "strikeOffset" in raw else None,
                option_type=raw.get("optionType", "CE"),
                ema_condition=raw.get("emaCondition", "below"),
            )
            add_after_drop = raw.get("addonEnabled", False)
            if type(add_after_drop) is not bool:
                raise ValueError("Add-on lots must be enabled or disabled.")
            if add_after_drop:
                inputs = {"addonLots": 5, "addonTriggerPct": 30, "addonStopPct": 40, "addonTargetPct": 80} | raw
                params.update(
                    addon_lots=number(inputs, "addonLots", 1, 10000, True),
                    addon_trigger_pct=number(inputs, "addonTriggerPct", 0.01, 99.99),
                    addon_stop_pct=number(inputs, "addonStopPct", 0.01, 10000),
                    addon_target_pct=number(inputs, "addonTargetPct", 0.01, 99.99),
                )
            enable_confirmation = raw.get("confirmationEnabled", False)
            if type(enable_confirmation) is not bool:
                raise ValueError("Timeframe confirmation must be enabled or disabled.")
            if enable_confirmation:
                params["confirmation_timeframe"] = number(
                    {"confirmationTimeframe": 60} | raw, "confirmationTimeframe", 1, 375, True
                )
            params["premium_mode"] = strategy == "premium"
            trades, summary = simulate(db, DATA, start, end, settings, lots, **params)
        else:
            raise ValueError("Choose the spot signal, option-premium signal or straddle strategy.")
    return {"summary": params | summary, "trades": trades}


def sensex_chart(query):
    params = parse_qs(query, strict_parsing=True, max_num_fields=4)
    if set(params) != {"date", "timeframe", "ema", "sma"} or any(
        len(value) != 1 for value in params.values()
    ):
        raise ValueError("Provide a chart date, timeframe, EMA, and SMA.")
    day = date.fromisoformat(params["date"][0])
    settings = SignalSettings(*(int(params[key][0]) for key in ("timeframe", "ema", "sma")))
    if max(settings.ema_period, settings.sma_period) > 10000:
        raise ValueError("Moving-average periods must be at most 10,000.")
    if not (DATA / "spot" / f"date={day}" / "candles.parquet").is_file():
        return {"candles": []}
    with duckdb.connect(config={"threads": 2}) as db:
        candles = build_signals(db, DATA, settings, day)
    return {"candles": [asdict(candle) for candle in candles if candle.start.date() == day]}


def option_prices(query):
    try:
        params = parse_qs(query, strict_parsing=True, max_num_fields=4)
        names = ("date", "expiry", "strike", "type")
        if set(params) != set(names) or any(len(params[name]) != 1 for name in names):
            raise ValueError
        day = date.fromisoformat(params["date"][0])
        expiry = date.fromisoformat(params["expiry"][0])
        strike = int(params["strike"][0])
        side = params["type"][0]
        if not 0 < strike <= 1_000_000_000 or side not in {"CE", "PE"}:
            raise ValueError
    except ValueError as error:
        raise ValueError("Enter a trading date, expiry date, positive whole-number strike, and CE or PE.") from error
    if day > expiry:
        raise ValueError("The trading date must be on or before expiry.")
    path = DATA / "options" / f"date={day}" / "candles.parquet"
    if not path.is_file():
        return {"ticker": None, "bars": [], "status": "no_trading_date"}
    with duckdb.connect(config={"threads": 2}) as db:
        rows = db.execute("""
            SELECT ticker, strftime(bar_timestamp, '%H:%M') AS minute,
                   open, high, low, close, volume, open_interest
            FROM read_parquet(?)
            WHERE expiry = ? AND strike = ? AND option_type = ?
            ORDER BY bar_timestamp, ticker
        """, [str(path), expiry, strike, side]).fetchall()
    columns = ("ticker", "minute", "open", "high", "low", "close", "volume", "open_interest")
    return {"ticker": rows[0][0] if rows else None,
            "bars": [dict(zip(columns, row)) for row in rows],
            "status": "ok" if rows else "no_contract"}



class Handler(BaseHTTPRequestHandler):
    def send_body(self, status, body, mime):
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status, value):
        self.send_body(status, json.dumps(value, default=str).encode("utf-8"), "application/json")

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path == "/api/sensex-chart":
            try:
                result = sensex_chart(query)
            except ValueError as error:
                return self.send_json(400, {"error": str(error)})
            except duckdb.Error as error:
                self.log_error("%s", error)
                return self.send_json(500, {"error": "The spot chart data could not be read."})
            return self.send_json(200, result)
        if path == "/api/option-prices":
            try:
                result = option_prices(query)
            except ValueError as error:
                return self.send_json(400, {"error": str(error)})
            except duckdb.Error as error:
                self.log_error("%s", error)
                return self.send_json(500, {"error": "The option prices could not be read."})
            return self.send_json(200, result)
        if self.path == "/api/coverage":
            try:
                start, end = coverage()
            except ValueError as error:
                self.send_json(503, {"error": str(error)})
                return
            self.send_json(200, {"start": start, "end": end, "lot_size": LOT_SIZE})
        elif self.path == "/" and (FRONTEND / "index.html").is_file():
            self.send_body(200, (FRONTEND / "index.html").read_bytes(), "text/html")
        elif match := BUNDLE_ASSET.fullmatch(self.path):
            asset = FRONTEND / self.path.lstrip("/")
            if not asset.is_file():
                return self.send_json(404, {"error": "Asset not found."})
            mime = "text/javascript" if match[1] == "js" else "text/css"
            self.send_body(200, asset.read_bytes(), mime)
        elif self.path in STATIC:
            filename, mime = STATIC[self.path]
            self.send_body(200, (ROOT / "ui" / filename).read_bytes(), mime)
        else:
            self.send_json(404, {"error": "Page not found."})

    def do_POST(self):
        if self.path != "/api/backtest":
            return self.send_json(404, {"error": "Page not found."})
        if self.headers.get_content_type() != "application/json":
            return self.send_json(415, {"error": "Expected JSON settings."})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 8192:
                raise ValueError("Invalid settings payload.")
            raw = json.loads(self.rfile.read(size))
            if not isinstance(raw, dict):
                raise ValueError("Expected a settings object.")
        except (TypeError, ValueError) as error:
            return self.send_json(400, {"error": str(error)})
        if not RUN_LOCK.acquire(blocking=False):
            return self.send_json(409, {"error": "A backtest is already running. Try again when it finishes."})
        try:
            result = run_backtest(raw)
        except (KeyError, TypeError, ValueError) as error:
            self.send_json(400, {"error": str(error)})
        except duckdb.Error as error:
            self.log_error("%s", error)
            self.send_json(500, {"error": "The market data could not be read. See the launcher window for details."})
        else:
            self.send_json(200, result)
        finally:
            RUN_LOCK.release()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--open", action="store_true", help="open the local app in the default browser")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        url = f"http://127.0.0.1:{server.server_port}"
        print(f"SENSEX Backtester is ready at {url}", flush=True)
        if args.open:
            threading.Timer(0.5, webbrowser.open, args=(url,)).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()

