"use strict";

const $ = (id) => document.getElementById(id);
const form = $("settings");
const root = document.documentElement;
const currency = new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", maximumFractionDigits: 0
});
const number = new Intl.NumberFormat("en-IN");
const shortDate = new Intl.DateTimeFormat("en-IN", {
  month: "short", year: "numeric", timeZone: "UTC"
});
const pageSize = 12;
const exitLabels = {
  stop: "Stop", stop_open: "Stop · opening gap",
  target: "Target", target_open: "Target · opening gap",
  expiry: "Expiry", expiry_last_observed_proxy: "Expiry · last observed quote"
};
let result = null;
let page = 0;
let ready = false;
let running = false;

function applyTheme(theme) {
  root.dataset.theme = theme;
  $("theme").textContent = theme === "dark" ? "Light theme" : "Dark theme";
  drawEquity();
}
$("theme").addEventListener("click", () => {
  const theme = root.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("sensex-theme", theme);
  applyTheme(theme);
});
applyTheme(localStorage.getItem("sensex-theme") === "light" ? "light" : "dark");

async function loadCoverage() {
  try {
    const response = await fetch("/api/coverage");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    for (const key of ["start", "end"]) {
      const input = form.elements[key];
      input.min = data.start;
      input.max = data.end;
      input.defaultValue = data[key];
      input.value = data[key];
    }
    $("coverage").textContent = "Data available " + data.start + " to " + data.end;
    ready = true;
    $("run").disabled = false;
  } catch (error) {
    $("coverage").textContent = error.message || "Could not load market-data coverage.";
  }
}

form.elements.emaCondition.addEventListener("change", () => {
  if (form.elements.emaCondition.value === "above" && form.elements.optionType.value !== "PE") {
    form.elements.optionType.value = "PE";
    form.elements.strikeOffset.value = 500;
  }
});
form.elements.optionType.addEventListener("change", () => {
  form.elements.strikeOffset.value = form.elements.optionType.value === "PE" ? 500 : -500;
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (running || !ready) return;
  const config = Object.fromEntries(new FormData(form));
  if (config.start > config.end) {
    $("run-status").textContent = "The end date must be on or after the start date.";
    return;
  }
  for (const key of Object.keys(config)) {
    if (!["start", "end", "optionType", "emaCondition"].includes(key)) config[key] = Number(config[key]);
  }
  running = true;
  $("run").disabled = true;
  $("download").disabled = true;
  $("run").firstChild.textContent = "Running… ";
  $("run-status").textContent = "Running the selected configuration. Full-history runs may take a minute.";
  try {
    const response = await fetch("/api/backtest", {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(config)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Backtest failed.");
    result = data;
    page = 0;
    showResults(config);
  } catch (error) {
    $("run-status").textContent = "Run failed. " + (error.message || "Check the launcher window.")
      + (result ? " Results below are from the previous run." : "");
  } finally {
    running = false;
    $("run").disabled = false;
    $("download").disabled = !result?.trades.length;
    $("run").firstChild.textContent = "Run backtest ";
  }
});

function showResults(config) {
  const {summary, trades} = result;
  const pnl = $("pnl");
  pnl.textContent = currency.format(summary.gross_realized_pnl_inr);
  pnl.className = summary.gross_realized_pnl_inr < 0 ? "negative" : "positive";
  $("count").textContent = number.format(summary.closed_trades);
  $("win").textContent = summary.closed_trades
    ? (100 * summary.winning_trades / summary.closed_trades).toFixed(1) + "%" : "—";
  $("drawdown").textContent = currency.format(summary.max_realized_drawdown_inr);
  $("run-status").textContent = [
    config.start + " to " + config.end,
    config.timeframe + "m",
    "EMA " + config.emaPeriod + " / SMA " + config.smaPeriod
  ].join(" · ");
  $("chart-empty").hidden = true;
  $("chart").setAttribute("aria-label", "Realized equity from "
    + currency.format(summary.initial_capital_inr) + " to "
    + currency.format(summary.initial_capital_inr + summary.gross_realized_pnl_inr));
  const notes = ["Realized results include configured slippage, before fees. Historical margin is excluded."];
  if (summary.signal_outcomes) {
    notes.push(number.format(summary.signals_generated) + " signals ("
      + number.format(summary.entry_window_signals) + " during entry hours). "
      + number.format(summary.entries_taken) + " entries taken ("
      + number.format(summary.entries_using_fallback) + " filled using strike fallback). "
      + number.format(summary.signals_missing_option_price)
      + " entry-window signals had no usable price from the selected strike through ATM in the signal minute.");
  }
  if (summary.expiry_proxy_exits) {
    notes.push(number.format(summary.expiry_proxy_exits) + " expiry exits used the last available quote.");
  }
  if (summary.minutes_missing_active_quote) {
    notes.push(number.format(summary.minutes_missing_active_quote) + " open-position minutes had no quote.");
  }
  if (summary.open_position) notes.push("One position remained open at the end of the test.");
  $("run-notes").textContent = notes.join(" ");
  $("run-notes").hidden = false;
  $("download").disabled = trades.length === 0;
  renderTrades();
  drawEquity();
}

function renderTrades() {
  const body = $("trades");
  body.replaceChildren();
  const offset = page * pageSize;
  const trades = result.trades;
  const rows = trades.slice(offset, offset + pageSize);
  for (const trade of rows) {
    const row = body.insertRow();
    const entries = [
      trade.entry_time.slice(0, 16), trade.exit_minute.slice(0, 16),
      trade.ticker.replace(/\.BFO$/, ""), exitLabels[trade.exit_reason] || trade.exit_reason,
      currency.format(trade.gross_pnl_inr)
    ];
    for (const value of entries) row.insertCell().textContent = value;
    row.lastElementChild.classList.add("numeric", trade.gross_pnl_inr < 0 ? "negative" : "positive");
  }
  if (!rows.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = 5;
    cell.className = "empty-row";
    cell.textContent = "No closed trades for this configuration.";
  }
  $("trade-range").textContent = rows.length
    ? number.format(offset + 1) + "–" + number.format(offset + rows.length) + " of " + number.format(trades.length)
    : "0 trades";
  $("previous").disabled = page === 0;
  $("next").disabled = offset + pageSize >= trades.length;
}

function drawEquity() {
  if (!result) return;
  const canvas = $("chart");
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 100 || height < 100) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  const css = getComputedStyle(root);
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
    const label = end - start < 45 * 86400000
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
}

$("previous").addEventListener("click", () => { if (page > 0) { page--; renderTrades(); } });
$("next").addEventListener("click", () => { if ((page + 1) * pageSize < result.trades.length) { page++; renderTrades(); } });
$("download").addEventListener("click", () => {
  const rows = result?.trades;
  if (!rows?.length) return;
  const columns = Object.keys(rows[0]);
  const quote = (value) => '"' + String(value ?? "").replaceAll('"', '""') + '"';
  const data = [columns.join(","), ...rows.map((row) => columns.map((key) => quote(row[key])).join(","))].join("\r\n");
  const url = URL.createObjectURL(new Blob(["\ufeff", data], {type:"text/csv;charset=utf-8"}));
  const link = document.createElement("a");
  link.href = url;
  link.download = "sensex-trades-" + result.summary.start + "-" + result.summary.end + ".csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

new ResizeObserver(drawEquity).observe($("chart"));
loadCoverage();

