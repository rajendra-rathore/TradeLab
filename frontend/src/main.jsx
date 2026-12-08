import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DAY_MS, drawEquity, equityOnDate, maxDrawdownPeriod } from './equity.js';
import OptionPrices from './OptionPrices.jsx';
import MonthlyProfit, { monthlyResults } from './MonthlyProfit.jsx';
import CombinedBacktest from './CombinedBacktest.jsx';
import SensexChart from './SensexChart.jsx';
import AddonSettings, { addonDefaults } from './AddonSettings.jsx';
import TimeframeConfirmation, { confirmationDefaults } from './TimeframeConfirmation.jsx';
import './style.css';

const defaultSettings = {
  ...addonDefaults, ...confirmationDefaults,
  strategy: 'single', reentryOnStop: false, entryDelayMinutes: 0, straddleEntryTime: '12:15', straddleExitTime: '12:10', straddleExitMode: 'next_session',
  start: '2023-12-04', end: '2026-12-03', timeframe: 15, emaPeriod: 9,
  smaPeriod: 26, strikeOffset: -500, lots: 30, stopPct: 40, targetPct: 80, capital: 5000000,
  entrySlippagePct: 0.8, exitSlippagePct: 0.8, optionType: 'CE', emaCondition: 'below', exitCheckDelayMinutes: 2,
};
const currency = new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', maximumFractionDigits: 0,
});
const equityCurrency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const hoverDate = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
});
const integer = new Intl.NumberFormat('en-IN');
const price = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pageSize = 12;
const reasons = {
  stop: 'Stop', stop_open: 'Stop · opening gap', target: 'Target',
  target_open: 'Target · opening gap', expiry: 'Expiry',
  expiry_last_observed_proxy: 'Expiry · last observed quote', scheduled: 'Scheduled next-session exit', scheduled_last_observed_proxy: 'Scheduled · last observed quote',
};

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The request failed.');
  return data;
}

function StrategyForm({ config, setConfig, coverage, busy, onRun }) {
  function input(name, label, attributes = {}) {
    return (
      <label>
        {label}
        <input
          required name={name} type="number" value={config[name]} {...attributes}
          onChange={(event) => setConfig({ ...config, [name]: event.target.value })}
        />
      </label>
    );
  }
  const straddle = config.strategy === 'straddle';
  const premiumMode = config.strategy === 'premium';
  const straddleExpiry = config.straddleExitMode === 'expiry';
  const dates = { type: 'date', min: coverage?.start, max: coverage?.end };
  return (
    <form className="panel settings" onSubmit={onRun}>
      <div className="configuration-heading">
        <div>
          <h2>Configuration</h2>
          {straddle && <p className="description">
            Both ATM legs enter together. A new straddle requires both previous legs to be closed.
          </p>}
        </div>
        <label>Strategy
          <select name="strategy" value={config.strategy} disabled={busy} onChange={(event) => {
            const strategy = event.target.value;
            setConfig({ ...config, strategy, stopPct: 40, targetPct: strategy === 'straddle' ? 90 : defaultSettings.targetPct });
          }}>
            <option value="single">Single option · Spot EMA/SMA</option>
            <option value="premium">Single option · Option premium EMA/SMA</option>
            <option value="straddle">ATM straddle · Overnight</option>
          </select>
        </label>
      </div>
      <fieldset>
        <legend>Test period</legend>
        <div className="inputs">{input('start', 'Start date', dates)}{input('end', 'End date', dates)}</div>
      </fieldset>
      {straddle && (
        <fieldset>
          <legend>Straddle schedule</legend>
          <div className="inputs">
            {input('straddleEntryTime', 'Entry time (IST)', { type: 'time', min: '09:15', max: '15:15', step: 60 })}
            <label>Close remaining legs
              <select name="straddleExitMode" value={config.straddleExitMode}
                onChange={event => setConfig({ ...config, straddleExitMode: event.target.value })}>
                <option value="next_session">Next trading day</option>
                <option value="expiry">Expiry day at 15:15 IST</option>
              </select>
            </label>
            {!straddleExpiry && input('straddleExitTime', 'Next trading day exit (IST)', { type: 'time', min: '09:15', max: '15:15', step: 60 })}
          </div>
        </fieldset>
      )}
      {!straddle && (
      <fieldset>
        <legend>{premiumMode ? 'Option premium signal' : 'Spot signal'}</legend>
        <label>EMA condition
          <select name="emaCondition" value={config.emaCondition}
            onChange={(event) => {
              const emaCondition = event.target.value;
              const optionType = !premiumMode && emaCondition === 'above' ? 'PE' : config.optionType;
              setConfig({ ...config, emaCondition, optionType,
                strikeOffset: optionType === config.optionType ? config.strikeOffset : 500 });
            }}>
            <option value="below">EMA below SMA</option><option value="above">EMA above SMA</option>
          </select>
        </label>
        {input('timeframe', 'Timeframe (minutes)', { min: 1, max: 375, list: 'intervals' })}
        <datalist id="intervals">{[1, 3, 5, 15, 30, 60].map((interval) => <option key={interval} value={interval} />)}</datalist>
        <div className="inputs">
          {input('emaPeriod', 'EMA period', { min: 1, max: 10000 })}
          {input('smaPeriod', 'SMA period', { min: 1, max: 10000 })}
        </div>
        <TimeframeConfirmation config={config} setConfig={setConfig} />
      </fieldset>
      )}
      <fieldset>
        <legend>Position and exits</legend>
        {!straddle && <label>Option type
          <select name="optionType" value={config.optionType}
            onChange={(event) => {
              const optionType = event.target.value;
              setConfig({ ...config, optionType, strikeOffset: optionType === 'PE' ? 500 : -500 });
            }}>
            <option value="CE">CALL (CE)</option><option value="PE">PUT (PE)</option>
          </select>
        </label>}
        <div className="inputs">
          {!straddle && input('strikeOffset', 'ATM strike offset (pts)', { min: -100000, max: 100000, step: 100 })}
          {input('lots', (straddle ? 'Lots per leg (' : 'Lots (') + (coverage?.lot_size ?? 20) + ' units each)', { min: 1, max: 10000 })}
        </div>
        <div className="inputs">
          {input('stopPct', 'Stop loss (%)', { min: 0.01, max: 10000, step: 0.01 })}
          {input('targetPct', 'Target (%)', { min: 0.01, max: 99.99, step: 0.01 })}
        </div>
        <div className="inputs">
          {input('entryDelayMinutes', 'Entry delay (minutes)', { min: 0, max: 360, step: 1 })}
          {input('exitCheckDelayMinutes', 'Stop/target delay after 09:15 (minutes)', { min: 0, max: 360, step: 1 })}
          {input('capital', 'Initial capital (₹)', { min: 1, max: 1000000000000 })}
        </div>
      </fieldset>
      {!straddle && <label className="reentry-control">
        <input name="reentryOnStop" type="checkbox" checked={config.reentryOnStop}
          onChange={(event) => setConfig({ ...config, reentryOnStop: event.target.checked })} />
        Re-enter once at the original reference premium after a stop-loss
      </label>}
      {!straddle && <AddonSettings config={config} setConfig={setConfig} />}
      <fieldset>
        <legend>Slippage</legend>
        <div className="inputs">
          {input('entrySlippagePct', 'Entry slippage (%)', { min: 0, max: 99.99, step: 0.01 })}
          {input('exitSlippagePct', 'Exit slippage (%)', { min: 0, max: 100000, step: 0.01 })}
        </div>
        <p className="description">Entry reduces the sell price by this percentage. Exit increases the buyback price by its own percentage.</p>
      </fieldset>
      <details>
        <summary>Execution rules</summary>
        {straddle ? <ul>
          <li>Both legs must share the ATM strike and expiry selected at the scheduled time. Each needs a usable opening price at the execution minute.</li>
          <li>Stops and targets apply separately to each leg.</li>
          <li>Skip a new straddle while either leg is open at its scheduled signal time.</li>
          <li>{straddleExpiry
            ? 'Remaining legs close on expiry day at 15:15 IST.'
            : 'Remaining legs close at the selected time on the next trading day.'}
            {' '}When the scheduled price is missing, the trade log labels the last available quote as a proxy.</li>
        </ul> : <ul>
          <li>One open position and one new signal entry per day.</li>
          {config.reentryOnStop && <li>One additional entry is allowed after a stop. It waits for the same contract’s original reference price, through expiry, before taking another signal.</li>}
          <li>Entries 09:45–15:15 IST. Stop and target checks start after the configured delay and end at 15:15 IST.</li>
          <li>{premiumMode
            ? 'The signal uses the selected option contract’s own candles. If its price is missing at the configured entry minute, skip the entry.'
            : 'On a signal candle close, try ATM plus the offset. If the price is missing, check toward ATM in the same expiry.'}</li>
          <li>Expiry exit at 15:15 IST.</li>
          <li>Stop first when both levels are touched after the open.</li>
        </ul>}
      </details>
      <div className="form-actions">
        <button className="primary" disabled={busy || !coverage} type="submit">
          {busy ? 'Running…' : 'Run backtest'} <span aria-hidden="true">→</span>
        </button>
        <button className="secondary" type="button" disabled={busy}
          onClick={() => setConfig({ ...defaultSettings, strategy: config.strategy, targetPct: straddle ? 90 : defaultSettings.targetPct, start: coverage?.start ?? defaultSettings.start, end: coverage?.end ?? defaultSettings.end })}>Reset</button>
      </div>
    </form>
  );
}

function EquityChart({ result, theme }) {
  const canvas = useRef(null);
  const layout = useRef(null);
  const [hover, setHover] = useState(null);

  useEffect(() => {
    setHover(null);
    layout.current = null;
    if (!result) return undefined;
    const element = canvas.current;
    const redraw = () => { layout.current = drawEquity(element, result); };
    redraw();
    const observer = new ResizeObserver(() => {
      redraw();
      setHover(null);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [result, theme]);

  function inspectDay(day) {
    const chart = layout.current;
    if (!chart) return;
    const first = Math.floor(chart.start / DAY_MS);
    const last = Math.floor(chart.end / DAY_MS);
    const selectedDay = Math.min(last, Math.max(first, day));
    const date = new Date(selectedDay * DAY_MS).toISOString().slice(0, 10);
    const { equity, pnl } = equityOnDate(result, date);
    const dayEnd = Math.min(chart.end, (selectedDay + 1) * DAY_MS - 1);
    const x = chart.x(dayEnd);
    setHover({
      day: selectedDay,
      date: hoverDate.format(new Date(selectedDay * DAY_MS)),
      pnl, equity, x, y: chart.y(equity),
      left: Math.min(Math.max(8, x + 12), Math.max(8, chart.width - 227)),
      top: chart.top, height: chart.bottom - chart.top,
    });
  }

  function movePointer(event) {
    const chart = layout.current;
    if (!chart) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    if (x < chart.left || x > chart.right) {
      setHover(null);
      return;
    }
    const time = chart.start + (x - chart.left) / (chart.right - chart.left) * (chart.end - chart.start);
    const day = Math.floor(time / DAY_MS);
    if (day !== hover?.day) inspectDay(day);
  }

  function moveKeyboard(event) {
    if (event.key === 'Escape') {
      setHover(null);
      return;
    }
    if (!layout.current || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const last = Math.floor(layout.current.end / DAY_MS);
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    inspectDay(hover ? hover.day + step : last);
  }

  const summary = result?.summary;
  const label = summary
    ? 'Realized equity from ' + currency.format(summary.initial_capital_inr) + ' to '
      + currency.format(summary.initial_capital_inr + summary.gross_realized_pnl_inr)
      + '. Hover or use the arrow keys to inspect daily cumulative realized P&L.'
    : 'Equity chart. Run a backtest to display results.';
  return (
    <section className="panel chart-panel" aria-labelledby="equity-title">
      <div className="section-head">
        <div><h2 id="equity-title">Realized equity</h2><p>Starting capital plus P&amp;L from closed trades</p></div>
        <span className="unit">INR</span>
      </div>
      <div className="chart-wrap">
        <canvas ref={canvas} role="img" aria-label={label} tabIndex={result ? 0 : undefined}
          onPointerMove={movePointer} onPointerLeave={() => setHover(null)}
          onKeyDown={moveKeyboard} onBlur={() => setHover(null)} />
        {!result && <p className="chart-empty">The equity curve will appear here.</p>}
        {hover && result && <>
          <span className="equity-guide" aria-hidden="true"
            style={{ left: hover.x, top: hover.top, height: hover.height }} />
          <span className="equity-dot" aria-hidden="true" style={{ left: hover.x, top: hover.y }} />
          <div className="equity-tooltip" role="status" style={{ left: hover.left }}>
            <strong>{hover.date}</strong>
            <span>Cumulative realized P&amp;L <b className={hover.pnl < 0 ? 'negative' : 'positive'}>
              {equityCurrency.format(hover.pnl)}
            </b></span>
            <span>Realized equity <b>{equityCurrency.format(hover.equity)}</b></span>
          </div>
        </>}
      </div>
    </section>
  );
}

function TradeLog({ trades, page, setPage, hasRun }) {
  const offset = page * pageSize;
  const rows = trades.slice(offset, offset + pageSize);
  const delayDifferences = trades.map(trade => trade.entry_delay_price_diff).filter(Number.isFinite);
  const totalDelayDifference = delayDifferences.reduce((total, difference) => total + difference, 0);
  return (
    <section className="panel trade-panel" aria-labelledby="trades-title">
      <div className="section-head">
        <h2 id="trades-title">Trade log</h2>
        {hasRun && <span className="unit">{rows.length
          ? integer.format(offset + 1) + '–' + integer.format(offset + rows.length) + ' of ' + integer.format(trades.length)
          : '0 trades'}</span>}
      </div>
      <div className="table-scroll">
        <table>
          <thead><tr><th>Entry (IST)</th><th className="numeric" title="Last completed SENSEX spot close used for entry">Entry spot</th><th>Exit (IST)</th><th>Contract</th><th>Exit reason</th><th className="numeric" title="Option open for the filled contract at signal time">Signal premium</th><th className="numeric" title="Entry reference premium minus signal premium, before slippage">Delay difference</th><th className="numeric">Entry fill</th><th className="numeric">Exit fill</th><th className="numeric">P&amp;L</th></tr></thead>
          <tbody>
            {rows.map((trade) => (
              <tr key={trade.entry_time + trade.ticker}>
                <td>{trade.entry_time.slice(0, 16)}
                  {!trade.reentry_from && trade.signal_time !== trade.entry_time
                    && <small className="unit trade-fallback">Signal {trade.signal_time.slice(11, 16)}</small>}
                  {trade.addon_entry && <small className="unit trade-fallback">Add-on · {trade.lots} lots</small>}
                  {trade.reentry_from && <small className="unit trade-fallback" title={'Original entry ' + trade.reentry_from}>
                    After stop-loss
                  </small>}
                </td>
                <td className="numeric">{price.format(trade.spot_at_entry)}</td>
                <td>{trade.exit_minute.slice(0, 16)}</td>
                <td>{trade.ticker.replace(/\.BFO$/, '')}
                  {trade.requested_strike != null && trade.requested_strike !== trade.strike && <small className="unit trade-fallback">
                    From {integer.format(trade.requested_strike)}
                  </small>}
                </td>
                <td>{reasons[trade.exit_reason] || trade.exit_reason}</td>
                <td className="numeric">{trade.signal_premium == null ? 'N/A' : price.format(trade.signal_premium)}</td>
                <td className="numeric">{trade.entry_delay_price_diff == null ? 'N/A'
                  : (trade.entry_delay_price_diff > 0 ? '+' : '') + price.format(trade.entry_delay_price_diff)}</td>
                <td className="numeric">
                  {trade.entry_premium == null ? '—' : price.format(trade.entry_premium)}
                  {trade.entry_slippage_points > 0 && <small className="unit trade-fallback">
                    Ref. {price.format(trade.entry_reference_premium)}
                  </small>}
                </td>
                <td className="numeric">
                  {trade.exit_premium == null ? '—' : price.format(trade.exit_premium)}
                  {trade.exit_slippage_points > 0 && <small className="unit trade-fallback">
                    Ref. {price.format(trade.exit_reference_premium)}
                  </small>}
                </td>
                <td className={'numeric ' + (trade.gross_pnl_inr < 0 ? 'negative' : 'positive')}>
                  {currency.format(trade.gross_pnl_inr)}
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={10} className="empty-row">
              {hasRun ? 'No closed trades for this configuration.' : 'Trade fills will appear here after the run.'}
            </td></tr>}
          </tbody>
          {trades.length > 0 && <tfoot>
            <tr>
              <th scope="row" colSpan={6}>Total delay difference (all trades)</th>
              <td className="numeric"><strong>{delayDifferences.length === 0 ? 'N/A'
                : (totalDelayDifference > 0 ? '+' : '') + price.format(totalDelayDifference)}</strong></td>
              <td colSpan={3} />
            </tr>
          </tfoot>}
        </table>
      </div>
      <div className="paging">
        <button className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
        <button className="secondary" disabled={offset + pageSize >= trades.length} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </section>
  );
}

function downloadTrades({ trades, summary }) {
  const columns = Object.keys(trades[0]);
  const quote = (value) => '"' + String(value ?? '').replaceAll('"', '""') + '"';
  const rows = [columns.join(','), ...trades.map((trade) => columns.map((key) => quote(Array.isArray(trade[key]) ? trade[key].join(' | ') : trade[key])).join(','))];
  const url = URL.createObjectURL(new Blob(['\ufeff', rows.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = ['sensex-trades', summary.start, summary.end].join('-') + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function SignalActivity({ summary }) {
  if (!summary?.signal_outcomes) return null;
  const counts = summary.signal_outcomes;
  const metrics = [
    ['Signals generated', summary.signals_generated,
      integer.format(summary.entry_window_signals) + ' during entry hours'],
    ['Entries taken', summary.entries_taken,
      integer.format(summary.entries_at_requested_strike) + ' at selected strike · ' + integer.format(summary.entries_using_fallback) + ' using strike fallback'
        + (summary.reentry_on_stop ? ' · ' + integer.format(summary.reentries_taken) + ' after a stop' : '')],
    ['Signals skipped: no option price', summary.signals_missing_option_price,
      'No usable opening price in the entry minute'],
  ];
  return (
    <section className="panel signal-panel" aria-labelledby="signals-title">
      <h2 id="signals-title">Signal activity</h2>
      <div className="signal-metrics">
        {metrics.map(([label, value, detail]) => <div key={label} className="signal-metric">
          <span>{label}</span><strong>{integer.format(value)}</strong><small>{detail}</small>
        </div>)}
      </div>
      <details>
        <summary>Entry-window signal breakdown</summary>
        <ul>
          <li>{integer.format(counts.entered)} filled at the selected strike</li>
          <li>{integer.format(counts.entered_fallback)} filled using strike fallback</li>
          <li>{integer.format(counts.missing_option_price)} lacked qualifying option prices</li>
          <li>{integer.format(counts.position_open)} had a position already open</li>
          <li>{integer.format(counts.daily_limit)} reached the daily entry limit</li>
          <li>{integer.format(counts.no_eligible_contract)} had no eligible contract</li>
          <li>{integer.format(counts.no_spot_price)} lacked a spot price</li>
          {counts.waiting_for_delayed_entry > 0 && <li>{integer.format(counts.waiting_for_delayed_entry)} blocked by a pending delayed entry</li>}
          {counts.delay_beyond_cutoff > 0 && <li>{integer.format(counts.delay_beyond_cutoff)} beyond the entry cutoff</li>}
          {counts.waiting_for_reentry > 0 && <li>{integer.format(counts.waiting_for_reentry)} blocked while waiting for re-entry</li>}
        </ul>
      </details>
      <p className="run-notes">Each completed candle meeting the selected EMA/SMA condition counts once. The contract is chosen at candle close. Any configured delay applies before it can fill.</p>
    </section>
  );
}


function FallbackEntries({ result }) {
  if (!result) return null;
  const entries = result.trades.filter((trade) => trade.unpriced_strikes?.length);
  const open = result.summary.open_position;
  if (open?.unpriced_strikes?.length) entries.push({ ...open, spot_at_entry: open.spot });
  return (
    <section className="panel trade-panel" aria-labelledby="fallback-title">
      <div className="section-head">
        <div><h2 id="fallback-title">Strike fallback entries</h2>
          <p>Strikes without a usable option open at the signal time</p></div>
        <span className="unit">{integer.format(entries.length)} entries</span>
      </div>
      {entries.length ? (
        <div className="table-scroll fallback-table" tabIndex={0} aria-label="Strike fallback entries">
          <table>
            <thead><tr>
              <th scope="col">Signal (IST)</th><th scope="col">Expiry</th>
              <th scope="col" className="numeric">Entry spot</th><th scope="col">Strikes without price</th>
              <th scope="col" className="numeric">Filled strike</th><th scope="col" className="numeric">Entry premium</th>
            </tr></thead>
            <tbody>{entries.map((entry) => <tr key={entry.entry_time}>
              <td>{entry.signal_time.slice(0, 16)}</td>
              <td>{entry.expiry}</td>
              <td className="numeric">{price.format(entry.spot_at_entry)}</td>
              <td className="fallback-strikes">{entry.unpriced_strikes.map((strike) => integer.format(strike)).join(' · ')}</td>
              <td className="numeric">{integer.format(entry.strike)}</td>
              <td className="numeric">{price.format(entry.entry_premium)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      ) : <p className="run-notes">No strike fallback entries in this run.</p>}
    </section>
  );
}


function TradeAverages({ result }) {
  if (!result) return null;
  let winTotal = 0;
  let lossTotal = 0;
  let wins = 0;
  let losses = 0;
  for (const trade of result.trades) {
    const pnl = trade.gross_pnl_inr;
    if (pnl > 0) {
      winTotal += pnl;
      wins++;
    } else if (pnl < 0) {
      lossTotal += pnl;
      losses++;
    }
  }
  const net = winTotal + lossTotal;
  const metrics = [
    ['Average profit per trade', result.summary.gross_realized_pnl_inr > 0 && result.trades.length
      ? net / result.trades.length : null, 'Shown for profitable runs'],
    ['Average winning trade', wins ? winTotal / wins : null, integer.format(wins) + ' winning trades'],
    ['Average losing trade', losses ? lossTotal / losses : null, integer.format(losses) + ' losing trades'],
  ];
  return (
    <section className="panel signal-panel" aria-labelledby="trade-averages-title">
      <h2 id="trade-averages-title">Trade averages</h2>
      <div className="signal-metrics">
        {metrics.map(([label, value, detail]) => <div key={label} className="signal-metric">
          <span>{label}</span>
          <strong className={value == null ? undefined : value < 0 ? 'negative' : 'positive'}>
            {value == null ? '—' : equityCurrency.format(value)}
          </strong>
          <small>{detail}</small>
        </div>)}
      </div>
      <p className="run-notes">Based on closed trades, after slippage and before fees.</p>
    </section>
  );
}


function StraddleAverages({ result }) {
  const summary = result?.summary;
  if (summary?.strategy !== 'straddle') return null;
  const months = monthlyResults(result);
  const total = months.reduce((sum, month) => sum + month.pnl, 0);
  const metrics = [
    ['Average P&L per trading day', summary.trading_days, 'trading days'],
    ['Average P&L per month', months.length, 'calendar months'],
  ];
  return (
    <section className="panel signal-panel" aria-labelledby="straddle-averages-title">
      <h2 id="straddle-averages-title">Straddle period averages</h2>
      <div className="signal-metrics straddle-average-grid">
        {metrics.map(([label, count, unit]) => (
          <div className="signal-metric" key={label}>
            <span>{label}</span>
            <strong className={total < 0 ? 'negative' : total > 0 ? 'positive' : undefined}>
              {count ? equityCurrency.format(total / count) : '—'}
            </strong>
            <small>{count ? integer.format(count) + ' ' + unit : 'No data'}</small>
          </div>
        ))}
      </div>
      <p className="run-notes">Includes trading days and months with no closed legs. Partial months count as one month.</p>
    </section>
  );
}


function DrawdownCard({ result }) {
  const dates = result ? maxDrawdownPeriod(result) : null;
  const describeDays = (count) => integer.format(count) + (count === 1 ? ' day' : ' days');
  const describeDate = (date) => hoverDate.format(new Date(date + 'T00:00:00Z'));
  return (
    <article className="panel metric drawdown-card">
      <span>Max realized drawdown</span>
      <strong className={result ? 'negative' : undefined}>
        {result ? currency.format(result.summary.max_realized_drawdown_inr) : '—'}
      </strong>
      {dates && <dl>
        <div><dt>Start (peak)</dt><dd>{describeDate(dates.peakDate)}</dd></div>
        <div><dt>End (trough)</dt><dd>{describeDate(dates.troughDate)}</dd></div>
        <div><dt>Drawdown period</dt><dd>{describeDays(dates.drawdownDays)}</dd></div>
        <div><dt>Recovery time</dt><dd>{dates.recoveryDays === null
          ? 'Unrecovered' : describeDays(dates.recoveryDays)}</dd></div>
        {dates.recoveryDate && <div><dt>Recovered on</dt><dd>{describeDate(dates.recoveryDate)}</dd></div>}
      </dl>}
    </article>
  );
}


function Results({ result, theme, page, setPage, status, busy }) {
  const summary = result?.summary;
  const pnl = summary?.gross_realized_pnl_inr;
  const metrics = [
    ['Realized P&L before fees', summary ? currency.format(pnl) : '—', summary && (pnl < 0 ? 'negative' : 'positive')],
    [summary?.strategy === 'straddle' ? 'Closed legs' : 'Closed trades', summary ? integer.format(summary.closed_trades) : '—'],
    ['Win rate', summary?.closed_trades ? (100 * summary.winning_trades / summary.closed_trades).toFixed(1) + '%' : '—'],
  ];
  const notes = ['Realized results include configured slippage. Fees and historical margin are excluded.'];
  if (summary?.confirmation_timeframe) notes.push('EMA/SMA confirmation used the current ' + summary.confirmation_timeframe + '-minute candle as of each primary candle close.');
  if (summary && summary.strategy !== 'straddle' && summary.signals_generated != null)
    notes.push('Strike selection requires an option quote in each of the five minutes ending at the signal.');
  if (summary?.entry_delay_minutes > 0) notes.push('Entry delay ' + summary.entry_delay_minutes + ' min. The strike is locked at the signal time.');
  if (summary?.exit_check_start_ist) {
    notes.push('Stop and target checks start at ' + summary.exit_check_start_ist + ' IST.');
  }
  if (summary?.entry_slippage_pct > 0 || summary?.exit_slippage_pct > 0) {
    notes.push('Slippage ' + price.format(summary.entry_slippage_pct) + '% entry / '
      + price.format(summary.exit_slippage_pct) + '% exit. '
      + currency.format(summary.slippage_cost_inr) + ' applied to closed trades.');
  }
  if (summary?.expiry_proxy_exits) notes.push(integer.format(summary.expiry_proxy_exits) + ' expiry exits used the last available quote.');
  if (summary?.minutes_missing_active_quote) notes.push(integer.format(summary.minutes_missing_active_quote) + ' open-position minutes had no quote.');
  if (summary?.scheduled_proxy_exits) notes.push(integer.format(summary.scheduled_proxy_exits) + ' scheduled exits used the last available quote.');
  if (summary?.strategy === 'straddle') {
    notes.push('Trade averages and win rate are per leg.');
    if (summary.exit_mode === 'next_session') notes.push('Entries require a next trading session inside the selected range.');
    if (summary.open_legs?.length) notes.push(summary.open_legs.length + ' legs remained open at the end of the test.');
  }
  if (summary?.pending_reentry) notes.push('Still waiting for a re-entry quote at the end of the run for ' + summary.pending_reentry + '.');
  if (summary?.addon_lots > 0) notes.push(integer.format(summary.addons_taken) + ' add-on entries of ' + summary.addon_lots + ' lots.');
  if (summary?.open_addon) notes.push('An add-on remained open at the end of the test.');
  if (summary?.open_position) notes.push('One position remained open at the end of the test.');
  return (
    <section className="results" aria-labelledby="result-title">
      <header className="results-top">
        <div><h2 id="result-title">Results</h2><p id="run-status" role="status">{status}</p></div>
        <button className="secondary" disabled={busy || !result?.trades.length}
          onClick={() => downloadTrades(result)}>Download CSV</button>
      </header>
      <div className="metrics" aria-label="Backtest metrics">
        {metrics.map(([label, value, tone]) => <article className="panel metric" key={label}>
          <span>{label}</span><strong className={tone || undefined}>{value}</strong>
        </article>)}
        <DrawdownCard result={result} />
      </div>
      <TradeAverages result={result} />
      <StraddleAverages result={result} />
      {summary?.strategy === 'straddle' ? (
        <section className="panel signal-panel" aria-label="Straddle activity">
          <h2>Straddle activity</h2>
          <p className="description">
            {integer.format(summary.straddles_entered)} entered · {integer.format(summary.straddles_missing_pair)} skipped for missing pair prices
            {summary.straddles_blocked_open > 0 && ' · ' + integer.format(summary.straddles_blocked_open) + ' skipped while a previous leg was open'}
            {summary.straddles_delay_beyond_cutoff > 0 && ' · ' + integer.format(summary.straddles_delay_beyond_cutoff) + ' beyond the entry cutoff'}
            {summary.straddles_missing_spot > 0 && ' · ' + integer.format(summary.straddles_missing_spot) + ' skipped for missing spot'}
          </p>
        </section>
      ) : <SignalActivity summary={summary} />}
      <EquityChart result={result} theme={theme} />
      <MonthlyProfit result={result} />
      {summary && <p className="run-notes">{notes.join(' ')}</p>}
      <TradeLog trades={result?.trades || []} page={page} setPage={setPage} hasRun={Boolean(result)} />
      {summary?.strategy !== 'straddle' && summary?.strategy !== 'premium' && <FallbackEntries result={result} />}
    </section>
  );
}

function App() {
  const [screen, setScreen] = useState('backtest');
  const [chartRuns, setChartRuns] = useState([]);
  const [theme, setTheme] = useState(() => localStorage.getItem('sensex-theme') === 'light' ? 'light' : 'dark');
  const [coverage, setCoverage] = useState(null);
  const [coverageError, setCoverageError] = useState('');
  const [config, setConfig] = useState(defaultSettings);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('Set your parameters and run a backtest.');
  const [result, setResult] = useState(null);
  const [page, setPage] = useState(0);

  useEffect(() => {
    api('/api/coverage').then((data) => {
      setCoverage(data);
      setConfig((current) => ({ ...current, start: data.start, end: data.end }));
    }).catch((error) => setCoverageError(error.message));
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('sensex-theme', theme);
  }, [theme]);

  async function run(event) {
    event.preventDefault();
    if (!coverage || busy) return;
    if (config.start > config.end) {
      setStatus('The end date must be on or after the start date.');
      return;
    }
    const settings = Object.fromEntries(Object.entries(config).map(([key, value]) => (
      [key, ['start', 'end', 'optionType', 'emaCondition', 'strategy', 'confirmationEnabled', 'reentryOnStop', 'addonEnabled', 'straddleEntryTime', 'straddleExitTime', 'straddleExitMode'].includes(key) ? value : Number(value)]
    )));
    setBusy(true);
    setStatus('Running the selected configuration. Full-history runs may take a minute.');
    try {
      const data = await api('/api/backtest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings),
      });
      setResult(data);
      setChartRuns([data]);
      setPage(0);
      setStatus(settings.strategy === 'straddle' ? settings.start + ' to ' + settings.end + ' · ATM straddle · ' + settings.straddleEntryTime + ' entry / ' + (settings.straddleExitMode === 'expiry' ? 'expiry 15:15' : settings.straddleExitTime + ' next-session') + ' exit (IST)' : [
        settings.start + ' to ' + settings.end, settings.timeframe + 'm',
        'EMA ' + settings.emaPeriod + ' ' + settings.emaCondition + ' SMA ' + settings.smaPeriod,
        settings.strategy === 'premium'
          ? settings.optionType + ' · Option premium · ATM ' + (settings.strikeOffset >= 0 ? '+' : '') + settings.strikeOffset + ' pts'
          : settings.optionType + ' · ATM ' + (settings.strikeOffset >= 0 ? '+' : '') + settings.strikeOffset,
      ].join(' · '));
    } catch (error) {
      setStatus('Run failed. ' + error.message + (result ? ' Results below are from the previous run.' : ''));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header className="masthead">
        <a className="brand" href="/" aria-label="SENSEX Backtester home">
          <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>SENSEX <span>Backtester</span>
        </a>
        <nav className="screen-nav" aria-label="Backtester screens">
          <button type="button" aria-pressed={screen === 'backtest'}
            onClick={() => setScreen('backtest')}>Backtest</button>
          <button type="button" aria-pressed={screen === 'combined'}
            onClick={() => setScreen('combined')}>Combined Backtest</button>
          <button type="button" aria-pressed={screen === 'chart'}
            onClick={() => setScreen('chart')}>SENSEX Chart</button>
          <button type="button" aria-pressed={screen === 'options'}
            onClick={() => setScreen('options')}>Option Prices</button>
        </nav>
        <button className="secondary" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? 'Light theme' : 'Dark theme'}
        </button>
      </header>
      <main>
        <div hidden={screen !== 'combined'}><CombinedBacktest coverage={coverage} api={api} onChartRuns={setChartRuns} /></div>
        {screen === 'chart' && <SensexChart coverage={coverage} api={api} runs={chartRuns} theme={theme} />}
        {screen === 'options' && <OptionPrices coverage={coverage} api={api} />}
        <div hidden={screen !== 'backtest'}>
        <div className="page-title">
          <div><p className="eyebrow">HISTORICAL SIMULATION</p><h1>Strategy backtest</h1></div>
          <p className="coverage" role="status">{coverage
            ? 'Data available ' + coverage.start + ' to ' + coverage.end
            : coverageError || 'Checking market data…'}</p>
        </div>
        <div className="workspace">
          <StrategyForm {...{ config, setConfig, coverage, busy }} onRun={run} />
          <Results {...{ result, theme, page, setPage, status, busy }} />
        </div>
        </div>
      </main>
    </>
  );
}

createRoot(document.getElementById('root')).render(<App />);

