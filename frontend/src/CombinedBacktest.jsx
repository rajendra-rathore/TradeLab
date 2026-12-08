import React, { useState } from 'react';
import { MonthlyAverage } from './MonthlyProfit.jsx';
import AddonSettings, { addonDefaults } from './AddonSettings.jsx';
import TimeframeConfirmation, { confirmationDefaults } from './TimeframeConfirmation.jsx';
import YearlyProfit from './YearlyProfit.jsx';

const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const fields = [
  ['timeframe', 'Timeframe (min)', 1, 375, 1],
  ['emaPeriod', 'EMA period', 1, 10000, 1],
  ['smaPeriod', 'SMA period', 1, 10000, 1],
  ['strikeOffset', 'ATM offset (pts)', -100000, 100000, 100],
  ['lots', 'Lots (20 units each)', 1, 10000, 1],
  ['capital', 'Starting capital (₹)', 1, 1000000000000, 1],
  ['stopPct', 'Stop loss (%)', 0.01, 10000, 0.01],
  ['targetPct', 'Target (%)', 0.01, 99.99, 0.01],
  ['entrySlippagePct', 'Entry slippage (%)', 0, 99.99, 0.01],
  ['exitSlippagePct', 'Exit slippage (%)', 0, 100000, 0.01],
  ['entryDelayMinutes', 'Entry delay (minutes)', 0, 360, 1],
  ['exitCheckDelayMinutes', 'Stop/target delay after 09:15 (min)', 0, 360, 1],
];
const common = { ...addonDefaults, ...confirmationDefaults, timeframe: 15, emaPeriod: 9, smaPeriod: 26, lots: 30, capital: 5000000,
  stopPct: 40, targetPct: 80, entrySlippagePct: 0.8, exitSlippagePct: 0.8, exitCheckDelayMinutes: 2, reentryOnStop: false, entryDelayMinutes: 0 };
const defaults = {
  ce: { ...common, emaCondition: 'below', strikeOffset: -500 },
  pe: { ...common, emaCondition: 'above', strikeOffset: 500 },
};

function Side({ side, settings, set }) {
  const update = (event) => set({ ...settings, [event.target.name]: event.target.value });
  return (
    <fieldset className="panel combined-side">
      <legend>{side}</legend>
      <div className="combined-inputs">
        <label>EMA condition<select name="emaCondition" value={settings.emaCondition} onChange={update}>
          <option value="below">EMA below SMA</option><option value="above">EMA above SMA</option>
        </select></label>
        {fields.map(([name, label, min, max, step]) => <label key={name}>
          {label}<input required type="number" {...{ name, min, max, step }} value={settings[name]} onChange={update} />
        </label>)}
      </div>
      <label className="reentry-control">
        <input type="checkbox" name="reentryOnStop" checked={settings.reentryOnStop}
          onChange={(event) => set({ ...settings, reentryOnStop: event.target.checked })} />
        Re-enter once after stop-loss
      </label>
      <TimeframeConfirmation config={settings} setConfig={set} />
      <AddonSettings config={settings} setConfig={set} />
    </fieldset>
  );
}

function PeriodTable({ title, rows, daily = false }) {
  return (
    <section className="panel trade-panel">
      <div className="section-head">
        <h2>{title}</h2>
        {!daily && <MonthlyAverage total={rows.reduce((total, row) => total + row.combined_pnl, 0)} months={rows.length} />}
      </div>
      <div className="table-scroll combined-table" tabIndex={0} aria-label={title}>
        <table>
          <thead><tr>
            <th scope="col">{daily ? 'Exit date (IST)' : 'Exit month'}</th>
            {['CE P&L', 'PE P&L', 'Combined P&L', 'CE closed', 'PE closed', 'Cumulative P&L',
              ...(daily ? ['Closing equity', 'Drawdown'] : [])].map(label =>
              <th className="numeric" scope="col" key={label}>{label}</th>)}
          </tr></thead>
          <tbody>{rows.map(row => (
            <tr key={row.period}>
              <th scope="row">{row.period}</th>
              {['ce_pnl', 'pe_pnl', 'combined_pnl', 'ce_count', 'pe_count', 'cumulative_pnl',
                ...(daily ? ['equity', 'drawdown'] : [])].map(key =>
                <td key={key} className={'numeric ' + (row[key] < 0 ? 'negative' : '')}>
                  {key.endsWith('_count') ? row[key] : money.format(row[key])}
                </td>)}
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}

function Report({ data }) {
  const combinedPnl = data.ce_pnl + data.pe_pnl;
  const closedTrades = data.ce_count + data.pe_count;
  const avgProfit = combinedPnl > 0 && closedTrades > 0 ? combinedPnl / closedTrades : null;
  return (
    <section className="results" aria-labelledby="combined-results">
      <h2 id="combined-results">Combined results</h2>
      <div className="metrics combined-metrics">
        {[['CE realized P&L', data.ce_pnl], ['PE realized P&L', data.pe_pnl],
          ['Combined realized P&L', combinedPnl], ['Average profit per trade', avgProfit], ['Starting capital', data.capital]].map(([label, value]) => (
          <article className="panel metric" key={label}><span>{label}</span>
            <strong className={value < 0 ? 'negative' : undefined}>{value == null ? '—' : money.format(value)}</strong>
          </article>
        ))}
      </div>
      <p className="run-notes">{data.ce_count} CE and {data.pe_count} PE trades closed. Includes configured slippage and excludes fees and unrealized P&L.
        {data.open_positions.length > 0 && ' Open at the end of the run: ' + data.open_positions.join(', ') + '.'}</p>
      <section className="panel trade-panel" aria-labelledby="combined-drawdown">
        <h2 id="combined-drawdown">Combined drawdown</h2>
        <div className="table-scroll"><table>
          <thead><tr>{['Basis', 'Max drawdown', '% of peak', 'Peak (IST)', 'Trough (IST)',
            'Peak to trough', 'Recovery (IST)', 'Trough to recovery'].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{[['Trade exits grouped by minute', data.minute_drawdown], ['End of trading day', data.daily_drawdown]]
            .map(([basis, detail]) => (
              <tr key={basis}>
                <th scope="row">{basis}</th>
                <td className="negative">{money.format(detail?.amount ?? 0)}</td>
                <td>{(detail?.percent ?? 0).toFixed(2)}%</td>
                <td>{detail?.peak_at ?? '—'}</td><td>{detail?.trough_at ?? '—'}</td>
                <td>{detail ? detail.drawdown_days + ' days' : '—'}</td>
                <td>{detail ? detail.recovered_at ?? 'Unrecovered' : '—'}</td>
                <td>{detail?.recovery_days != null ? detail.recovery_days + ' days' : '—'}</td>
              </tr>
            ))}</tbody>
        </table></div>
      </section>
      <YearlyProfit combined months={data.monthly.map(month => ({
        month: month.period, pnl: month.combined_pnl, ce: month.ce_pnl, pe: month.pe_pnl,
        trades: month.ce_count + month.pe_count,
      }))} />
      <PeriodTable title="Monthly P&L" rows={data.monthly} />
      <PeriodTable title="Daily P&L" rows={data.daily} daily />
    </section>
  );
}

export default function CombinedBacktest({ coverage, api, onChartRuns }) {
  const [ce, setCE] = useState(defaults.ce);
  const [pe, setPE] = useState(defaults.pe);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState(null);
  const [status, setStatus] = useState('');
  const serialize = (side) => Object.fromEntries(Object.entries(side).map(([k, v]) =>
    [k, k === 'emaCondition' || k === 'reentryOnStop' || k === 'addonEnabled' || k === 'confirmationEnabled' ? v : Number(v)]));

  async function run(event) {
    event.preventDefault();
    if (busy || !coverage) return;
    const form = new FormData(event.currentTarget);
    const [start, end] = [form.get('start'), form.get('end')];
    if (start > end) {
      setStatus('The end date must be on or after the start date.');
      return;
    }
    setBusy(true);
    setStatus('Running CE and PE backtests…');
    setData(null);
    try {
      const response = await api('/api/backtest', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strategy: 'combined', start, end, ce: serialize(ce), pe: serialize(pe) }),
      });
      setData(response);
      onChartRuns(response.chart_runs ?? []);
      setStatus('Results for ' + start + ' to ' + end + '.');
    } catch (error) {
      setStatus('Run failed. ' + error.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-title"><div><p className="eyebrow">HISTORICAL SIMULATION</p>
        <h1>Combined CE and PE backtest</h1></div></div>
      <form className="panel settings combined-config" onSubmit={run}>
        <div className="combined-dates" key={coverage?.start}>
          <label>Start date<input required name="start" type="date" min={coverage?.start}
            max={coverage?.end} defaultValue={coverage?.start} /></label>
          <label>End date<input required name="end" type="date" min={coverage?.start}
            max={coverage?.end} defaultValue={coverage?.end} /></label>
        </div>
        <div className="combined-sides">
          <Side side="CALL (CE)" settings={ce} set={setCE} />
          <Side side="PUT (PE)" settings={pe} set={setPE} />
        </div>
        <div className="combined-actions">
          <p role="status" className="description">{status || 'Each side runs independently over the same dates.'}</p>
          <button className="primary" disabled={!coverage || busy}>{busy ? 'Running…' : 'Run combined backtest'}</button>
        </div>
      </form>
      {data && <Report data={data} />}
    </>
  );
}

