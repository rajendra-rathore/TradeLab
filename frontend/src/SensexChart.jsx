import React, { useEffect, useRef, useState } from 'react';

const number = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const display = (value) => value == null ? '—' : number.format(value);
const clock = (stamp) => stamp?.slice(11, 16);
const minutes = (stamp) => Number(stamp.slice(11,13)) * 60 + Number(stamp.slice(14,16));
const first = 9 * 60 + 15;
const last = 15 * 60 + 30;
const marks = [
  ['Signal', 'signal_time', '#b88bff'],
  ['Entry', 'entry_time', '#27bfa0'],
  ['Exit', 'exit_minute', '#fb8383'],
];

function draw(canvas, candles, events, selectedCandle, selectedTrade, theme) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return null;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  if (!candles.length) return null;
  const css = getComputedStyle(document.documentElement);
  const grid = css.getPropertyValue('--line').trim();
  const muted = css.getPropertyValue('--muted').trim();
  const text = css.getPropertyValue('--text').trim();
  const left = 12, right = width - 74, top = 35, bottom = height - 32;
  const x = m => left + (m - first) / (last - first) * (right - left);
  const values = candles.flatMap(c => [c.high, c.low, c.ema, c.sma]).filter(Number.isFinite);
  const max = Math.max(...values), min = Math.min(...values);
  const padding = Math.max(1, (max - min) * 0.08);
  const high = max + padding, low = min - padding;
  const y = value => top + (high - value) / (high - low) * (bottom - top);
  ctx.font = '11px Segoe UI';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  ctx.strokeStyle = grid;
  ctx.fillStyle = muted;
  for (let i = 0; i <= 5; i++) {
    const value = low + (high - low) * i / 5;
    const position = y(value);
    ctx.beginPath(); ctx.moveTo(left, position); ctx.lineTo(right, position); ctx.stroke();
    ctx.fillText(number.format(value), right + 6, position);
  }
  ctx.textAlign = 'center';
  const ticks = width < 550 ? [first, 690, 840, last] : [first, 600, 660, 720, 780, 840, 900, last];
  for (const minute of ticks) {
    const pos = x(minute);
    ctx.beginPath(); ctx.moveTo(pos, top); ctx.lineTo(pos, bottom); ctx.stroke();
    ctx.fillText(String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2,'0'),
      pos, bottom + 17);
  }
  const candleX = c => (x(minutes(c.start)) + x(minutes(c.completed_at))) / 2;
  const candleWidth = Math.max(1, Math.min(20, (x(minutes(candles[0].completed_at)) - x(minutes(candles[0].start))) * 0.65));
  for (const candle of candles) {
    const center = candleX(candle);
    const color = candle.close >= candle.open ? '#24af90' : '#e66b73';
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.beginPath(); ctx.moveTo(center, y(candle.high)); ctx.lineTo(center, y(candle.low)); ctx.stroke();
    ctx.fillRect(center - candleWidth / 2, Math.min(y(candle.open), y(candle.close)),
      candleWidth, Math.max(1, Math.abs(y(candle.open) - y(candle.close))));
  }
  for (const [key, color] of [['ema', theme === 'dark' ? '#ffc45e' : '#a45d00'], ['sma', theme === 'dark' ? '#69baff' : '#1766aa']]) {
    ctx.beginPath();
    ctx.strokeStyle = color; ctx.lineWidth = 2;
    let connected = false;
    for (const candle of candles) {
      if (candle[key] == null) { connected = false; continue; }
      const center = candleX(candle);
      if (connected) ctx.lineTo(center, y(candle[key]));
      else ctx.moveTo(center, y(candle[key]));
      connected = true;
    }
    ctx.stroke();
  }
  if (selectedCandle) {
    const center = candleX(selectedCandle);
    ctx.strokeStyle = muted; ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(center, top); ctx.lineTo(center, bottom); ctx.stroke();
    ctx.setLineDash([]);
  }
  for (const event of events) {
    const xpos = x(minutes(event.time));
    const ypos = 8 + event.lane * 9;
    ctx.globalAlpha = selectedTrade == null || selectedTrade === event.index ? 1 : 0.35;
    ctx.fillStyle = event.color;
    ctx.strokeStyle = event.color; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(xpos, ypos); ctx.lineTo(xpos, bottom); ctx.stroke();
    ctx.fillRect(xpos - 3, ypos - 3, 6, 6);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = text;
  return { left, right };
}

function eventsOn(trades, day) {
  return trades.flatMap((trade, index) => marks.flatMap(([name, key, color], lane) =>
    trade[key]?.startsWith(day) && minutes(trade[key]) >= first && minutes(trade[key]) <= last
      ? [{ name, time: trade[key], ticker: trade.ticker, color, lane, index,
          premium: key === 'entry_time' ? trade.entry_premium : key === 'exit_minute' ? trade.exit_premium : null }]
      : []
  )).sort((a,b) => a.time.localeCompare(b.time) || a.lane - b.lane);
}

export default function SensexChart({ coverage, api, runs, theme }) {
  const [side, setSide] = useState(0);
  const run = runs[side];
  const trades = run?.trades ?? [];
  const [selected, setSelected] = useState('');
  const [query, setQuery] = useState(null);
  const settings = run?.summary?.settings;
  const params = {
    timeframe: settings?.timeframe ?? 15, ema: settings?.ema_period ?? 9, sma: settings?.sma_period ?? 26,
  };
  const defaultDay = trades[0]?.entry_time.slice(0,10) ?? coverage?.end ?? '';
  const [candles, setCandles] = useState([]);
  const [loadedQuery, setLoadedQuery] = useState(null);
  const [activeCandle, setActiveCandle] = useState(null);
  const [message, setMessage] = useState('');
  const canvas = useRef(null);
  const layout = useRef(null);
  const dateField = useRef(null);
  const form = useRef(null);
  const activeQuery = query ?? (defaultDay ? { date: defaultDay, ...params } : null);
  const day = loadedQuery?.date ?? '';
  const events = day ? eventsOn(trades, day) : [];
  const selectedTrade = selected === '' ? null : trades[Number(selected)];
  const spotSignal = run && run.summary?.strategy !== 'premium' && run.summary?.strategy !== 'straddle';
  const verify = spotSignal && settings && loadedQuery &&
    settings.timeframe === Number(loadedQuery.timeframe) && settings.ema_period === Number(loadedQuery.ema) &&
    settings.sma_period === Number(loadedQuery.sma);

  useEffect(() => {
    if (!activeQuery) return undefined;
    let canceled = false;
    setMessage('Loading spot candles…');
    setCandles([]);
    setLoadedQuery(null);
    setActiveCandle(null);
    api('/api/sensex-chart?' + new URLSearchParams(activeQuery)).then(data => {
      if (canceled) return;
      setCandles(data.candles);
      setLoadedQuery(activeQuery);
      setMessage(data.candles.length ? '' : 'No complete spot candles for this date and timeframe.');
    }).catch(error => { if (!canceled) setMessage(error.message); });
    return () => { canceled = true; };
  }, [activeQuery?.date, activeQuery?.timeframe, activeQuery?.ema, activeQuery?.sma, api]);

  useEffect(() => {
    const element = canvas.current;
    function redraw() {
      layout.current = draw(element, candles, events, activeCandle, selected === '' ? null : Number(selected), theme);
    }
    redraw();
    const observer = new ResizeObserver(redraw);
    observer.observe(element);
    return () => observer.disconnect();
  }, [candles, day, activeCandle, selected, side, theme]);

  function load(event) {
    event.preventDefault();
    setQuery(Object.fromEntries(new FormData(event.currentTarget)));
  }
  function jump(stamp) {
    if (!stamp) return;
    dateField.current.value = stamp.slice(0, 10);
    setQuery(Object.fromEntries(new FormData(form.current)));
  }
  function chooseTrade(index) {
    setSelected(index);
    if (index !== '') jump(trades[Number(index)].signal_time ?? trades[Number(index)].entry_time);
  }
  function hover(event) {
    if (!layout.current || !candles.length) return;
    const { left, right } = layout.current;
    const cursor = event.clientX - event.currentTarget.getBoundingClientRect().left;
    if (cursor < left || cursor > right) { setActiveCandle(null); return; }
    const minute = first + (cursor - left) / (right - left) * (last - first);
    const c = candles.find(c => minutes(c.start) <= minute && minute < minutes(c.completed_at));
    setActiveCandle(c ?? null);
  }
  const signalCandle = verify && selectedTrade?.signal_time.startsWith(day)
    ? candles.find(c => c.completed_at === selectedTrade.signal_time)
    : null;
  const candle = activeCandle ?? signalCandle;
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">HISTORICAL MARKET DATA</p><h1>SENSEX Chart</h1></div></div>
      <form className="panel chart-config" onSubmit={load} ref={form} key={side + '|' + defaultDay}>
        <label>Trading date<input name="date" type="date" required ref={dateField}
          min={coverage?.start} max={coverage?.end} defaultValue={defaultDay} /></label>
        <label>Timeframe (min)<input name="timeframe" type="number" required min="1" max="375" defaultValue={params.timeframe} /></label>
        <label>EMA period<input name="ema" type="number" required min="1" max="10000" defaultValue={params.ema} /></label>
        <label>SMA period<input name="sma" type="number" required min="1" max="10000" defaultValue={params.sma} /></label>
        <button type="submit" className="primary">Load chart</button>
      </form>
      <section className="panel trade-panel chart-lens" aria-label="Trades on the SENSEX chart">
        <div className="chart-trade-controls">
          {runs.length > 1 && <label>Combined backtest side<select value={side} onChange={e => {
            setSide(Number(e.target.value)); setSelected(''); setQuery(null);
          }}>{runs.map((r, i) => <option key={i} value={i}>{r.summary.option_type}</option>)}</select></label>}
          <label>Trade from latest backtest<select value={selected} onChange={e => chooseTrade(e.target.value)}>
            <option value="">All trades on chart date</option>
            {trades.map((trade,i) => <option key={i} value={i}>{trade.entry_time.slice(0,16)} · {trade.ticker}</option>)}
          </select></label>
          {selectedTrade && <div className="chart-jumps">
            {marks.map(([name,key]) => <button key={key} type="button" className="secondary"
              onClick={() => jump(selectedTrade[key])}>{name} day</button>)}
          </div>}
        </div>
        <p className="description" role="status">{!run
          ? 'Run a backtest to add trade markers.'
          : run.summary?.strategy === 'premium'
            ? 'Markers are from the option-premium strategy. The lines show spot moving averages for reference.'
            : run.summary?.strategy === 'straddle'
              ? 'Markers show the scheduled straddle. The lines show spot moving averages for reference.'
              : verify ? ('Moving-average settings match the primary timeframe.' + (run.summary.confirmation_timeframe ? ' Confirmation also used the current ' + run.summary.confirmation_timeframe + '-minute candle as of each primary close.' : ''))
                : 'Use the backtest’s timeframe and periods to verify its spot signal.'}</p>
        <div className="chart-legend">
          <span className="chart-ema">EMA {loadedQuery?.ema ?? params.ema}</span>
          <span className="chart-sma">SMA {loadedQuery?.sma ?? params.sma}</span>
          {marks.map(([name,,color]) => <span key={name} style={{borderColor:color}}>{name}</span>)}
        </div>
        <p className="chart-readout" aria-live="off">{candle
          ? (clock(candle.start) + '–' + clock(candle.completed_at) + ' IST · O ' + display(candle.open) + ' · H ' + display(candle.high)
            + ' · L ' + display(candle.low) + ' · C ' + display(candle.close) + ' · EMA ' + display(candle.ema) + ' · SMA ' + display(candle.sma)
            + (candle.ema != null && candle.sma != null
              ? ' · EMA ' + (candle.ema > candle.sma ? 'above' : candle.ema < candle.sma ? 'below' : 'equal to') + ' SMA' : ''))
          : (message || 'Hover over a candle to inspect its close and moving averages.')}</p>
        <canvas className="sensex-canvas" ref={canvas} role="img"
          aria-label="SENSEX spot candles with EMA, SMA, and historical backtest markers"
          onPointerMove={hover} onPointerLeave={() => setActiveCandle(null)} />
        {events.length > 0 && <div className="table-scroll chart-events"><table>
          <thead><tr><th>Event</th><th>Time (IST)</th><th>Contract</th><th className="numeric">Option fill</th></tr></thead>
          <tbody>{events.filter(e => selected === '' || Number(selected) === e.index).map(e =>
            <tr key={e.index + e.name}><td>{e.name}</td><td>{clock(e.time)}</td><td>{e.ticker}</td><td className="numeric">{display(e.premium)}</td></tr>
          )}</tbody>
        </table></div>}
      </section>
    </>
  );
}

