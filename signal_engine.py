"""Build completed, session-aligned SENSEX spot candles and MA signals."""
import argparse
import csv
from dataclasses import asdict, dataclass
from datetime import date, datetime, time, timedelta
from pathlib import Path

import duckdb


SESSION_OPEN = time(9, 15)
SESSION_END = time(15, 30)


def positive_int(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


@dataclass(frozen=True)
class SignalSettings:
    timeframe: int = 15
    ema_period: int = 9
    sma_period: int = 26

    def __post_init__(self):
        if not 1 <= self.timeframe <= 375:
            raise ValueError("timeframe must be between 1 and 375 minutes")
        if self.ema_period < 1 or self.sma_period < 1:
            raise ValueError("moving-average periods must be positive")


@dataclass(frozen=True)
class CandleSignal:
    start: datetime
    completed_at: datetime
    open: float
    high: float
    low: float
    close: float
    ema: float | None
    sma: float | None
    bearish: bool | None


def build_signals(db, data: Path, settings: SignalSettings, end: date):
    """Read all available history through end so earlier bars warm the indicators."""
    candles = db.execute("""
        WITH spot AS (
            SELECT bar_timestamp, open, high, low, close,
                   date::TIMESTAMP + INTERVAL '9 hours 15 minutes' AS session_open
            FROM read_parquet(?)
            WHERE date <= ? AND bar_timestamp::TIME >= TIME '09:15'
              AND bar_timestamp::TIME < TIME '15:30'
        ), aligned AS (
            SELECT *, session_open + INTERVAL '1 minute' *
                ((date_diff('minute', session_open, bar_timestamp) // ?) * ?) AS bucket
            FROM spot
        )
        SELECT bucket, bucket + INTERVAL '1 minute' * ? AS completed_at,
               first(open ORDER BY bar_timestamp), max(high), min(low),
               last(close ORDER BY bar_timestamp)
        FROM aligned
        GROUP BY bucket
        HAVING count(DISTINCT bar_timestamp) = ?
           AND completed_at::TIME <= TIME '15:30'
        ORDER BY bucket
    """, [str(data / "spot" / "*" / "candles.parquet"), end,
          settings.timeframe, settings.timeframe, settings.timeframe,
          settings.timeframe]).fetchall()

    alpha = 2 / (settings.ema_period + 1)
    closes = []
    ema = None
    result = []
    for start, completed_at, opening, high, low, close in candles:
        closes.append(close)
        if len(closes) == settings.ema_period:
            ema = sum(closes[-settings.ema_period:]) / settings.ema_period
        elif ema is not None:
            ema += alpha * (close - ema)
        sma = None
        if len(closes) >= settings.sma_period:
            sma = sum(closes[-settings.sma_period:]) / settings.sma_period
        bearish = None if ema is None or sma is None else ema < sma
        result.append(CandleSignal(start, completed_at, opening, high, low, close,
                                   ema, sma, bearish))
    return result


def add_signal_arguments(parser):
    parser.add_argument("--timeframe", type=positive_int, default=15,
                        help="signal candle length in minutes")
    parser.add_argument("--ema-period", type=positive_int, default=SignalSettings.ema_period)
    parser.add_argument("--sma-period", type=positive_int, default=SignalSettings.sma_period)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_signal_arguments(parser)
    parser.add_argument("--data", type=Path, default=Path("work/sensex-parquet"))
    parser.add_argument("--start", type=date.fromisoformat, default=date(2023, 12, 4))
    parser.add_argument("--end", type=date.fromisoformat, default=date(2026, 12, 3))
    parser.add_argument("--output", type=Path, default=Path("work/spot-signals.csv"))
    args = parser.parse_args()
    try:
        settings = SignalSettings(args.timeframe, args.ema_period, args.sma_period)
        if args.start > args.end:
            raise ValueError("start must be on or before end")
    except ValueError as exc:
        parser.error(str(exc))
    with duckdb.connect() as db:
        signals = [row for row in build_signals(db, args.data, settings, args.end)
                   if row.start.date() >= args.start]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, fieldnames=CandleSignal.__dataclass_fields__)
        writer.writeheader()
        writer.writerows(map(asdict, signals))
    print(f"Wrote {len(signals):,} complete candles, "
          f"{sum(row.bearish is True for row in signals):,} bearish, to {args.output}")


if __name__ == "__main__":
    main()

