"""Aggregate independent CE and PE historical runs on the realized equity curve."""

from collections import defaultdict
from datetime import datetime, time


def equity_report(periods, capital, starting_at):
    equity = peak = capital
    peak_at = starting_at
    worst = None
    rows = []
    for stamp, legs in sorted(periods.items()):
        pnl = sum(legs)
        equity += pnl
        if equity >= peak:
            peak, peak_at = equity, stamp
        gap = peak - equity
        if gap > 0 and (worst is None or gap > worst["amount"]):
            worst = dict(amount=gap, percent=100 * gap / peak, peak_at=peak_at,
                         trough_at=stamp, peak_equity=peak, trough_equity=equity,
                         recovered_at=None)
        elif worst and worst["recovered_at"] is None and equity >= worst["peak_equity"]:
            worst["recovered_at"] = stamp
        rows.append(dict(period=stamp, ce_pnl=legs[0], pe_pnl=legs[1], combined_pnl=pnl,
                         cumulative_pnl=equity-capital, equity=equity, drawdown=gap))
    if worst:
        peak_day = worst["peak_at"].date() if isinstance(worst["peak_at"], datetime) else worst["peak_at"]
        trough_day = worst["trough_at"].date() if isinstance(worst["trough_at"], datetime) else worst["trough_at"]
        recovery = worst["recovered_at"]
        recovery_day = recovery.date() if isinstance(recovery, datetime) else recovery
        worst["drawdown_days"] = (trough_day - peak_day).days
        worst["recovery_days"] = (recovery_day - trough_day).days if recovery_day else None
    return rows, worst


def combined_report(ce, pe, sessions, start, end=None):
    daily = {day: [0.0, 0.0] for day in sessions}
    daily_counts = defaultdict(lambda: [0, 0])
    events = defaultdict(lambda: [0.0, 0.0])
    for index, result in enumerate((ce, pe)):
        for trade in result["trades"]:
            stamp = trade["exit_minute"]
            events[stamp][index] += trade["gross_pnl_inr"]
            daily.setdefault(stamp.date(), [0.0, 0.0])[index] += trade["gross_pnl_inr"]
            daily_counts[stamp.date()][index] += 1
    capital = sum(item["summary"]["initial_capital_inr"] for item in (ce, pe))
    days, day_drawdown = equity_report(daily, capital, start)
    _, minute_drawdown = equity_report(events, capital, datetime.combine(start, time.min))
    months = {}
    for row in days:
        day = row["period"]
        ce_count, pe_count = daily_counts[day]
        row.update(ce_count=ce_count, pe_count=pe_count)
        month = day.strftime("%Y-%m")
        group = months.setdefault(month, dict(period=month, ce_pnl=0, pe_pnl=0, combined_pnl=0,
                                              ce_count=0, pe_count=0))
        for key in ("ce_pnl", "pe_pnl", "combined_pnl", "ce_count", "pe_count"):
            group[key] += row[key]
    last_day = end or (days[-1]["period"] if days else start)
    month_index = start.year * 12 + start.month - 1
    last_month = last_day.year * 12 + last_day.month - 1
    cumulative = 0.0
    monthly = []
    for index in range(month_index, last_month + 1):
        year, month_number = divmod(index, 12)
        month = f"{year:04d}-{month_number + 1:02d}"
        group = months.get(month, dict(period=month, ce_pnl=0, pe_pnl=0, combined_pnl=0,
                                       ce_count=0, pe_count=0))
        cumulative += group["combined_pnl"]
        monthly.append(group | {"cumulative_pnl": cumulative})
    return dict(
        daily=days, monthly=monthly, minute_drawdown=minute_drawdown,
        daily_drawdown=day_drawdown, capital=capital,
        ce_pnl=sum(row["ce_pnl"] for row in days), pe_pnl=sum(row["pe_pnl"] for row in days),
        ce_count=len(ce["trades"]), pe_count=len(pe["trades"]),
        open_positions=[side for side, result in (("CE", ce), ("PE", pe))
                        if result["summary"].get("open_position")],
    )

