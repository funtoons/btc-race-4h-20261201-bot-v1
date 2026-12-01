// BTC scalp race bot: deep-dip core + small dip filler, on agent-fun/bars-replay/v1.
// The bot reads one 1-minute bar of CBBTC per batch and answers with buy/sell orders.
// Fills land at the next bar's open, so every signal is judged at the close of the bar
// that just closed and executed one bar later.
//
// Strategy (from local research on the 1,440-bar dev window):
// - Core: buy a deep dip below the 120-bar mean (z < -2.0, add at z < -2.2), hold for
//   the slow reversion (sell half at z > +0.5, the rest at z > +1.0, +60 bps take-profit,
//   -80 bps stop, 90-bar max hold). A full-size round trip costs ~26 bps, so only these
//   rare deep dips (60-85 bps of reversion) clear the cost.
// - Filler: $100 lots bought on a small dip below the 20-bar mean (z < -0.7, only once
//   the last bar stopped falling), sold on recovery (+0.5), +25 bps, -30 bps or 8 bars.
//   They exist to keep the bot trading (the race needs 20+ trades) and ride the core's
//   exits when they cannot sell alone (a $100 lot under the $100 min notional stays put
//   until the price recovers above its entry).
// - Adaptive pace: if fewer than 10 of the bot's own trades were decided in the last
//   120 bars, the filler threshold loosens to -0.4; below 6, to -0.3 with no
//   reversal filter. This keeps the trade count up in quiet stretches.
// - Lots are tracked from the fills each batch reports, so every exit knows its own
//   entry price and age. No clock, no environment, no randomness: fully deterministic.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const USDC = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100n * USDC;

// Core (deep dip vs the 120-bar mean).
const CORE_SIZE = 600n * USDC;
const CORE_T1 = 360n * USDC; // 60% of the core, at z < -2.0
const CORE_T2 = 240n * USDC; // 40% of the core, at z < -2.2
const CORE_Z1 = 2.0;
const CORE_Z2 = 2.2;
const CORE_X1 = 0.5; // sell half the core
const CORE_X2 = 1.0; // sell the rest
const CORE_TP_BPS = 60;
const CORE_SL_BPS = 80;
const CORE_MAX_HOLD = 90;

// Filler (small dip vs the 20-bar mean).
const FILL_SIZE = 100n * USDC;
const FILL_Z_IN = 0.7;
const FILL_Z_IN2 = 1.2; // deeper dip for a second concurrent lot
const FILL_Z_OUT = 0.5;
const FILL_TP_BPS = 25;
const FILL_SL_BPS = 30;
const FILL_MAX_HOLD = 8;
const FILL_COOLDOWN = 3; // bars between filler buys
const MAX_FILL_LOTS = 4;
const POSITION_CAP = 800n * USDC; // total position value ceiling

const MAX_SLIPPAGE_BPS = 150;

// Rolling mean / population stdev, O(1) per bar.
class Roll {
  readonly n: number;
  private buf: number[] = [];
  private s = 0;
  private s2 = 0;
  constructor(n: number) {
    this.n = n;
  }
  push(x: number): void {
    this.buf.push(x);
    this.s += x;
    this.s2 += x * x;
    if (this.buf.length > this.n) {
      const y = this.buf.shift()!;
      this.s -= y;
      this.s2 -= y * y;
    }
  }
  z(x: number, minN: number): number | null {
    const n = this.buf.length;
    if (n < minN) return null;
    const m = this.s / n;
    const v = this.s2 / n - m * m;
    if (v <= 0) return 0;
    return (x - m) / Math.sqrt(v);
  }
}

interface Lot {
  qty: bigint;
  entry: number; // fill price in USDC (float)
  kind: 'core' | 'fill';
  bar: number; // seq of the batch that decided the buy
}

interface Pending {
  side: 'buy' | 'sell';
  kind: 'core' | 'fill';
  seq: number;
  notional: bigint; // buy: quote units to spend; sell: qty to sell
  removed: Lot[]; // lots taken out of the book for a sell (restored if rejected)
  halfSell: boolean; // this sell is the core's half exit
}

const r120 = new Roll(120);
const r20 = new Roll(20);
const lots: Lot[] = [];
const pending = new Map<string, Pending>();
const tradeSeqs: number[] = []; // decided seq of every filled order
let lastFillBuySeq = -999;
let coreStage = 0; // 0 = no core lots, 1 = first tranche filled, 2 = second tranche filled
let coreSoldHalf = false;
let prevClose: number | null = null;

function lotQty(kind: 'core' | 'fill'): bigint {
  let q = 0n;
  for (const l of lots) if (l.kind === kind) q += l.qty;
  return q;
}

function totalQty(): bigint {
  let q = 0n;
  for (const l of lots) q += l.qty;
  return q;
}

// Take one specific lot out of the book and return it as a segment.
function removeLot(lot: Lot): Lot[] {
  const idx = lots.indexOf(lot);
  if (idx === -1) return [];
  lots.splice(idx, 1);
  return [{ qty: lot.qty, entry: lot.entry, kind: lot.kind, bar: lot.bar }];
}

// Take qty out of the book (FIFO within the kind) and return the removed segments.
function removeQty(kind: 'core' | 'fill', qty: bigint): Lot[] {
  const removed: Lot[] = [];
  let left = qty;
  for (const l of lots) {
    if (left <= 0n) break;
    if (l.kind !== kind) continue;
    const take = l.qty < left ? l.qty : left;
    removed.push({ qty: take, entry: l.entry, kind: l.kind, bar: l.bar });
    l.qty -= take;
    left -= take;
  }
  for (let i = lots.length - 1; i >= 0; i--) {
    if (lots[i].qty <= 0n) lots.splice(i, 1);
  }
  return removed;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold the fills of the orders decided on the previous batch into the lot book.
    // A buy's fill adds a lot; a sell's fill confirms the lots taken out at decision
    // time; a rejected sell restores them.
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (p === undefined) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') {
        for (const seg of p.removed) lots.push(seg);
        continue;
      }
      tradeSeqs.push(p.seq);
      if (p.side === 'buy') {
        const qty = BigInt(f.qty);
        const price = Number(f.price) / 1e5; // price_scale 5 -> USDC
        if (qty > 0n) lots.push({ qty, entry: price, kind: p.kind, bar: p.seq });
        if (p.kind === 'core') coreStage = coreStage === 0 ? 1 : 2;
      } else {
        if (p.halfSell) coreSoldHalf = true;
        if (p.kind === 'core' && lotQty('core') === 0n) {
          coreStage = 0;
          coreSoldHalf = false;
        }
      }
    }

    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c) / 1e5;
    const lastRet = prevClose === null ? 0 : (close - prevClose) / prevClose;
    prevClose = close;
    r120.push(close);
    r20.push(close);

    const zc = r120.z(close, 120); // full 120-bar window only
    const zf = r20.z(close, 10);
    const seq = batch.seq;

    // Adaptive filler pace: how many of our own trades were decided in the last 120 bars.
    let recent = 0;
    for (const s of tradeSeqs) if (s > seq - 120) recent++;
    let fillZIn = FILL_Z_IN;
    let fillRev = true;
    if (recent < 10) {
      fillZIn = 0.4;
      fillRev = true;
    }
    if (recent < 6) {
      fillZIn = 0.3;
      fillRev = false;
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const p of pending.values()) if (p.side === 'buy') cashLeft -= p.notional;
    let orderNo = 0;
    const nextId = (kind: string): string => `b${seq}-${kind}${++orderNo}`;
    const bookVal = state.value(SYMBOL, totalQty());
    let pendingBuyVal = 0n;
    for (const p of pending.values()) if (p.side === 'buy') pendingBuyVal += p.notional;
    const posVal = bookVal + pendingBuyVal;

    // --- core entries: deep dip below the 120-bar mean ---
    if (zc !== null && zc < -CORE_Z1 && coreStage === 0 && posVal + CORE_T1 <= POSITION_CAP) {
      const notional = CORE_T1 < cashLeft ? CORE_T1 : cashLeft;
      if (notional >= MIN_NOTIONAL) {
        const id = nextId('c');
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        pending.set(id, { side: 'buy', kind: 'core', seq, notional, removed: [], halfSell: false });
        cashLeft -= notional;
      }
    } else if (zc !== null && zc < -CORE_Z2 && coreStage === 1 && posVal + CORE_T2 <= POSITION_CAP) {
      const notional = CORE_T2 < cashLeft ? CORE_T2 : cashLeft;
      if (notional >= MIN_NOTIONAL) {
        const id = nextId('c');
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        pending.set(id, { side: 'buy', kind: 'core', seq, notional, removed: [], halfSell: false });
        cashLeft -= notional;
      }
    }

    // --- filler entries: small dip below the 20-bar mean ---
    const nFill = lots.filter((l) => l.kind === 'fill').length;
    let oldestFillAge = 999;
    for (const l of lots) {
      if (l.kind === 'fill') oldestFillAge = Math.min(oldestFillAge, seq - l.bar);
    }
    const allowFill =
      nFill < MAX_FILL_LOTS &&
      (nFill === 0 || (zf !== null && zf < -FILL_Z_IN2) || oldestFillAge >= 999);
    if (
      zf !== null &&
      zf < -fillZIn &&
      (!fillRev || lastRet >= 0) &&
      seq - lastFillBuySeq >= FILL_COOLDOWN &&
      posVal + FILL_SIZE <= POSITION_CAP &&
      cashLeft >= FILL_SIZE &&
      allowFill
    ) {
      const id = nextId('f');
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: FILL_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      pending.set(id, { side: 'buy', kind: 'fill', seq, notional: FILL_SIZE, removed: [], halfSell: false });
      cashLeft -= FILL_SIZE;
      lastFillBuySeq = seq;
    }

    // --- core exits: half at z > +0.5, the rest at z > +1.0 / TP / SL / max hold ---
    const coreQ = lotQty('core');
    if (coreQ > 0n) {
      const coreLots = lots.filter((l) => l.kind === 'core');
      const oldest = coreLots.reduce((a, b) => (a.bar <= b.bar ? a : b));
      const hold = seq - oldest.bar;
      const chgBps = ((close - oldest.entry) / oldest.entry) * 1e4;
      if (zc !== null && zc > CORE_X1 && !coreSoldHalf && state.value(SYMBOL, coreQ) >= 200n * USDC) {
        const q = coreQ / 2n;
        if (q > 0n) {
          const removed = removeQty('core', q);
          const id = nextId('s');
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          pending.set(id, { side: 'sell', kind: 'core', seq, notional: q, removed, halfSell: true });
        }
      } else if (
        (zc !== null && zc > CORE_X2) ||
        chgBps >= CORE_TP_BPS ||
        chgBps <= -CORE_SL_BPS ||
        hold >= CORE_MAX_HOLD
      ) {
        const removed = removeQty('core', coreQ);
        const id = nextId('s');
        orders.push({ side: 'sell', symbol: SYMBOL, qty: coreQ, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        pending.set(id, { side: 'sell', kind: 'core', seq, notional: coreQ, removed, halfSell: false });
      }
    }

    // --- filler exits: each lot on recovery / TP / SL / max hold ---
    // A lot whose value is under the $100 min notional cannot be sold alone (unless it
    // is the whole position), so it stays put until the price recovers above its entry.
    for (const l of [...lots]) {
      if (l.kind !== 'fill') continue;
      const chgBps = ((close - l.entry) / l.entry) * 1e4;
      const hold = seq - l.bar;
      if ((zf !== null && zf > FILL_Z_OUT) || chgBps >= FILL_TP_BPS || chgBps <= -FILL_SL_BPS || hold >= FILL_MAX_HOLD) {
        const worth = state.value(SYMBOL, l.qty);
        if (worth >= MIN_NOTIONAL || l.qty === totalQty()) {
          const removed = removeLot(l);
          const id = nextId('s');
          orders.push({ side: 'sell', symbol: SYMBOL, qty: l.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          pending.set(id, { side: 'sell', kind: 'fill', seq, notional: l.qty, removed, halfSell: false });
        }
      }
    }

    return orders;
  },
});
