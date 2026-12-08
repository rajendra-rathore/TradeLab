"""Run a historical short-call simulation using SENSEX minute Parquet data."""
import argparse
from collections import Counter, defaultdict
import csv
from dataclasses import asdict, dataclass, replace
from datetime import date, datetime, time, timedelta
import json
import math
from pathlib import Path

import duckdb

from premium_signals import premium_signals
from signal_engine import SESSION_OPEN, SignalSettings, add_signal_arguments, build_signals, positive_int


FIRST_ENTRY = time(9, 45)
DEFAULT_EXIT_CHECK_DELAY = 2
CUTOFF = time(15, 15)
MINUTE = timedelta(minutes=1)
MAX_EXIT_CHECK_DELAY = (datetime.combine(date.min, CUTOFF)
                        - datetime.combine(date.min, SESSION_OPEN)) // MINUTE
CAPITAL = 5_000_000
LOT_SIZE = 20
DEFAULT_SLIPPAGE_PCT = 0.8
DEFAULT_TARGET_PCT = 80


@dataclass
class Position:
    ticker: str
    expiry: date
    strike: int
    entry_time: datetime
    entry_premium: float
    spot: float | None
    signal_time: datetime
    stop: float
    target: float
    last_close: float
    last_completed: datetime | None = None
    requested_strike: int | None = None
    unpriced_strikes: tuple[int, ...] = ()
    entry_reference_premium: float | None = None
    reentry_from: datetime | None = None


def exit_for_bar(position, bar, cutoff):
    opening, high, low, _ = bar
    if opening >= position.stop:
        return opening, "stop_open"
    if opening <= position.target:
        return position.target, "target_open"
    if not cutoff and high >= position.stop:
        return position.stop, "stop"
    if not cutoff and low <= position.target:
        return position.target, "target"
    return None


def select_option(chain, bars, spot, strike_offset, day, at_cutoff, *, lock_only=False):
    """Try ATM plus offset, then walk observed strikes toward ATM."""
    listed = [(expiry, strike, ticker) for ticker, (expiry, strike) in chain.items()
              if expiry > day or not at_cutoff]
    if not listed:
        return "no_eligible_contract", None
    expiry = min(row[0] for row in listed)
    strikes = {strike: ticker for listed_expiry, strike, ticker in listed if listed_expiry == expiry}
    atm = min(strikes, key=lambda strike: (abs(strike - spot), strike))
    requested = atm + strike_offset
    if lock_only:
        ticker = strikes.get(requested)
        return ("queued", (ticker, expiry, requested)) if ticker else ("no_eligible_contract", None)
    low, high = sorted((requested, atm))
    candidates = sorted((strike for strike in strikes if low <= strike <= high),
                        reverse=strike_offset > 0)
    unpriced = [requested] if requested not in strikes else []
    for strike in candidates:
        ticker = strikes[strike]
        bar = bars.get(ticker)
        if bar is not None and bar[2] > 0:
            outcome = "entered" if strike == requested else "entered_fallback"
            return outcome, (ticker, expiry, requested, strike, bar[2], tuple(unpriced))
        unpriced.append(strike)
    return "missing_option_price", None


def matches_signal(signal, ema_condition):
    if signal.ema is None or signal.sma is None:
        return False
    return signal.ema > signal.sma if ema_condition == "above" else signal.ema < signal.sma


def validate_slippage(entry_pct, exit_pct):
    if not math.isfinite(entry_pct) or not 0 <= entry_pct < 100:
        raise ValueError("Entry slippage must be at least 0% and below 100%.")
    if not math.isfinite(exit_pct) or exit_pct < 0:
        raise ValueError("Exit slippage must be a finite, nonnegative percentage.")


def reentry_touched(position, bar, at_cutoff):
    if not bar:
        return False
    _, _, opening, high, low, _ = bar
    price = position.entry_reference_premium
    return opening == price if at_cutoff else low <= price <= high



def open_position(fill, when, spot, signal_time, entry_rate, stop_pct, target_pct):
    ticker, expiry, original, strike, reference, unpriced = fill
    premium = reference - reference * entry_rate
    return Position(
        ticker, expiry, strike, when, premium, spot, signal_time,
        premium * (1 + stop_pct / 100), premium * (1 - target_pct / 100),
        reference, requested_strike=original, unpriced_strikes=unpriced,
        entry_reference_premium=reference,
    )



def simulate(db, data, start, end, settings, lots, *, capital=CAPITAL,
             strike_offset=None, stop_pct=40, target_pct=DEFAULT_TARGET_PCT, option_type="CE", ema_condition="below",
             entry_slippage_pct=DEFAULT_SLIPPAGE_PCT, exit_slippage_pct=DEFAULT_SLIPPAGE_PCT,
             exit_check_delay_minutes=DEFAULT_EXIT_CHECK_DELAY, premium_mode=False, reentry_on_stop=False,
             entry_delay_minutes=0):
    if type(entry_delay_minutes) is not int or not 0 <= entry_delay_minutes <= MAX_EXIT_CHECK_DELAY:
        raise ValueError(f"Entry delay must be a whole number from 0 to {MAX_EXIT_CHECK_DELAY} minutes.")
    if type(exit_check_delay_minutes) is not int or not 0 <= exit_check_delay_minutes <= MAX_EXIT_CHECK_DELAY:
        raise ValueError(f"Stop/target delay must be a whole number from 0 to {MAX_EXIT_CHECK_DELAY} minutes.")
    first_check = (datetime.combine(date.min, SESSION_OPEN) + exit_check_delay_minutes * MINUTE).time()
    validate_slippage(entry_slippage_pct, exit_slippage_pct)
    if option_type not in ("CE", "PE") or ema_condition not in ("above", "below"):
        raise ValueError("Choose CE or PE and EMA above or below SMA.")
    if strike_offset is None:
        strike_offset = 500 if option_type == "PE" else -500
    if type(strike_offset) is not int:
        raise ValueError("Strike offset must be a signed whole number.")
    entry_rate = entry_slippage_pct / 100
    exit_rate = exit_slippage_pct / 100
    option_signals = premium_signals(db, data, settings, start, end, option_type, ema_condition) if premium_mode else {}
    signals = defaultdict(dict)
    for signal in (() if premium_mode else build_signals(db, data, settings, end)):
        if matches_signal(signal, ema_condition):
            signals[signal.start.date()][signal.completed_at] = signal
    spot_days = defaultdict(dict)
    for ts, close in db.execute("""
        SELECT bar_timestamp, close FROM read_parquet(?)
        WHERE date BETWEEN ? AND ?
    """, [str(data / "spot" / "*" / "candles.parquet"), start, end]).fetchall():
        spot_days[ts.date()][ts] = close

    signals_generated = sum(
        len(candles) for day, candles in signals.items() if start <= day <= end
    )
    signal_outcomes = Counter()
    entries_taken = 0
    trades = []
    position = None
    pending_reentry = None
    reentries_taken = 0
    missing_active_minutes = 0
    for day, spot in sorted(spot_days.items()):
        if pending_reentry and pending_reentry.expiry < day:
            pending_reentry = None
        day_signals = signals[day]
        if not premium_mode and position is None and pending_reentry is None and not any(s.completed_at.time() <= CUTOFF
                                       for s in day_signals.values()):
            continue
        path = data / "options" / f"date={day}" / "candles.parquet"
        option_minutes = defaultdict(dict)
        for ts, ticker, expiry, strike, opening, high, low, close in db.execute("""
            SELECT bar_timestamp, ticker, expiry, strike, open, high, low, close
            FROM read_parquet(?) WHERE option_type = ?
              AND bar_timestamp::TIME BETWEEN TIME '09:15' AND TIME '15:15'
        """, [str(path), option_type]).fetchall():
            option_minutes[ts][ticker] = (expiry, strike, opening, high, low, close)

        first = datetime.combine(day, SESSION_OPEN)
        cutoff = datetime.combine(day, CUTOFF)
        chain = {}
        entered_today = False
        pending_entry = None
        for offset in range(MAX_EXIT_CHECK_DELAY + 1):
            now = first + offset * MINUTE
            clock = now.time()
            bars = option_minutes.get(now, {})
            chain.update({ticker: row[:2] for ticker, row in bars.items()})
            completed_signal = day_signals.get(now)
            premium_contract = None
            previous_spot = spot.get(now - MINUTE)
            if premium_mode and now in option_signals and previous_spot is not None:
                _, premium_contract = select_option(chain, bars, previous_spot, strike_offset,
                                                    day, now == cutoff, lock_only=True)
                if premium_contract and premium_contract[0] not in option_signals[now]:
                    premium_contract = None
                if premium_contract:
                    signals_generated += 1
            is_entry_signal = bool((completed_signal or premium_contract)
                                   and FIRST_ENTRY <= clock <= CUTOFF)
            reentered_this_minute = False
            if pending_reentry and FIRST_ENTRY <= clock <= CUTOFF:
                if day == pending_reentry.expiry and now == cutoff:
                    pending_reentry = None
                elif reentry_touched(pending_reentry, bars.get(pending_reentry.ticker), now == cutoff):
                    position = replace(
                        pending_reentry, entry_time=now, spot=previous_spot,
                        last_close=pending_reentry.entry_reference_premium, last_completed=None,
                        requested_strike=pending_reentry.strike, unpriced_strikes=(),
                        reentry_from=pending_reentry.entry_time,
                    )
                    pending_reentry = None
                    reentered_this_minute = True
                    entered_today = True
                    entries_taken += 1
                    reentries_taken += 1
            if pending_entry and pending_entry[0] == now:
                _, (ticker, expiry, strike), signal_time, signal_spot = pending_entry
                pending_entry = None
                bar = bars.get(ticker)
                if bar and bar[2] > 0:
                    fill = ticker, expiry, strike, strike, bar[2], ()
                    position = open_position(fill, now, signal_spot, signal_time, entry_rate, stop_pct, target_pct)
                    entered_today = True
                    entries_taken += 1
                    signal_outcomes["entered"] += 1
                else:
                    signal_outcomes["missing_option_price"] += 1
            outcome = None
            if is_entry_signal:
                if position is not None:
                    outcome = "position_open"
                elif pending_reentry is not None:
                    outcome = "waiting_for_reentry"
                elif pending_entry is not None:
                    outcome = "waiting_for_delayed_entry"
                elif entered_today:
                    outcome = "daily_limit"
                else:
                    outcome = "no_spot_price"
            if is_entry_signal and outcome == "no_spot_price":
                previous_spot = spot.get(now - MINUTE)
                if previous_spot is not None:
                    if entry_delay_minutes:
                        due = now + entry_delay_minutes * MINUTE
                        if due > cutoff:
                            outcome = "delay_beyond_cutoff"
                        elif premium_contract:
                            if due == cutoff and premium_contract[1] == day:
                                outcome = "delay_beyond_cutoff"
                            else:
                                pending_entry = due, premium_contract, now, previous_spot
                                outcome = "queued"
                        else:
                            outcome, contract = select_option(chain, bars, previous_spot,
                                                              strike_offset, day, False, lock_only=True)
                            if contract and due == cutoff and contract[1] == day:
                                outcome = "delay_beyond_cutoff"
                            elif contract:
                                pending_entry = due, contract, now, previous_spot
                        fill = None
                    elif premium_contract:
                        ticker, expiry, strike = premium_contract
                        bar = bars.get(ticker)
                        outcome, fill = ("entered", (ticker, expiry, strike, strike, bar[2], ())) if bar and bar[2] > 0 else ("missing_option_price", None)
                    else:
                        outcome, fill = select_option(chain, bars, previous_spot,
                                                strike_offset, day, now == cutoff)
                    if fill is not None:
                        position = open_position(fill, now, previous_spot, now, entry_rate, stop_pct, target_pct)
                        entered_today = True
                        entries_taken += 1
            if is_entry_signal and outcome != "queued":
                signal_outcomes[outcome] += 1
            if position is None or clock < first_check or reentered_this_minute:
                continue

            row = bars.get(position.ticker)
            exit_result = None
            quote_time = now
            if row:
                exit_result = exit_for_bar(position, row[2:], now == cutoff)
                if now < cutoff:
                    position.last_close = row[-1]
                    position.last_completed = now + MINUTE
            else:
                missing_active_minutes += 1
            if exit_result is None and now == cutoff and day >= position.expiry:
                if row:
                    exit_result = row[2], "expiry"
                else:
                    exit_result = position.last_close, "expiry_last_observed_proxy"
                    quote_time = position.last_completed or position.entry_time
            if exit_result:
                reference, reason = exit_result
                entry_points = position.entry_reference_premium * entry_rate
                exit_points = reference * exit_rate
                premium = reference + exit_points
                points = position.entry_premium - premium
                trades.append({
                    "entry_time": position.entry_time, "exit_minute": now,
                    "reentry_from": position.reentry_from,
                    "exit_quote_time": quote_time, "signal_time": position.signal_time,
                    "ticker": position.ticker, "option_type": option_type, "expiry": position.expiry,
                    "strike": position.strike, "requested_strike": position.requested_strike,
                    "unpriced_strikes": position.unpriced_strikes, "spot_at_entry": position.spot,
                    "entry_reference_premium": position.entry_reference_premium,
                    "entry_premium": position.entry_premium,
                    "exit_reference_premium": reference, "exit_premium": premium,
                    "entry_slippage_pct": entry_slippage_pct, "exit_slippage_pct": exit_slippage_pct,
                    "entry_slippage_points": entry_points, "exit_slippage_points": exit_points,
                    "slippage_cost_inr": (entry_points + exit_points) * lots * LOT_SIZE,
                    "stop": position.stop, "target": position.target,
                    "exit_reason": reason, "lots": lots, "lot_size": LOT_SIZE,
                    "pnl_points": points, "gross_pnl_inr": points * lots * LOT_SIZE,
                })
                if (reentry_on_stop and reason in ("stop", "stop_open")
                        and position.reentry_from is None and (day < position.expiry or now < cutoff)):
                    pending_reentry = position
                position = None

    equity = peak = capital
    drawdown = 0.0
    for trade in trades:
        equity += trade["gross_pnl_inr"]
        peak = max(peak, equity)
        drawdown = max(drawdown, peak - equity)
        trade["realized_equity_inr"] = equity
    summary = {
        "settings": asdict(settings), "start": start, "end": end, "lots": lots, "lot_size": LOT_SIZE,
        "initial_capital_inr": capital, "closed_trades": len(trades),
        "entry_slippage_pct": entry_slippage_pct, "exit_slippage_pct": exit_slippage_pct,
        "slippage_cost_inr": round(sum(t["slippage_cost_inr"] for t in trades), 2),
        "exit_check_delay_minutes": exit_check_delay_minutes,
        "exit_check_start_ist": first_check.strftime("%H:%M"),
        "signals_generated": signals_generated, "option_type": option_type,
        "ema_condition": ema_condition, "strike_offset": strike_offset,
        "entry_window_signals": sum(signal_outcomes.values()),
        "entries_taken": entries_taken,
        "entries_at_signal": entries_taken - reentries_taken if not entry_delay_minutes else 0,
        "entries_after_delay": entries_taken - reentries_taken if entry_delay_minutes else 0,
        "entry_delay_minutes": entry_delay_minutes,
        "reentries_taken": reentries_taken, "reentry_on_stop": reentry_on_stop,
        "entries_at_requested_strike": signal_outcomes["entered"],
        "entries_using_fallback": signal_outcomes["entered_fallback"],
        "signals_missing_option_price": signal_outcomes["missing_option_price"],
        "signal_outcomes": {key: signal_outcomes[key] for key in (
            "entered", "entered_fallback", "missing_option_price", "position_open", "daily_limit",
            "no_spot_price", "no_eligible_contract", "waiting_for_reentry",
            "waiting_for_delayed_entry", "delay_beyond_cutoff",
        )},
        "winning_trades": sum(t["gross_pnl_inr"] > 0 for t in trades),
        "gross_realized_pnl_inr": round(equity - capital, 2),
        "max_realized_drawdown_inr": round(drawdown, 2),
        "expiry_proxy_exits": sum(t["exit_reason"] == "expiry_last_observed_proxy" for t in trades),
        "minutes_missing_selected_entry_quote": signal_outcomes["missing_option_price"] + signal_outcomes["entered_fallback"],
        "minutes_missing_active_quote": missing_active_minutes,
        "open_position": asdict(position) if position else None,
        "pending_reentry": pending_reentry.ticker if pending_reentry else None,
    }
    if premium_mode:
        summary["strategy"] = "premium"
    return trades, summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_signal_arguments(parser)
    parser.add_argument("--data", type=Path, default=Path("work/sensex-parquet"))
    parser.add_argument("--start", type=date.fromisoformat, default=date(2023, 12, 4))
    parser.add_argument("--end", type=date.fromisoformat, default=date(2026, 12, 3))
    parser.add_argument("--option-type", choices=("CE", "PE"), default="CE")
    parser.add_argument("--ema-condition", choices=("above", "below"), default="below")
    parser.add_argument("--strike-offset", type=int, help="signed point offset from ATM (default: CE -500, PE +500)")
    parser.add_argument("--lots", type=positive_int, default=30)
    parser.add_argument("--output", type=Path, default=Path("work/backtest"))
    parser.add_argument("--entry-slippage-pct", type=float, default=DEFAULT_SLIPPAGE_PCT, help="percent subtracted from the sell price")
    parser.add_argument("--exit-slippage-pct", type=float, default=DEFAULT_SLIPPAGE_PCT, help="percent added to the buyback price")
    parser.add_argument("--exit-check-delay-minutes", type=int, default=DEFAULT_EXIT_CHECK_DELAY,
                        choices=range(MAX_EXIT_CHECK_DELAY + 1), metavar="0-360",
                        help="minutes after 09:15 IST before checking stops and targets")
    parser.add_argument("--reenter-after-stop", action="store_true",
                        help="allow one re-entry at the original reference premium after a stop")
    args = parser.parse_args()
    try:
        settings = SignalSettings(args.timeframe, args.ema_period, args.sma_period)
        validate_slippage(args.entry_slippage_pct, args.exit_slippage_pct)
        if args.start > args.end:
            raise ValueError("start must be on or before end")
    except ValueError as exc:
        parser.error(str(exc))
    with duckdb.connect(config={"threads": 2}) as db:
        trades, summary = simulate(
            db, args.data, args.start, args.end, settings, args.lots,
            entry_slippage_pct=args.entry_slippage_pct, exit_slippage_pct=args.exit_slippage_pct,
            option_type=args.option_type, ema_condition=args.ema_condition, strike_offset=args.strike_offset,
            exit_check_delay_minutes=args.exit_check_delay_minutes, reentry_on_stop=args.reenter_after_stop,
        )
    args.output.mkdir(parents=True, exist_ok=True)
    output = json.dumps(summary, indent=2, default=str)
    (args.output / "summary.json").write_text(output + "\n", encoding="utf-8")
    fields = list(trades[0]) if trades else [
        "entry_time", "exit_minute", "reentry_from", "exit_quote_time", "signal_time", "ticker", "option_type", "expiry",
        "strike", "requested_strike", "unpriced_strikes", "spot_at_entry", "entry_reference_premium", "entry_premium",
        "exit_reference_premium", "exit_premium", "entry_slippage_pct", "exit_slippage_pct",
        "entry_slippage_points", "exit_slippage_points",
        "slippage_cost_inr", "stop", "target",
        "exit_reason", "lots", "lot_size", "pnl_points", "gross_pnl_inr", "realized_equity_inr",
    ]
    with (args.output / "trades.csv").open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(
            trade | {"unpriced_strikes": " | ".join(map(str, trade["unpriced_strikes"]))}
            for trade in trades
        )
    print(output)


if __name__ == "__main__":
    main()

