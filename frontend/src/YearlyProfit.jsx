import React from 'react';

const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

export default function YearlyProfit({ months, combined = false, countLabel = 'trades' }) {
  const years = new Map();
  for (const month of months) {
    const year = month.month.slice(0, 4);
    const row = years.get(year) ?? { pnl: 0, trades: 0, ce: 0, pe: 0 };
    row.pnl += month.pnl;
    row.trades += month.trades;
    row.ce += month.ce ?? 0;
    row.pe += month.pe ?? 0;
    years.set(year, row);
  }
  return (
    <section className="panel trade-panel" aria-label="Yearly P&L">
      <div className="section-head"><div>
        <h2>Yearly P&amp;L</h2>
        <p>Realized P&amp;L by exit year, after slippage and before fees</p>
      </div></div>
      <ul className="year-grid">
        {[...years.keys()].sort().reverse().map(year => {
          const { pnl, trades, ce, pe } = years.get(year);
          return <li className="month-card year-card" key={year}>
            <span className="unit">{year}</span>
            <strong className={pnl < 0 ? 'negative' : pnl > 0 ? 'positive' : undefined}>{money.format(pnl)}</strong>
            {combined && <span className="unit">CE {money.format(ce)} · PE {money.format(pe)}</span>}
            <span className="unit">{trades} closed {countLabel}</span>
          </li>;
        })}
      </ul>
    </section>
  );
}

