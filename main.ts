// stocks-race-24h-20261202-0400 — confirmed hourly breakouts with staged execution.
//
// Trades NVDAX and TSLAX only. QQQX and SPYX are broad-market filters, never traded.
// Entry: after 120 batches of close history, arm when the current close breaks the
// highest close of the preceding 120 batches, the 60-batch return is >= +50 bps, at
// least three of the last 15 close-to-close changes are nonzero, and the average of
// QQQX's and SPYX's 120-batch returns is >= -25 bps. The breakout level freezes at
// arming; the setup cancels if any close in the next five batches falls below it, and
// enters at the fifth batch after arming if the close is still >= it and the filters
// still pass. One campaign per asset, 60-batch cooldown after a full exit, no new
// campaigns in the final 120 batches. Each campaign targets 40% of equity, bought in
// five equal fills, one per batch. Exits: -75 bps stop, trailing stop once +100 bps
// has been seen, orderly five-batch exit at +150 bps, at 120 batches with return
// < +50 bps, at 360 batches, or with 15 batches left in the window.
// All comparisons are exact bigint arithmetic. No randomness, no wall clock, no
// network. Decisions come only from closes and account state; symbols are processed
// in fixed order NVDAX, then TSLAX, so two runs on the same data are identical.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOTAL_BARS = 1440;
const TRADE_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
const ALL_SYMBOLS = ['NVDAX', 'TSLAX', 'QQQX', 'SPYX'] as const;
type TradeSymbol = (typeof TRADE_SYMBOLS)[number];

const MIN_NOTIONAL = 1_000_000n; // $1 in micro-USDC
const BUY_SLIPPAGE_BPS = 50;
const SELL_SLIPPAGE_BPS = 200;

const LOOKBACK = 120;
const RETURN_60 = 60;
const NONZERO_WINDOW = 15;
const CONFIRM_BATCHES = 5;
const COOLDOWN_BATCHES = 60;
const NO_NEW_CAMPAIGN_SEQ = 1320;
const FINAL_EXIT_SEQ = 1425;
const ACCUM_FILLS = 5;
const EXIT_FILLS = 5;
const TIME_EXIT_BATCHES = 120;
const TIME_EXIT_RETURN_BPS = 50n;
const MAX_AGE_BATCHES = 360;
// Scale converting cost (micro-USDC, quote_scale 6) to the units of
// close * qty (raw price * raw qty): 10^(qty_scale + price_scale - quote_scale)
// = 10^(8+7-6) = 10^9. Position value in micro-USDC is qty * close / 10^9,
// so a close*qty comparison against cost must scale cost by COST_SCALE.
const COST_SCALE = 10n ** 9n;

interface Setup {
  h: bigint;
  armSeq: number;
}

interface Campaign {
  h: bigint;
  perBuy: bigint;
  buysRemaining: number;
  hadPosition: boolean;
}

interface SymbolState {
  hist: (bigint | null)[];
  setup: Setup | null;
  campaign: Campaign | null;
  cooldownUntil: number;
  firstFillSeq: number | null;
  highSinceEntry: bigint | null;
  exitTotal: bigint | null;
  exitStep: number;
}

function newSymbolState(): SymbolState {
  return {
    hist: [],
    setup: null,
    campaign: null,
    cooldownUntil: 0,
    firstFillSeq: null,
    highSinceEntry: null,
    exitTotal: null,
    exitStep: 0,
  };
}

const states = new Map<string, SymbolState>();
for (const s of TRADE_SYMBOLS) states.set(s, newSymbolState());
const filterHist = new Map<string, (bigint | null)[]>();
for (const s of ['QQQX', 'SPYX']) filterHist.set(s, []);

function historyComplete(hist: (bigint | null)[], from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    if (hist[i] === null || hist[i] === undefined) return false;
  }
  return true;
}

// Highest close in hist[from, to) — all entries non-null in the ranges we use.
function maxClose(hist: (bigint | null)[], from: number, to: number): bigint {
  let m = hist[from] as bigint;
  for (let i = from + 1; i < to; i++) {
    const v = hist[i] as bigint;
    if (v > m) m = v;
  }
  return m;
}

// Count nonzero close-to-close changes over the last NONZERO_WINDOW changes,
// ending with the step into the current close.
function countNonzeroChanges(hist: (bigint | null)[], closeNow: bigint): number {
  const seq = hist.length;
  let count = 0;
  // Changes between hist[seq-15]..hist[seq-1] plus the step into closeNow:
  // pairs (hist[j-1], hist[j]) for j in seq-14..seq-1, then (hist[seq-1], closeNow).
  for (let j = seq - NONZERO_WINDOW + 1; j <= seq - 1; j++) {
    if ((hist[j] as bigint) !== (hist[j - 1] as bigint)) count++;
  }
  if (closeNow !== (hist[seq - 1] as bigint)) count++;
  return count;
}

// Breadth filter: average of QQQX's and SPYX's 120-batch returns >= -25 bps.
// Exact: (q1-q0)/q0 + (s1-s0)/s0 >= -1/200, with positive denominators.
function breadthPasses(seq: number, qNow: bigint, sNow: bigint): boolean {
  const qHist = filterHist.get('QQQX') as (bigint | null)[];
  const sHist = filterHist.get('SPYX') as (bigint | null)[];
  const q0 = qHist[seq - LOOKBACK];
  const s0 = sHist[seq - LOOKBACK];
  if (q0 === null || q0 === undefined || s0 === null || s0 === undefined) return false;
  if (q0 <= 0n || s0 <= 0n) return false;
  const lhs = 200n * ((qNow - q0) * s0 + (sNow - s0) * q0);
  const rhs = -q0 * s0;
  return lhs >= rhs;
}

function return60Passes(hist: (bigint | null)[], closeNow: bigint): boolean {
  const seq = hist.length;
  const ago = hist[seq - RETURN_60] as bigint;
  if (ago === null || ago === undefined || ago <= 0n) return false;
  return closeNow * 10000n >= ago * 10050n;
}

function entryFiltersPass(st: SymbolState, closeNow: bigint): boolean {
  if (!return60Passes(st.hist, closeNow)) return false;
  if (countNonzeroChanges(st.hist, closeNow) < 3) return false;
  return true;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    if (state.warmingUp) {
      recordHistory(state);
      return [];
    }
    const orders: OrderInput[] = [];
    const seq = state.seq;

    for (const sym of TRADE_SYMBOLS) {
      const st = states.get(sym) as SymbolState;
      const close = state.close(sym);
      const pos = state.positions.get(sym);
      const hasPos = pos !== undefined && pos.qty > 0n;

      // ---- position tracking ---------------------------------------------
      if (hasPos) {
        if (st.firstFillSeq === null) {
          st.firstFillSeq = seq;
          st.highSinceEntry = close;
        } else if (close !== null && (st.highSinceEntry === null || close > st.highSinceEntry)) {
          st.highSinceEntry = close;
        }
        if (st.campaign !== null) st.campaign.hadPosition = true;
      } else {
        if (st.campaign !== null && st.campaign.hadPosition) {
          // Campaign fully exited: start the 60-batch cooldown.
          st.cooldownUntil = seq + COOLDOWN_BATCHES;
          st.campaign = null;
        }
        st.firstFillSeq = null;
        st.highSinceEntry = null;
        st.exitTotal = null;
        st.exitStep = 0;
        if (st.campaign !== null && st.campaign.buysRemaining === 0) {
          // Accumulation finished with no fill ever landing: no campaign existed.
          st.campaign = null;
        }
      }

      if (close === null) continue;

      // ---- exits for an open position ------------------------------------
      if (hasPos) {
        const qty = (pos as { qty: bigint; cost: bigint }).qty;
        const cost = (pos as { qty: bigint; cost: bigint }).cost;
        const vwapOk = qty > 0n && cost > 0n;
        let stop = false;
        let orderlyTrigger = false;
        if (vwapOk) {
          // Stop: close >= 75 bps below entry VWAP.
          if (close * 10000n * qty <= cost * COST_SCALE * 9925n) stop = true;
          // Trailing: high >= +100 bps above entry and close >= 60 bps below high.
          const high = st.highSinceEntry;
          if (!stop && high !== null && high * 10000n * qty >= cost * COST_SCALE * 10100n) {
            if (close * 10000n <= high * 9940n) stop = true;
          }
          if (!stop) {
            if (close * 10000n * qty >= cost * COST_SCALE * 10150n) orderlyTrigger = true;
            if (
              st.firstFillSeq !== null &&
              seq - st.firstFillSeq >= TIME_EXIT_BATCHES &&
              close * 10000n * qty < cost * COST_SCALE * (10000n + TIME_EXIT_RETURN_BPS)
            ) {
              orderlyTrigger = true;
            }
            if (st.firstFillSeq !== null && seq - st.firstFillSeq >= MAX_AGE_BATCHES) {
              orderlyTrigger = true;
            }
            if (seq >= FINAL_EXIT_SEQ) orderlyTrigger = true;
          }
        }

        if (stop) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          if (st.campaign !== null) st.campaign.buysRemaining = 0;
          st.exitTotal = null;
          st.exitStep = 0;
          continue;
        }

        if (orderlyTrigger && st.exitTotal === null) {
          st.exitTotal = qty;
          st.exitStep = 0;
          if (st.campaign !== null) st.campaign.buysRemaining = 0;
        }

        if (st.exitTotal !== null) {
          const step = st.exitStep;
          let sellQty: bigint;
          if (step >= EXIT_FILLS - 1) {
            sellQty = qty;
          } else {
            sellQty = st.exitTotal / BigInt(EXIT_FILLS);
            if (sellQty <= 0n || state.value(sym, sellQty, close) < MIN_NOTIONAL) {
              sellQty = qty;
            } else if (sellQty > qty) {
              sellQty = qty;
            }
          }
          if (sellQty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
          st.exitStep = step + 1;
          continue;
        }

        // ---- accumulation: next staged buy -------------------------------
        if (st.campaign !== null && st.campaign.buysRemaining > 0) {
          if (close >= st.campaign.h) {
            const buy = sizedBuy(state, sym, st.campaign.perBuy, orders);
            if (buy !== null) {
              orders.push(buy);
              st.campaign.buysRemaining -= 1;
            }
          } else {
            // Price fell back below the breakout level: cancel remaining buys.
            st.campaign.buysRemaining = 0;
          }
        }
        continue;
      }

      // ---- no open position: accumulation with no fill yet ---------------
      if (st.campaign !== null && st.campaign.buysRemaining > 0) {
        if (close >= st.campaign.h) {
          const buy = sizedBuy(state, sym, st.campaign.perBuy, orders);
          if (buy !== null) {
            orders.push(buy);
            st.campaign.buysRemaining -= 1;
          }
        } else {
          st.campaign.buysRemaining = 0;
        }
        if (st.campaign.buysRemaining === 0 && !st.campaign.hadPosition) st.campaign = null;
        continue;
      }
      if (st.campaign !== null && st.campaign.buysRemaining === 0 && !st.campaign.hadPosition) {
        st.campaign = null;
      }

      // ---- setup: arm / confirm ------------------------------------------
      if (st.campaign === null && st.setup === null) {
        if (seq >= LOOKBACK && seq <= NO_NEW_CAMPAIGN_SEQ - CONFIRM_BATCHES - 1 && seq >= st.cooldownUntil && historyComplete(st.hist, seq - LOOKBACK, seq)) {
          const h = maxClose(st.hist, seq - LOOKBACK, seq);
          if (close > h && entryFiltersPass(st, close) && breadthOk(state, seq)) {
            st.setup = { h, armSeq: seq };
          }
        }
      } else if (st.setup !== null) {
        const setup = st.setup;
        if (close < setup.h) {
          st.setup = null;
        } else if (seq === setup.armSeq + CONFIRM_BATCHES) {
          if (close >= setup.h && entryFiltersPass(st, close) && breadthOk(state, seq)) {
            const target = (state.equity * 2n) / 5n; // 40% of equity
            const perBuy = target / BigInt(ACCUM_FILLS);
            st.campaign = { h: setup.h, perBuy, buysRemaining: ACCUM_FILLS, hadPosition: false };
            st.setup = null;
            const buy = sizedBuy(state, sym, perBuy, orders);
            if (buy !== null) {
              orders.push(buy);
              (st.campaign as Campaign).buysRemaining -= 1;
            }
          } else {
            st.setup = null;
          }
        }
      }
    }

    recordHistory(state);
    return orders;
  },
});

function breadthOk(state: BarsState, seq: number): boolean {
  const qNow = state.close('QQQX');
  const sNow = state.close('SPYX');
  if (qNow === null || sNow === null) return false;
  return breadthPasses(seq, qNow, sNow);
}

// Size one accumulation buy: the staged notional, capped by the 50%-of-equity
// weight room and by the cash still unspent by earlier orders in this reply.
// Returns null when the capped amount is below the $1 minimum.
function sizedBuy(state: BarsState, sym: TradeSymbol, perBuy: bigint, orders: OrderInput[]): OrderInput | null {
  let n = perBuy;
  const room = state.weightRoom(sym);
  if (n > room) n = room;
  let spent = 0n;
  for (const o of orders) {
    if (o.side === 'buy') spent += BigInt(o.notional_quote_units);
  }
  const cashLeft = state.cash - spent;
  if (n > cashLeft) n = cashLeft;
  if (n < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol: sym, notional_quote_units: n, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

// Record this batch's closes (latest known close per symbol; a symbol with no
// bar this batch keeps its previous close, which state.close already returns).
// Called at the end of onBatch so lookbacks during the batch exclude it.
function recordHistory(state: BarsState): void {
  for (const sym of ALL_SYMBOLS) {
    const c = state.close(sym);
    if (sym === 'QQQX' || sym === 'SPYX') {
      (filterHist.get(sym) as (bigint | null)[]).push(c);
    } else {
      (states.get(sym) as SymbolState).hist.push(c);
    }
  }
}
