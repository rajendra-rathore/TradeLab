import React, { useState } from 'react';

const price = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat('en-IN');
const fields = [
  ['minute', 'Time (IST)'], ['open', 'Open'], ['high', 'High'], ['low', 'Low'],
  ['close', 'Close'], ['volume', 'Volume'], ['open_interest', 'Open interest'],
];

export default function OptionPrices({ coverage, api }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function search(event) {
    event.preventDefault();
    if (busy) return;
    const query = new URLSearchParams(new FormData(event.currentTarget));
    setBusy(true);
    setResult(null);
    setError('');
    try {
      const data = await api('/api/option-prices?' + query.toString());
      setResult({ ...data, day: query.get('date'), expiry: query.get('expiry'),
        strike: query.get('strike'), side: query.get('type') });
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy(false);
    }
  }

  let status = 'Enter a trading date and contract to view its one-minute bars.';
  if (busy) status = 'Loading option prices…';
  if (error) status = error;
  if (result?.status === 'no_trading_date') status = 'No options data is available for ' + result.day + '.';
  if (result?.status === 'no_contract') {
    status = 'No bars recorded on ' + result.day + ' for the ' + result.expiry
      + ' expiry, ' + result.strike + ' strike, ' + result.side + '.';
  }
  if (result?.bars.length) {
    const bars = result.bars;
    status = result.ticker + ' · ' + result.day + ' · ' + count.format(bars.length)
      + ' recorded bars · ' + bars[0].minute + '–' + bars.at(-1).minute + ' IST';
  }

  return (
    <>
      <div className="page-title">
        <div><p className="eyebrow">HISTORICAL MARKET DATA</p><h1>Option prices</h1></div>
        {coverage && <p className="coverage">Data available {coverage.start} to {coverage.end}</p>}
      </div>
      <form className="panel option-search" onSubmit={search}>
        <label>Trading date<input type="date" name="date" required min={coverage?.start}
          max={coverage?.end} defaultValue={coverage?.end} /></label>
        <label>Expiry date<input type="date" name="expiry" required /></label>
        <label>Strike price<input type="number" name="strike" min="1" max="1000000000"
          step="1" placeholder="75000" required /></label>
        <label>Option type<select name="type" defaultValue="CE">
          <option value="CE">CE (Call)</option><option value="PE">PE (Put)</option>
        </select></label>
        <button className="primary" type="submit" disabled={busy}>{busy ? 'Loading…' : 'Show prices'}</button>
      </form>
      <section className="panel option-results" aria-labelledby="option-bars">
        <div className="section-head">
          <div><h2 id="option-bars">One-minute bars</h2><p role="status">{status}</p></div>
          <span className="unit">Premium in ₹</span>
        </div>
        {Boolean(result?.bars.length) && <>
          <p className="run-notes">The table shows recorded bars. Minutes without a quote are omitted.</p>
          <div className="table-scroll option-table" tabIndex={0} aria-label="Recorded option bars">
            <table>
              <thead><tr>{fields.map(([key, label]) =>
                <th key={key} scope="col" className={key === 'minute' ? undefined : 'numeric'}>{label}</th>
              )}</tr></thead>
              <tbody>{result.bars.map((bar) => <tr key={bar.minute + bar.ticker}>{fields.map(([key], index) =>
                <td key={key} className={index ? 'numeric' : undefined}>
                  {index === 0 ? bar[key] : (index <= 4 ? price : count).format(bar[key])}
                </td>
              )}</tr>)}</tbody>
            </table>
          </div>
        </>}
      </section>
    </>
  );
}

