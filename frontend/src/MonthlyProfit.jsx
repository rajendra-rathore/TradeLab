import React from 'react';
import YearlyProfit from './YearlyProfit.jsx';

const monthLabel = new Intl.DateTimeFormat('en-IN', {
  month: 'short', year: 'numeric', timeZone: 'UTC',
});
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const integer = new Intl.NumberFormat('en-IN');

export function monthlyResults({ summary, trades }) {
  const start = summary.start.slice(0, 7);
  const end = summary.end.slice(0, 7);
  const months = new Map();
  const cursor = new Date(start + '-01T00:00:00Z');
  for (let month = start; month <= end; month = cursor.toISOString().slice(0, 7)) {
    months.set(month, { month, trades: 0, pnl: 0 });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  for (const trade of trades) {
    const row = months.get(trade.exit_minute.slice(0, 7));
    if (!row) continue;
    row.trades++;
    row.pnl += trade.gross_pnl_inr;
  }
  return [...months.values()].reverse();
}

export function MonthlyAverage({ total, months }) {
  const average = months ? total / months : null;
  return (
    <div className="monthly-average">
      <span className="unit">Average monthly P&amp;L</span>
      <strong className={average < 0 ? 'negative' : average > 0 ? 'positive' : undefined}>
        {average == null ? '—' : currency.format(average)}
      </strong>
    </div>
  );
}

export default function MonthlyProfit({ result }) {
  if (!result) return null;
  const months = monthlyResults(result);
  const scale = Math.max(1, ...months.map(({ pnl }) => Math.abs(pnl)));
  return (
    <>
    <YearlyProfit months={months} countLabel={result.summary.strategy === 'straddle' ? 'legs' : 'trades'} />
    <section className="panel trade-panel" aria-labelledby="monthly-profit-title">
      <div className="section-head">
        <div>
          <h2 id="monthly-profit-title">Monthly P&amp;L</h2>
          <p>Realized P&amp;L by exit month, after slippage and before fees</p>
        </div>
        {result.summary.strategy !== 'straddle' &&
          <MonthlyAverage total={months.reduce((sum, month) => sum + month.pnl, 0)} months={months.length} />}
      </div>
      <ul className="month-grid"
 aria-label="Monthly profit and loss, most recent first">
        {months.map(({ month, trades, pnl }) => {
          const tone = pnl > 0 ? 'positive' : pnl < 0 ? 'negative' : '';
          const label = result.summary.strategy === 'straddle' ? 'legs' : 'trades';
          return (
            <li className="month-card" key={month}>
              <span className="unit">{monthLabel.format(new Date(month + '-01T00:00:00Z'))}</span>
              <strong className={tone}>{currency.format(pnl)}</strong>
              <span className="unit">{integer.format(trades)} closed {label}</span>
              <span aria-hidden="true" className="month-bar">
                <span className={tone} style={{ width: (Math.abs(pnl) / scale * 100) + '%' }} />
              </span>
            </li>
          );
        })}
      </ul>
    </section>
    </>
  );
}
