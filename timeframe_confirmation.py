"""Evaluate session-aligned secondary candles as of each primary close."""
from collections import deque


def timeframe_confirmations(db, data, settings, primary, start, end, condition,
                            option_type=None):
    source = "options" if option_type else "spot"
    symbol = "ticker" if option_type else "'spot'"
    option_filter = "AND option_type = ?" if option_type else ""
    args = [settings.timeframe, primary, start,
            str(data / source / "*" / "candles.parquet"), end]
    if option_type:
        args.append(option_type)
    cursor = db.execute(f"""
        WITH config AS (
            SELECT ?::INTEGER AS secondary, ?::INTEGER AS primary_minutes,
                   ?::DATE AS test_start, 375 AS session_minutes
        ), bars AS (
            SELECT {symbol} AS symbol, date, bar_timestamp, close, config.*,
                   date_diff('minute', date::TIMESTAMP + INTERVAL '9 hours 15 minutes',
                             bar_timestamp) AS minute_index
            FROM read_parquet(?), config
            WHERE date <= ? AND bar_timestamp::TIME >= TIME '09:15'
              AND bar_timestamp::TIME < TIME '15:30' {option_filter}
        ), buckets AS (
            SELECT *, minute_index // secondary * secondary AS bucket FROM bars
        ), candle_ends AS (
            SELECT *, least(bucket + secondary, session_minutes) AS candle_end
            FROM buckets
        ), checkpoints AS (
            SELECT *, CASE WHEN date < test_start THEN candle_end
                ELSE least(candle_end,
                           (minute_index // primary_minutes + 1) * primary_minutes)
                END AS checkpoint
            FROM candle_ends
        )
        SELECT symbol, date, bucket, checkpoint, checkpoint = candle_end AS finished,
               date::TIMESTAMP + INTERVAL '9 hours 15 minutes'
                   + checkpoint * INTERVAL '1 minute' AS as_of,
               count(DISTINCT bar_timestamp), last(close ORDER BY bar_timestamp)::DOUBLE
        FROM checkpoints
        GROUP BY symbol, date, bucket, checkpoint, candle_end
        ORDER BY symbol, date, bucket, checkpoint
    """, args)
    ema_period, sma_period = settings.ema_period, settings.sma_period
    alpha = 2 / (ema_period + 1)
    matches = {}
    symbol = None
    candle = None
    while batch := cursor.fetchmany(20000):
        for ticker, day, bucket, checkpoint, finished, as_of, count, close in batch:
            if ticker != symbol:
                symbol = ticker
                candle = None
                ema = None
                ema_seed = []
                sma_history = deque(maxlen=sma_period - 1)
            if candle != (day, bucket):
                candle = (day, bucket)
                minute_count = 0
            minute_count += count
            elapsed = checkpoint - bucket
            if minute_count != elapsed or close is None:
                continue
            # Each snapshot replaces the provisional close. Only a finished
            # secondary candle advances the moving-average history.
            provisional = None
            if ema is not None:
                provisional = ema + alpha * (close - ema)
            elif len(ema_seed) + 1 == ema_period:
                provisional = (sum(ema_seed) + close) / ema_period
            if (day >= start and checkpoint % primary == 0
                    and provisional is not None and len(sma_history) + 1 == sma_period):
                sma = (sum(sma_history) + close) / sma_period
                agrees = provisional > sma if condition == "above" else provisional < sma
                if agrees:
                    matches.setdefault(as_of, set()).add(ticker)
            if finished:
                if provisional is None:
                    ema_seed.append(close)
                ema = provisional
                sma_history.append(close)
    return matches
