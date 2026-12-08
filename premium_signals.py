"""Compute moving-average signals on each option contract independently."""
from collections import deque

from signal_engine import SESSION_OPEN


def premium_signals(db, data, settings, start, end, option_type, condition, *, include_non_matches=False):
    source = str(data / "options" / "*" / "candles.parquet")
    minutes = settings.timeframe
    cursor = db.execute("""
        WITH bars AS (
            SELECT ticker, bar_timestamp, close,
                   date::TIMESTAMP + INTERVAL '9 hours 15 minutes' AS session_open
            FROM read_parquet(?) WHERE date <= ? AND option_type = ?
              AND bar_timestamp::TIME >= ? AND bar_timestamp::TIME < TIME '15:30'
        ), aligned AS (
            SELECT *, session_open + INTERVAL '1 minute' *
                   ((date_diff('minute', session_open, bar_timestamp) // ?) * ?) AS bucket
            FROM bars
        )
        SELECT ticker, bucket + INTERVAL '1 minute' * ? AS completed,
               last(close ORDER BY bar_timestamp) AS premium
        FROM aligned GROUP BY ticker, bucket
        HAVING count(DISTINCT bar_timestamp) = ?
           AND completed::TIME <= TIME '15:30'
        ORDER BY ticker, completed
    """, [source, end, option_type, SESSION_OPEN, minutes, minutes, minutes, minutes])
    matches = {}
    ticker = None
    alpha = 2 / (settings.ema_period + 1)
    ema_period, sma_period = settings.ema_period, settings.sma_period
    while batch := cursor.fetchmany(20000):
        for contract, completed, premium in batch:
            if ticker != contract:
                ticker = contract
                candles = deque()
                ema = None
                seed = rolling = 0.0
                count = 0
            count += 1
            if count <= ema_period:
                seed += premium
                if count == ema_period:
                    ema = seed / ema_period
            else:
                ema += alpha * (premium - ema)
            candles.append(premium)
            rolling += premium
            if len(candles) > sma_period:
                rolling -= candles.popleft()
            if ema is None or len(candles) < sma_period or completed.date() < start:
                continue
            sma = rolling / sma_period
            match = ema > sma if condition == "above" else ema < sma
            if include_non_matches:
                matches.setdefault(completed, {})[contract] = match
            elif match:
                matches.setdefault(completed, set()).add(contract)
    return matches
