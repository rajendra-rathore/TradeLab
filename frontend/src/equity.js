const shortDate = new Intl.DateTimeFormat("en-IN", {
  month: "short", year: "numeric", timeZone: "UTC"
});

export const DAY_MS = 86400000;

export function equityOnDate(result, date) {
  const capital = result.summary.initial_capital_inr;
  const trade = result.trades.findLast((trade) => trade.exit_minute.slice(0, 10) <= date);
  const equity = trade?.realized_equity_inr ?? capital;
  return { equity, pnl: equity - capital };
}

export function maxDrawdownPeriod(result) {
  const { summary, trades } = result;
  let peak = summary.initial_capital_inr;
  let peakDate = summary.start;
  let worst = null;

  for (let index = 0; index < trades.length; index++) {
    const trade = trades[index];
    const date = trade.exit_minute.slice(0, 10);
    const equity = trade.realized_equity_inr;
    if (equity >= peak) {
      peak = equity;
      peakDate = date;
    } else if (!worst || peak - equity > worst.amount) {
      worst = { amount: peak - equity, peak, peakDate, troughDate: date, index };
    }
  }
  if (!worst) return null;

  const recovered = trades.slice(worst.index + 1).find((trade) => trade.realized_equity_inr >= worst.peak);
  const recoveryDate = recovered?.exit_minute.slice(0, 10) ?? null;
  const daysBetween = (start, end) => (Date.parse(end) - Date.parse(start)) / DAY_MS;
  return {
    peakDate: worst.peakDate,
    troughDate: worst.troughDate,
    drawdownDays: daysBetween(worst.peakDate, worst.troughDate),
    recoveryDate,
    recoveryDays: recoveryDate ? daysBetween(worst.troughDate, recoveryDate) : null,
  };
}


export function drawEquity(canvas, result) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 100 || height < 100) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  const css = getComputedStyle(document.documentElement);
  const {summary, trades} = result;
  const start = Date.parse(summary.start + "T00:00:00Z");
  const end = Date.parse(summary.end + "T23:59:59Z");
  const points = [[start, summary.initial_capital_inr]];
  for (const trade of trades) {
    points.push([Date.parse(trade.exit_minute.replace(" ", "T") + "Z"), trade.realized_equity_inr]);
  }
  points.push([end, points.at(-1)[1]]);
  const values = points.map((point) => point[1]);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const padding = Math.max((high - low) * 0.09, 1000);
  const bottomValue = low - padding;
  const topValue = high + padding;
  const left = 66, top = 13, right = width - 12, bottom = height - 30;
  const x = (time) => left + (time - start) / (end - start) * (right - left);
  const y = (value) => bottom - (value - bottomValue) / (topValue - bottomValue) * (bottom - top);
  ctx.font = "11px Segoe UI, sans-serif";
  ctx.fillStyle = css.getPropertyValue("--muted");
  ctx.strokeStyle = css.getPropertyValue("--line");
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  for (let i = 0; i <= 4; i++) {
    const value = bottomValue + (topValue - bottomValue) * i / 4;
    const pos = y(value);
    ctx.beginPath();
    ctx.moveTo(left, pos);
    ctx.lineTo(right, pos);
    ctx.stroke();
    ctx.fillText((value / 100000).toFixed(1) + "L", left - 8, pos);
  }
  ctx.textAlign = "center";
  const ticks = width < 430 ? 2 : 4;
  for (let i = 0; i <= ticks; i++) {
    const time = start + (end - start) * i / ticks;
    const label = end - start < 45 * DAY_MS
      ? new Intl.DateTimeFormat("en-IN", {day:"numeric", month:"short", timeZone:"UTC"}).format(time)
      : shortDate.format(time);
    ctx.textAlign = i === 0 ? "left" : i === ticks ? "right" : "center";
    ctx.fillText(label, x(time), bottom + 17);
  }
  ctx.beginPath();
  ctx.moveTo(x(points[0][0]), y(points[0][1]));
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(x(points[i][0]), y(points[i - 1][1]));
    ctx.lineTo(x(points[i][0]), y(points[i][1]));
  }
  ctx.strokeStyle = css.getPropertyValue("--accent");
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.lineTo(right, bottom);
  ctx.lineTo(left, bottom);
  ctx.closePath();
  ctx.fillStyle = css.getPropertyValue("--chart-fill");
  ctx.fill();
  return { width, left, top, right, bottom, start, end, x, y };
}
