// Theta Harvest Guard — live bot for predicted-options-all-week-01 (Node 22+, stdlib only).
//
// Strategy in one paragraph: defined-risk LONG options only (never naked short,
// never a sell larger than the held long quantity), bought in small staged
// tranches and held briefly, because the score is annualized MPPM(gamma=10):
// variance is penalised at (gamma/2)*sigma^2, so a small, delta-offset book
// beats a concentrated directional bet even when the latter has higher raw
// upside. Each US session buys one near-the-money call on the strongest-trend
// underlying and one near-the-money put on the weakest (a cross-underlying,
// delta-offset long-gamma pair), and exits the previous session's pair, so
// concurrent premium at risk stays around 2-3% of equity (hard cap 7%,
// per-order cap 1.5%, far under the race's 25%-per-order limit). A Deribit
// BTC/ETH USDC tranche (~0.55% of equity premium) alternates daily and takes
// the side opposite the US pair's net delta. US listed fills put the window
// on the NYSE 252-day grid; Deribit-only would be signed on the 365-day grid.
//
// Quotes (predicted.gg serves none): CBOE delayed option chains (bid/ask/
// delta/IV, ~15 min delayed) for US contracts, Yahoo Finance chart closes for
// underlying trend, Deribit public get_instruments + ticker for crypto
// options. A symbol with no fresh, sane quote is skipped, never guessed.
// US buys/sells are market orders because the CBOE quote is delayed — a limit
// capped off a stale ask would mostly miss fills; the venue's own spread
// rules (refuse >10% of mid) bound execution quality, and contract choice
// already requires spread <= 8% of mid. Deribit quotes are live, so Deribit
// buys use a limit at ask*1.02 and routine sells bid*0.98; final flatten is
// market on both venues so the book is flat before the deadline.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required live), STATE_FILE, ONCE=1,
// DRY_RUN=1 (no account fetch, no orders; prints the next tranche plan from
// live public quotes), POLL_INTERVAL_SEC, PREDICTED_API_URL/CT_API_URL.
// No secrets are committed; the state file is gitignored.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SLUG = 'predicted-options-all-week-01';
export const US_SESSIONS = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'];
export const DERIBIT_DAYS = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-02'];
export const DEADLINE_UTC = Date.parse('2027-01-04T21:30:00Z');
export const UNDERLYINGS = ['QQQ', 'IWM', 'AAPL', 'MSFT', 'SPY'];
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const OCC_RE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const DERIBIT_RE = /^(BTC|ETH)_USDC-\d{1,2}[A-Z]{3}\d{2}-\d+(?:d\d+)?-[CP]$/;

// ---------- pure helpers (unit-tested) ----------

/** OCC symbol, e.g. occSymbol('AAPL','2027-01-15','C',345) -> 'AAPL270115C00345000'. */
export function occSymbol(underlying, expiryIso, type, strike) {
  const [y, m, d] = expiryIso.split('-');
  const strike8 = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${y.slice(2)}${m}${d}${type}${strike8}`;
}

/** Parse a CBOE option field; returns null for adjusted/prefixed symbols (e.g. B1SPY...). */
export function parseCboeOption(field) {
  if (!OCC_RE.test(field)) return null;
  const m = field.match(/^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/);
  return {
    symbol: field,
    underlying: m[1],
    expiry: `20${m[2]}-${m[3]}-${m[4]}`,
    type: m[5],
    strike: Number(m[6]) / 1000,
  };
}

/**
 * Pick a near-the-money contract from a CBOE chain: earliest expiry on/after
 * minExpiry, |delta| in [0.32, 0.68], ask >= 0.80 (avoid fee/spread churn on
 * tiny premium), spread <= 8% of mid, strike within 4% of spot. Prefers the
 * strike closest to spot, then tighter spread. Null when nothing qualifies.
 */
export function pickContract(chain, spot, type, minExpiry = '2027-01-15') {
  if (!Number.isFinite(spot) || spot <= 0) return null;
  const rows = [];
  for (const o of chain ?? []) {
    const p = parseCboeOption(String(o.option ?? ''));
    if (!p || p.type !== type || p.expiry < minExpiry) continue;
    const bid = Number(o.bid), ask = Number(o.ask), delta = Number(o.delta);
    if (!(bid > 0) || !(ask >= 0.8) || ask < bid) continue;
    const mid = (bid + ask) / 2;
    if ((ask - bid) / mid > 0.08) continue;
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.32 || Math.abs(delta) > 0.68) continue;
    if (Math.abs(p.strike - spot) / spot > 0.04) continue;
    rows.push({ ...p, bid, ask, mid, delta, iv: Number(o.iv) || null,
      openInterest: Number(o.open_interest) || 0, volume: Number(o.volume) || 0 });
  }
  if (!rows.length) return null;
  const earliest = rows.map((r) => r.expiry).sort()[0];
  return rows
    .filter((r) => r.expiry === earliest)
    .sort((a, b) =>
      Math.abs(a.strike - spot) - Math.abs(b.strike - spot) ||
      (a.ask - a.bid) / a.mid - (b.ask - b.bid) / b.mid)[0];
}

/** Trend score from daily closes: 10-day momentum + distance above 20-day SMA. */
export function momentumScore(closes) {
  const xs = (closes ?? []).filter((x) => Number.isFinite(x) && x > 0);
  if (xs.length < 21) return null;
  const last = xs[xs.length - 1];
  const sma20 = xs.slice(-20).reduce((a, b) => a + b, 0) / 20;
  const mom10 = last / xs[xs.length - 11] - 1;
  return mom10 + (last / sma20 - 1);
}

/** Floor a quantity to the venue step, as a decimal string. */
export function floorQty(qty, step) {
  const decimals = step >= 1 ? 0 : String(step).split('.')[1].length;
  return (Math.floor(qty / step + 1e-9) * step).toFixed(decimals);
}

/** Deribit limit price: buy ask*1.02, sell bid*0.98, rounded to cents. */
export function limitPrice(side, bid, ask) {
  const raw = side === 'buy' ? ask * 1.02 : bid * 0.98;
  return (Math.round(raw * 100) / 100).toFixed(2);
}

/** ET calendar parts for a Date, via Intl (handles EST/EDT). */
export function etParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** True inside the US trading window we allow: session day, 09:35-15:55 ET. */
export function inUsWindow(date = new Date()) {
  const { date: d, minutes } = etParts(date);
  return US_SESSIONS.includes(d) && minutes >= 9 * 60 + 35 && minutes <= 15 * 60 + 55;
}

/** Premium at risk of open entries, in dollars. */
export function premiumAtRisk(entries) {
  return Object.values(entries ?? {}).reduce(
    (sum, e) => sum + e.entryPremium * e.qty * (e.venue === 'us' ? 100 : 1), 0);
}

// ---------- state ----------

function loadState(path) {
  if (existsSync(path)) {
    try {
      const s = JSON.parse(readFileSync(path, 'utf8'));
      if (Number.isInteger(s.seq) && s.tranches && s.entries) return s;
    } catch { /* fall through to fresh state */ }
  }
  // seq starts at the clock so a lost state file still cannot reuse an id.
  return { seq: Math.floor(Date.now() / 1000), tranches: {}, entries: {} };
}

function saveState(path, state) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---------- HTTP ----------

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (theta-harvest-guard)', ...(init.headers ?? {}) },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}

function apiJson(cfg, path, init = {}) {
  return fetchJson(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
  }, 30_000);
}

// ---------- market data ----------

async function yahooCloses(symbol) {
  const doc = await fetchJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=3mo&interval=1d`);
  const result = doc?.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  return { closes: closes.filter((x) => Number.isFinite(x)),
    spot: Number(result?.meta?.regularMarketPrice) || closes.at(-1) };
}

/** CBOE delayed chain; timestamp is UTC. Returns null if stale (>75 min). */
async function cboeChain(symbol, { allowStale = false } = {}) {
  const doc = await fetchJson(
    `https://cdn.cboe.com/api/global/delayed_quotes/options/${symbol}.json`,
    { headers: { referer: 'https://www.cboe.com/' } }, 30_000);
  const ts = Date.parse(`${String(doc.timestamp).replace(' ', 'T')}Z`);
  const ageMin = (Date.now() - ts) / 60_000;
  if (!allowStale && (!Number.isFinite(ageMin) || ageMin > 75 || ageMin < -10)) {
    console.warn(`CBOE ${symbol} quote stale (${Math.round(ageMin)} min); skipping symbol`);
    return null;
  }
  return { spot: Number(doc.data.current_price), options: doc.data.options ?? [],
    iv30: Number(doc.data.iv30) || null, ageMin };
}

async function deribitInstruments() {
  const doc = await fetchJson(
    'https://www.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=option&expired=false',
    {}, 30_000);
  return (doc.result ?? []).filter((i) =>
    /^(BTC|ETH)_USDC-/.test(i.instrument_name) && i.is_active);
}

async function deribitTicker(symbol) {
  const doc = await fetchJson(
    `https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const r = doc.result ?? {};
  return { bid: Number(r.best_bid_price), ask: Number(r.best_ask_price),
    mark: Number(r.mark_price), index: Number(r.index_price),
    delta: Number(r.greeks?.delta), openInterest: Number(r.open_interest) || 0 };
}

/**
 * Choose a liquid Deribit contract: expiry >= 2027-01-29, strike nearest the
 * index, then confirm a two-sided ticker with spread <= 10% of mid.
 */
async function pickDeribit(instruments, coin, type) {
  const minExpiry = Date.parse('2027-01-29T00:00:00Z');
  const candidates = instruments
    .filter((i) => i.instrument_name.startsWith(`${coin}_USDC-`) &&
      i.option_type === (type === 'C' ? 'call' : 'put') &&
      i.expiration_timestamp >= minExpiry)
    .sort((a, b) => a.expiration_timestamp - b.expiration_timestamp);
  if (!candidates.length) return null;
  const earliest = candidates[0].expiration_timestamp;
  const sameExpiry = candidates.filter((i) => i.expiration_timestamp === earliest);
  const probe = await deribitTicker(sameExpiry[0].instrument_name);
  if (!(probe.index > 0)) return null;
  sameExpiry.sort((a, b) => Math.abs(a.strike - probe.index) - Math.abs(b.strike - probe.index));
  for (const inst of sameExpiry.slice(0, 4)) {
    const t = inst === sameExpiry[0] ? probe : await deribitTicker(inst.instrument_name);
    if (!(t.bid > 0) || !(t.ask > 0)) continue;
    const mid = (t.bid + t.ask) / 2;
    if ((t.ask - t.bid) / mid > 0.10) continue;
    if (Number.isFinite(t.delta) && (Math.abs(t.delta) < 0.3 || Math.abs(t.delta) > 0.7)) continue;
    return { symbol: inst.instrument_name, strike: inst.strike, expiryTs: inst.expiration_timestamp, ...t, mid };
  }
  return null;
}

// ---------- order placement ----------

/**
 * Place one tagged option order. The counter and tranche intent are saved
 * BEFORE the POST, so a crash/restart can never reuse a client_order_id or
 * repeat a tranche. Sells are capped at the held long quantity by callers.
 */
async function placeOrder(cfg, state, { tranche, symbol, side, qty, type = 'market', limit = null, premium = null, venue }) {
  // Out-of-class guard at the single order choke point: only OCC US option
  // symbols or Deribit BTC/ETH USDC option symbols may ever be sent, with a
  // sane side and positive quantity. Anything else is a bug, not an order.
  if (!OCC_RE.test(symbol) && !DERIBIT_RE.test(symbol)) {
    throw new Error(`refusing non-option symbol ${symbol}`);
  }
  if (side !== 'buy' && side !== 'sell') throw new Error(`refusing side ${side}`);
  if (!Number.isFinite(Number(qty)) || !(Number(qty) > 0)) {
    throw new Error(`refusing qty ${qty}`);
  }
  if (type === 'limit' && (!Number.isFinite(Number(limit)) || !(Number(limit) > 0))) {
    throw new Error(`refusing limit ${limit}`);
  }
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  state.tranches[tranche] = { at: new Date().toISOString(), clientOrderId, symbol, side, qty };
  if (side === 'buy' && premium != null) {
    state.entries[symbol] = { venue, qty: Number(qty), entryPremium: premium,
      openedAt: new Date().toISOString(), tranche };
  }
  if (!cfg.dryRun) saveState(cfg.stateFile, state);
  const req = { client_order_id: clientOrderId, symbol, asset_class: 'option',
    side, type, qty: String(qty), time_in_force: 'day' };
  if (type === 'limit') req.limit_price = String(limit);
  if (cfg.dryRun) {
    console.log(`[dry-run] would POST ${JSON.stringify(req)}`);
    return { dryRun: true, clientOrderId };
  }
  const accepted = await apiJson(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(req) });
  const status = accepted.order?.status ?? 'accepted';
  console.log(`${side} ${qty} ${symbol} ${type}${limit ? ` @${limit}` : ''} id=${clientOrderId} status=${status}`);
  return accepted;
}

// ---------- strategy cycle ----------

async function cycle(cfg, state) {
  const now = new Date();
  let equity = 100_000; // dry-run assumption; live value replaces it below
  let positions = new Map();
  if (!cfg.dryRun) {
    const [account, posList] = await Promise.all([
      apiJson(cfg, '/v1/account'), apiJson(cfg, '/v1/positions')]);
    equity = Number(account.equity ?? 0);
    if (!(equity > 0)) throw new Error('Account equity unavailable or non-positive');
    positions = new Map((posList.items ?? []).map((p) =>
      [String(p.symbol), { qty: Number(p.qty ?? 0), mark: Number(p.mark_price) || null }]));
    // Reconcile: drop entries the venue no longer shows (filled exits, expiry).
    for (const sym of Object.keys(state.entries)) {
      if (!((positions.get(sym)?.qty ?? 0) > 0)) delete state.entries[sym];
    }
  }
  const heldQty = (sym) => cfg.dryRun ? (state.entries[sym]?.qty ?? 0) : (positions.get(sym)?.qty ?? 0);
  console.log(`[${now.toISOString()}] equity=${equity.toFixed(2)} premiumAtRisk=${premiumAtRisk(state.entries).toFixed(2)} open=${Object.keys(state.entries).join(',') || 'none'}`);

  const flattenAll = equity < 94_000 || now.getTime() >= DEADLINE_UTC - 30 * 60_000;
  const noBuys = equity < 97_000 || flattenAll;

  // Exit helper: sell (part of) a held long, never more than held.
  async function exitPosition(sym, tranche, fraction = 1, market = false) {
    const entry = state.entries[sym];
    const held = heldQty(sym);
    if (!entry || !(held > 0)) return false;
    const step = sym.startsWith('BTC_') ? 0.01 : sym.startsWith('ETH_') ? 0.1 : 1;
    const qty = fraction >= 1 ? held : Number(floorQty(held * fraction, step));
    if (!(qty >= step)) return false;
    let type = 'market', limit = null;
    if (!market && entry.venue === 'deribit') {
      const t = await deribitTicker(sym).catch(() => null);
      if (t && t.bid > 0 && t.ask > 0) { type = 'limit'; limit = limitPrice('sell', t.bid, t.ask); }
    }
    await placeOrder(cfg, state, { tranche, symbol: sym, side: 'sell',
      qty: floorQty(qty, step), type, limit, venue: entry.venue });
    if (fraction >= 1) delete state.entries[sym];
    else entry.qty = Math.max(0, entry.qty - qty);
    if (!cfg.dryRun) saveState(cfg.stateFile, state);
    return true;
  }

  // 1) Drawdown brake / deadline: flatten everything at market, then stop.
  if (flattenAll) {
    for (const sym of Object.keys(state.entries)) {
      if (!state.tranches[`flatten:${sym}`]) {
        await exitPosition(sym, `flatten:${sym}`, 1, true).catch((e) => console.error(e.message));
      }
    }
    return;
  }

  // 2) Premium take-profit (+60% trim half) / stop (-50% exit), checked each poll.
  for (const [sym, entry] of Object.entries(state.entries)) {
    let mark = positions.get(sym)?.mark ?? null;
    if (mark == null && entry.venue === 'deribit') {
      mark = (await deribitTicker(sym).catch(() => null))?.mark ?? null;
    }
    if (!(mark > 0) || !(entry.entryPremium > 0)) continue;
    const pnl = mark / entry.entryPremium - 1;
    const day = now.toISOString().slice(0, 10);
    if (pnl >= 0.6 && !state.tranches[`tp:${sym}:${day}`]) {
      await exitPosition(sym, `tp:${sym}:${day}`, 0.5).catch((e) => console.error(e.message));
    } else if (pnl <= -0.5 && !state.tranches[`sl:${sym}:${day}`]) {
      await exitPosition(sym, `sl:${sym}:${day}`, 1).catch((e) => console.error(e.message));
    }
  }

  // 3) US session tranche: exit prior pair, buy fresh call+put pair
  //    (Jan 4 session is exits only — flat before the 21:30Z deadline).
  const { date: etDate } = etParts(now);
  const usToday = cfg.dryRun ? US_SESSIONS[0] : (inUsWindow(now) ? etDate : null);
  let usNetDelta = 0;
  if (usToday) {
    for (const [sym, entry] of Object.entries(state.entries)) {
      if (entry.venue === 'us' && !state.tranches[`us-exit:${usToday}:${sym}`]) {
        await exitPosition(sym, `us-exit:${usToday}:${sym}`, 1, usToday === '2027-01-04')
          .catch((e) => console.error(e.message));
      }
    }
    if (!noBuys && usToday !== '2027-01-04' && !state.tranches[`us-buy:${usToday}`]) {
      const scored = [];
      for (const sym of UNDERLYINGS) {
        try {
          const { closes } = await yahooCloses(sym);
          const score = momentumScore(closes);
          if (score != null) scored.push({ sym, score });
        } catch (e) { console.warn(`Yahoo ${sym}: ${e.message}`); }
      }
      scored.sort((a, b) => b.score - a.score);
      console.log(`trend scores: ${scored.map((s) => `${s.sym}=${s.score.toFixed(4)}`).join(' ')}`);
      // Strongest trend -> call, weakest -> put; walk inward if a chain fails.
      const legs = [
        { type: 'C', order: scored },
        { type: 'P', order: [...scored].reverse() },
      ];
      const used = new Set();
      for (const leg of legs) {
        for (const cand of leg.order) {
          if (used.has(cand.sym)) continue;
          const chain = await cboeChain(cand.sym, { allowStale: cfg.dryRun }).catch((e) => {
            console.warn(`CBOE ${cand.sym}: ${e.message}`); return null;
          });
          if (!chain) continue;
          const pick = pickContract(chain.options, chain.spot, leg.type);
          if (!pick) { console.warn(`no qualifying ${cand.sym} ${leg.type} contract`); continue; }
          const premium = pick.ask * 100;
          if (premium > equity * 0.015) { console.warn(`${pick.symbol} premium ${premium} > 1.5% cap`); continue; }
          // 2 contracts only when premium is small (<=0.75% each), else 1.
          // The 7% premium-at-risk cap is checked on the full qty x premium,
          // so a 2-contract buy can never slip past it on a 1-contract check.
          const qty = premium <= equity * 0.0075 ? 2 : 1;
          if (premiumAtRisk(state.entries) + premium * qty > equity * 0.07) {
            console.warn('premium-at-risk cap 7% reached'); break;
          }
          await placeOrder(cfg, state, {
            tranche: `us-buy:${usToday}:${leg.type}`, symbol: pick.symbol, side: 'buy',
            qty, type: 'market', premium: pick.ask, venue: 'us',
          }).catch((e) => console.error(`${pick.symbol} order refused: ${e.message}`));
          usNetDelta += pick.delta * qty * chain.spot * 100;
          used.add(cand.sym);
          break;
        }
      }
      state.tranches[`us-buy:${usToday}`] = { at: now.toISOString() };
      if (!cfg.dryRun) saveState(cfg.stateFile, state);
    }
  }

  // 4) Deribit daily tranche: exit yesterday's, buy today's opposite the
  //    US pair's net delta (or alternating when no US pair was placed).
  const utcDay = now.toISOString().slice(0, 10);
  const deribitToday = cfg.dryRun ? DERIBIT_DAYS[0] : (DERIBIT_DAYS.includes(utcDay) ? utcDay : null);
  if (deribitToday) {
    for (const [sym, entry] of Object.entries(state.entries)) {
      if (entry.venue === 'deribit' && entry.tranche !== `deribit-buy:${deribitToday}` &&
          !state.tranches[`deribit-exit:${deribitToday}:${sym}`]) {
        await exitPosition(sym, `deribit-exit:${deribitToday}:${sym}`)
          .catch((e) => console.error(e.message));
      }
    }
    if (!noBuys && !state.tranches[`deribit-buy:${deribitToday}`]) {
      const dayIndex = DERIBIT_DAYS.indexOf(deribitToday);
      const coin = dayIndex % 2 === 0 ? 'BTC' : 'ETH';
      const type = usNetDelta > 0 ? 'P' : usNetDelta < 0 ? 'C' : (dayIndex % 2 === 0 ? 'C' : 'P');
      try {
        const pick = await pickDeribit(await deribitInstruments(), coin, type);
        if (!pick) console.warn(`no qualifying Deribit ${coin} ${type} contract`);
        else {
          const budget = equity * 0.0055;
          const step = coin === 'BTC' ? 0.01 : 0.1;
          const qty = Number(floorQty(budget / pick.ask, step));
          if (qty >= step && pick.ask * qty <= equity * 0.015 &&
              premiumAtRisk(state.entries) + pick.ask * qty <= equity * 0.07) {
            await placeOrder(cfg, state, {
              tranche: `deribit-buy:${deribitToday}`, symbol: pick.symbol, side: 'buy',
              qty: floorQty(qty, step), type: 'limit',
              limit: limitPrice('buy', pick.bid, pick.ask), premium: pick.ask, venue: 'deribit',
            }).catch((e) => console.error(`${pick.symbol} order refused: ${e.message}`));
          } else console.warn(`Deribit ${pick.symbol} sizing skipped (qty=${qty}, ask=${pick.ask})`);
        }
      } catch (e) { console.warn(`Deribit tranche: ${e.message}`); }
      state.tranches[`deribit-buy:${deribitToday}`] = { at: now.toISOString() };
      if (!cfg.dryRun) saveState(cfg.stateFile, state);
    }
  }
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex chars');
  const apiKey = (process.env.CT_API_KEY ?? '').trim();
  if (!dryRun && !apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  const cfg = {
    dryRun,
    commit8,
    apiKey,
    baseUrl: (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    stateFile: process.env.STATE_FILE?.trim() || './bot-state.json',
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '300')),
    once: process.env.ONCE === '1',
  };
  const state = dryRun
    ? { seq: Math.floor(Date.now() / 1000), tranches: {}, entries: {} }
    : loadState(cfg.stateFile);
  console.log(`Theta Harvest Guard (${SLUG}) dryRun=${dryRun} commit8=${commit8} state=${cfg.stateFile}`);
  if (dryRun) console.log('Dry run: no account fetch, no orders; previewing first-session tranches from live public quotes.');
  while (true) {
    try { await cycle(cfg, state); }
    catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (cfg.once || dryRun) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
