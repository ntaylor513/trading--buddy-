// netlify/functions/_ema.js
// -----------------------------------------------------------------------
// Shared logic for the 4-hour EMA crossover alert. Used by
// check-ema-cron.js (sends the alerts) and ema-status.js (fills the
// panel on the page), so both always agree on what counts as a signal.
//
// THE SIGNAL, judged only on a COMPLETED 4-hour bar:
//   1. The fast EMA (8) crosses the slow EMA (21), up or down, and
//   2. that bar's volume is above average.
//
// 4-HOUR BARS: regular session only, split the way TradingView splits a
// US stock's 4h chart: 9:30am-1:30pm ET and 1:30pm-4:00pm ET.
//
// "ABOVE AVERAGE" VOLUME: the second bar is only 2.5 hours long, so
// comparing it with the morning bar would be lopsided. Mornings are
// compared with the last 10 mornings, afternoons with the last 10
// afternoons (20 bars in total).
//
// DATA: Alpaca's free market data plan. It withholds the latest 15
// minutes, so a bar is judged from 16 minutes after it closes.
//
// Env vars needed in Netlify:
//   ALPACA_KEY_ID, ALPACA_SECRET_KEY   from a free Alpaca account
// Optional:
//   EMA_FAST (default 8), EMA_SLOW (default 21)
// -----------------------------------------------------------------------

const ALPACA_BARS = "https://data.alpaca.markets/v2/stocks/bars";
const DATA_DELAY_MS = 16 * 60 * 1000;
const LOOKBACK_DAYS = 120; // ~165 four-hour bars: plenty for EMA 21 to settle
const VOLUME_SESSIONS = 10;
const CHUNK = 3; // symbols per request, so each fits in one 10,000-bar page
const MAX_SYMBOLS = 25;

const OPEN = 9 * 60 + 30;
const MID = 13 * 60 + 30;
const CLOSE = 16 * 60;

const intSetting = (name, fallback) => {
  const n = parseInt(process.env[name], 10);
  return n > 0 ? n : fallback;
};
const settings = () => ({ fast: intSetting("EMA_FAST", 8), slow: intSetting("EMA_SLOW", 21) });

const etFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function etParts(date) {
  const p = {};
  for (const { type, value } of etFormat.formatToParts(date)) p[type] = value;
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    weekday: p.weekday,
    minutes: (Number(p.hour) % 24) * 60 + Number(p.minute),
  };
}

// The exchanges' regular 1pm closes: the day after Thanksgiving,
// Christmas Eve, and July 3 (when the holiday itself is on Tue-Fri).
function sessionClose(day) {
  const [y, m, d] = day.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const early =
    (m === 11 && dow === 5 && d >= 23 && d <= 29) ||
    (m === 12 && d === 24 && dow >= 1 && dow <= 4) ||
    (m === 7 && d === 3 && dow >= 1 && dow <= 4);
  return early ? 13 * 60 : CLOSE;
}

function cleanSymbols(raw) {
  const list = (Array.isArray(raw) ? raw : [])
    .filter((s) => typeof s === "string")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^[A-Z][A-Z.\-]{0,9}$/.test(s));
  return [...new Set(list)].slice(0, MAX_SYMBOLS);
}

async function fetchChunk(symbols, now) {
  const out = {};
  let pageToken = null;
  do {
    const qs = new URLSearchParams({
      symbols: symbols.join(","),
      timeframe: "30Min",
      start: new Date(now - LOOKBACK_DAYS * 86400000).toISOString(),
      end: new Date(now - DATA_DELAY_MS).toISOString(),
      limit: "10000",
      adjustment: "split",
      feed: "sip",
    });
    if (pageToken) qs.set("page_token", pageToken);
    const res = await fetch(`${ALPACA_BARS}?${qs}`, {
      headers: {
        "APCA-API-KEY-ID": process.env.ALPACA_KEY_ID,
        "APCA-API-SECRET-KEY": process.env.ALPACA_SECRET_KEY,
      },
    });
    if (!res.ok) {
      const err = new Error(`Alpaca ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    for (const [sym, bars] of Object.entries(data.bars || {})) {
      out[sym] = (out[sym] || []).concat(bars);
    }
    pageToken = data.next_page_token || null;
  } while (pageToken);
  return out;
}

// Returns { bars: { AAPL: [...] }, failed: ["XYZ"], error: Error|null }.
async function fetchBars(symbols, now) {
  const chunks = [];
  for (let i = 0; i < symbols.length; i += CHUNK) chunks.push(symbols.slice(i, i + CHUNK));
  const result = { bars: {}, failed: [], error: null };
  const load = async (group) => {
    try {
      Object.assign(result.bars, await fetchChunk(group, now));
    } catch (err) {
      // One ticker Alpaca doesn't know rejects its whole group; retry singly.
      if (group.length > 1 && (err.status === 400 || err.status === 422)) {
        await Promise.all(group.map((s) => load([s])));
        return;
      }
      result.failed.push(...group);
      result.error = err;
      console.error(`ema: bars failed for ${group.join(",")}`, err.message);
    }
  };
  await Promise.all(chunks.map(load));
  return result;
}

// Rolls 30-minute bars up into completed regular-session 4-hour bars.
function toFourHour(bars, now) {
  const out = [];
  const cutoff = etParts(new Date(now - DATA_DELAY_MS));
  for (const b of bars) {
    const { day, minutes } = etParts(new Date(b.t));
    const close = sessionClose(day);
    if (minutes < OPEN || minutes >= close) continue;
    const slot = minutes < MID ? "AM" : "PM";
    const end = slot === "AM" ? Math.min(MID, close) : close;
    if (day > cutoff.day || (day === cutoff.day && cutoff.minutes < end)) continue;
    const id = `${day}-${slot}`;
    const last = out[out.length - 1];
    if (last && last.id === id) {
      last.close = b.c;
      last.volume += b.v;
    } else {
      out.push({ id, slot, close: b.c, volume: b.v });
    }
  }
  return out;
}

// Seeded with a simple average, the same way TradingView's ta.ema is.
function ema(values, length) {
  const out = new Array(values.length).fill(null);
  if (values.length < length) return out;
  let prev = values.slice(0, length).reduce((a, b) => a + b, 0) / length;
  out[length - 1] = prev;
  const k = 2 / (length + 1);
  for (let i = length; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function analyze(bars, { fast, slow } = settings()) {
  if (bars.length < slow * 3) return null; // not enough history to trust
  const closes = bars.map((b) => b.close);
  const f = ema(closes, fast);
  const s = ema(closes, slow);
  const i = bars.length - 1;

  const crossAt = (n) => {
    if (n < 1 || s[n - 1] == null || f[n - 1] == null) return null;
    if (f[n - 1] <= s[n - 1] && f[n] > s[n]) return "bullish";
    if (f[n - 1] >= s[n - 1] && f[n] < s[n]) return "bearish";
    return null;
  };
  const volumeRatioAt = (n) => {
    const peers = bars.slice(0, n).filter((b) => b.slot === bars[n].slot).slice(-VOLUME_SESSIONS);
    if (peers.length < VOLUME_SESSIONS) return null;
    const avg = peers.reduce((a, b) => a + b.volume, 0) / peers.length;
    return avg > 0 ? bars[n].volume / avg : null;
  };

  let n = i;
  while (n > 0 && !crossAt(n)) n--;
  const lastCross = crossAt(n)
    ? { direction: crossAt(n), barId: bars[n].id, barsAgo: i - n, volumeRatio: volumeRatioAt(n) }
    : null;
  const volumeRatio = volumeRatioAt(i);

  return {
    barId: bars[i].id,
    close: closes[i],
    fast: f[i],
    slow: s[i],
    trend: f[i] >= s[i] ? "bullish" : "bearish",
    volumeRatio,
    lastCross,
    signal: crossAt(i) && volumeRatio > 1 ? crossAt(i) : null,
  };
}

async function getSignals(symbols, now = Date.now()) {
  const { bars, failed, error } = await fetchBars(symbols, now);
  const results = {};
  for (const sym of symbols) {
    if (bars[sym]) {
      const r = analyze(toFourHour(bars[sym], now));
      if (r) results[sym] = r;
    }
  }
  return { results, failed, error };
}

// The bar that finished within the last two hours, if any. Older ones are
// never alerted on, so nobody gets a stale signal hours after the fact.
function freshBarId(now = Date.now()) {
  const { day, weekday, minutes } = etParts(new Date(now - DATA_DELAY_MS));
  if (weekday === "Sat" || weekday === "Sun") return null;
  const close = sessionClose(day);
  const since = (end) => minutes >= end && minutes < end + 105;
  if (close > MID && since(close)) return `${day}-PM`;
  if (since(Math.min(MID, close))) return `${day}-AM`;
  return null;
}

module.exports = { settings, cleanSymbols, getSignals, freshBarId, toFourHour, analyze, ema, etParts };
