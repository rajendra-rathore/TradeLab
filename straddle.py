"""Historical ATM short straddle with independent exits for each leg."""

from datetime import date, datetime, time, timedelta

from backtest import LOT_SIZE, MINUTE, Position, entry_delay_comparison, exit_for_bar
from signal_engine import SESSION_OPEN


DEFAULT_ENTRY_TIME = time(12, 15)
DEFAULT_NEXT_EXIT_TIME = time(12, 10)
SESSION_CUTOFF = time(15, 15)


def choose_pair(db, path, now, fill_at, spot, next_day):
    return db.execute("""
        SELECT expiry, strike,
               max(ticker) FILTER (WHERE option_type = 'CE') AS call_ticker,
               max(ticker) FILTER (WHERE option_type = 'PE') AS put_ticker,
               max(open) FILTER (WHERE option_type = 'CE' AND bar_timestamp = ?) AS call_open,
               max(open) FILTER (WHERE option_type = 'PE' AND bar_timestamp = ?) AS put_open,
               max(open) FILTER (WHERE option_type = 'CE' AND bar_timestamp = ?) AS call_signal,
               max(open) FILTER (WHERE option_type = 'PE' AND bar_timestamp = ?) AS put_signal
        FROM read_parquet(?)
        WHERE bar_timestamp BETWEEN ? AND ? AND expiry >= ?
          AND option_type IN ('CE', 'PE')
        GROUP BY expiry, strike
        HAVING count(DISTINCT option_type) FILTER (WHERE bar_timestamp <= ?) = 2
        ORDER BY expiry, abs(strike - ?), strike
        LIMIT 1
    """, [fill_at, fill_at, now, now, str(path), datetime.combine(now.date(), SESSION_OPEN),
          fill_at, next_day, now, spot]).fetchone()


def simulate_straddle(db, data, start, end, lots, *, capital, stop_pct, target_pct,
                      entry_slippage_pct, exit_slippage_pct, exit_check_delay_minutes,
                      entry_time=DEFAULT_ENTRY_TIME, next_exit_time=DEFAULT_NEXT_EXIT_TIME, entry_delay_minutes=0,
                      exit_mode="next_session"):
    if exit_mode not in ("next_session", "expiry"):
        raise ValueError("Choose a next-session or expiry-day straddle exit.")
    hold_to_expiry = exit_mode == "expiry"
    spot_time = (datetime.combine(date.min, entry_time) - MINUTE).time() if entry_time > SESSION_OPEN else SESSION_OPEN
    spots = db.execute("""
        SELECT date, max(CASE WHEN ? THEN open ELSE close END)
            FILTER (WHERE bar_timestamp::TIME = ?)
        FROM read_parquet(?) WHERE date BETWEEN ? AND ?
        GROUP BY date ORDER BY date
    """, [entry_time == SESSION_OPEN, spot_time, str(data / "spot" / "*" / "candles.parquet"), start, end]).fetchall()
    first_check = (datetime.combine(date.min, SESSION_OPEN) + exit_check_delay_minutes * MINUTE).time()
    trades = []
    setups = missing_pair = missing_spot = price_proxies = delayed_cutoff = blocked_open = 0
    busy_until = datetime.min
    open_legs = []

    paths = {
        day: data / "options" / f"date={day}" / "candles.parquet" for day, _ in spots
    }
    for index, (day, spot) in enumerate(spots):
        next_day = spots[index + 1][0] if index + 1 < len(spots) else None
        if not hold_to_expiry and next_day is None:
            break
        signal_at = datetime.combine(day, entry_time)
        if signal_at <= busy_until:
            blocked_open += 1
            continue
        if spot is None:
            missing_spot += 1
            continue
        now = signal_at + entry_delay_minutes * MINUTE
        if now > datetime.combine(day, SESSION_CUTOFF):
            delayed_cutoff += 1
            continue
        today_path = paths[day]
        if not today_path.is_file() or (not hold_to_expiry and not paths[next_day].is_file()):
            missing_pair += 1
            continue
        minimum_expiry = day if hold_to_expiry else next_day
        if hold_to_expiry and now.time() == SESSION_CUTOFF:
            minimum_expiry = day + timedelta(days=1)
        pair = choose_pair(db, today_path, signal_at, now, spot, minimum_expiry)
        if pair is None or any(price is None or price <= 0 for price in pair[4:6]):
            missing_pair += 1
            continue
        expiry, strike, call, put, call_open, put_open, call_signal, put_signal = pair
        deadline = (datetime.combine(expiry, SESSION_CUTOFF) if hold_to_expiry
                    else datetime.combine(next_day, next_exit_time))
        exit_reason = "expiry" if hold_to_expiry else "scheduled"
        trade_start = len(trades)
        setups += 1
        active = {}
        for side, ticker, quote, signal_quote in (
            ("CE", call, call_open, call_signal), ("PE", put, put_open, put_signal)
        ):
            premium = quote * (1 - entry_slippage_pct / 100)
            active[ticker] = (side, Position(
                ticker, expiry, strike, now, premium, spot, signal_at,
                premium * (1 + stop_pct / 100), premium * (1 - target_pct / 100),
                quote, last_completed=now, requested_strike=strike, entry_reference_premium=quote,
                signal_premium=signal_quote if signal_quote and signal_quote > 0 else None,
            ))

        holding_paths = [
            str(path) for session, path in paths.items()
            if day <= session <= deadline.date() and path.is_file()
        ]
        bars = db.execute("""
            SELECT bar_timestamp, ticker, open, high, low, close
            FROM read_parquet(?)
            WHERE ticker IN (?, ?) AND bar_timestamp BETWEEN ? AND ?
              AND bar_timestamp::TIME BETWEEN ? AND ?
            ORDER BY bar_timestamp, ticker
        """, [holding_paths, call, put, now, deadline, SESSION_OPEN, SESSION_CUTOFF]).fetchall()

        def close_leg(ticker, when, quote_time, reference, reason):
            side, position = active.pop(ticker)
            fill = reference * (1 + exit_slippage_pct / 100)
            points = position.entry_premium - fill
            entry_points = position.entry_reference_premium - position.entry_premium
            exit_points = fill - reference
            trades.append({
                "entry_time": now, "exit_minute": when, "exit_quote_time": quote_time,
                "signal_time": signal_at, "ticker": ticker, "option_type": side, "expiry": expiry,
                "strike": strike, "requested_strike": strike, "unpriced_strikes": (),
                "spot_at_entry": spot, "entry_reference_premium": position.entry_reference_premium,
                **entry_delay_comparison(position),
                "entry_premium": position.entry_premium, "exit_reference_premium": reference,
                "exit_premium": fill, "entry_slippage_pct": entry_slippage_pct,
                "exit_slippage_pct": exit_slippage_pct, "entry_slippage_points": entry_points,
                "exit_slippage_points": exit_points, "stop": position.stop, "target": position.target,
                "exit_reason": reason, "lots": lots, "lot_size": LOT_SIZE, "pnl_points": points,
                "gross_pnl_inr": points * lots * LOT_SIZE,
                "slippage_cost_inr": (entry_points + exit_points) * lots * LOT_SIZE,
            })

        for minute, ticker, opening, high, low, close in bars:
            if ticker not in active:
                continue
            _, position = active[ticker]
            at_cutoff = minute == deadline or minute.time() == SESSION_CUTOFF
            trigger = (
                exit_for_bar(position, (opening, high, low, close), at_cutoff)
                if minute.time() >= first_check else None
            )
            if trigger:
                reference, reason = trigger
                close_leg(ticker, minute, minute, reference, reason)
            elif minute == deadline:
                close_leg(ticker, minute, minute, opening, exit_reason)
            else:
                position.last_close = opening if at_cutoff else close
                position.last_completed = minute if at_cutoff else minute + MINUTE

        if deadline.date() <= end:
            for ticker, (_, position) in list(active.items()):
                price_proxies += 1
                close_leg(ticker, deadline, position.last_completed,
                          position.last_close, exit_reason + "_last_observed_proxy")
        if active:
            open_legs.extend(active)
            busy_until = datetime.max
        else:
            busy_until = max(trade["exit_minute"] for trade in trades[trade_start:])

    equity = peak = capital
    drawdown = 0
    trades.sort(key=lambda trade: (trade["exit_minute"], trade["ticker"]))
    for trade in trades:
        equity += trade["gross_pnl_inr"]
        peak = max(peak, equity)
        drawdown = max(drawdown, peak - equity)
        trade["realized_equity_inr"] = equity
    summary = {
        "strategy": "straddle", "start": start, "end": end, "lots": lots, "lot_size": LOT_SIZE,
        "initial_capital_inr": capital, "closed_trades": len(trades), "straddles_entered": setups, "trading_days": len(spots),
        "entry_time_ist": entry_time.strftime("%H:%M"), "next_exit_time_ist": next_exit_time.strftime("%H:%M"),
        "exit_mode": exit_mode, "straddles_blocked_open": blocked_open, "open_legs": open_legs,
        "straddles_missing_pair": missing_pair, "straddles_missing_spot": missing_spot,
        "entry_delay_minutes": entry_delay_minutes, "straddles_delay_beyond_cutoff": delayed_cutoff,
        "scheduled_proxy_exits": price_proxies if not hold_to_expiry else 0,
        "expiry_proxy_exits": price_proxies if hold_to_expiry else 0, "exit_check_start_ist": first_check.strftime("%H:%M"),
        "winning_trades": sum(trade["gross_pnl_inr"] > 0 for trade in trades),
        "gross_realized_pnl_inr": round(equity - capital, 2),
        "max_realized_drawdown_inr": round(drawdown, 2),
        "entry_slippage_pct": entry_slippage_pct, "exit_slippage_pct": exit_slippage_pct,
        "slippage_cost_inr": round(sum(t["slippage_cost_inr"] for t in trades), 2),
    }
    return trades, summary

