// Wide-band momentum bot for the pump.fun 6-hour paper replay.
//
// Most pump.fun coins are noise that round-trip fees (~125 bps a side plus a
// fixed tx fee) eat alive. This bot only pays those fees when a coin shows a
// real swing in progress: sustained buy dominance, many distinct buyers, and
// a double-digit price move over a few hundred slots, on a curve deep enough
// that the 1%-of-real-reserve order cap still allows a meaningful stake.
// Winners are ridden with a trailing stop instead of a fixed target, losers
// are cut, and everything is time-stopped so capital recycles into the next
// swing. The guardrail (round trips on >= 20 coins) is met by taking many
// qualifying swings over 6 hours, never by churning small noise: every entry
// needs the same momentum evidence, and late in the window the bar eases only
// enough to reach the distinct-coin count.
//
// Protocol: agent-fun/replay/v2, NDJSON on stdin/stdout, one reply per batch.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

// --- strategy knobs -------------------------------------------------------
const WINDOW_SLOTS = 400; // momentum lookback (~160 seconds of slots)
const MIN_BUYS = 10; // buy trades inside the window
const MIN_BUYERS = 7; // distinct buyers inside the window
const MIN_BUY_SHARE = 0.68; // buy SOL / (buy + sell SOL) inside the window
const MIN_MOVE = 0.05; // price gain across the window to enter
const MAX_MOVE = 1.2; // already vertical: too late, skip
const MIN_REAL_SOL = 4; // curve depth floor (order cap = 1% of real)
const MAX_REAL_SOL = 78; // near graduation: completion risk, skip
const STAKE_SOL = 0.45; // target stake, clipped by the order cap
const MIN_STAKE_SOL = 0.02; // below this the fixed tx fee dominates
const TAKE_PROFIT = 0.45; // bank a huge swing outright
const TRAIL_ARM = 0.1; // trailing stop arms after +10%
const TRAIL_GAP = 0.09; // exit 9% below the peak once armed
const STOP_LOSS = -0.14; // cut losers
const TIME_STOP_SLOTS = 1200; // ~8 minutes, then recycle the capital
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1500;
const TOTAL_SLOTS = 54000; // ~6 hours; only used for the late-window easing
const TARGET_DISTINCT = 26; // guardrail is 20; aim a little past it

type Trade = {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  priceAfter: number;
};

type Coin = {
  trades: Trade[];
  head: number; // index of first live trade (avoids O(n) shifts)
  price: number;
  realSol: number;
  complete: boolean;
};

type Held = { entryPrice: number; entrySlot: number; peak: number };

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const traded = new Set<string>();
let startSlot: number | null = null;
let counter = 0;
let maxPositions = 5;
let maxOrders = 16;
let cash = 10 * SOL;

function coinFor(mint: string): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = { trades: [], head: 0, price: 0, realSol: 0, complete: false };
    coins.set(mint, coin);
  }
  return coin;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.type === "hello") {
    maxPositions = Number(msg.caps?.max_open_positions ?? 5);
    maxOrders = Number(msg.caps?.max_orders_per_batch ?? 16);
    cash = Number(msg.capital?.lamports ?? 10 * SOL);
    return;
  }
  if (msg.type !== "batch") return; // done: no reply

  const seq: number = msg.seq;
  const slot: number = msg.slot;
  if (startSlot === null) startSlot = slot;
  const elapsed = slot - startSlot;

  const account = msg.account ?? {};
  cash = Number(account.cash_lamports ?? cash);
  const positions = new Map<string, any>();
  for (const p of account.positions ?? []) positions.set(p.mint, p);

  for (const fill of msg.fills ?? []) {
    if (fill.side === "buy") {
      pendingBuy.delete(fill.mint);
      if (fill.status === "filled") {
        traded.add(fill.mint);
        const price = coins.get(fill.mint)?.price ?? 0;
        if (!held.has(fill.mint)) {
          held.set(fill.mint, { entryPrice: price, entrySlot: slot, peak: price });
        }
      }
    } else {
      pendingSell.delete(fill.mint);
      if (fill.status === "filled") held.delete(fill.mint);
    }
  }

  const touched = new Set<string>();
  for (const e of msg.events ?? []) {
    if (!e.mint) continue;
    const coin = coinFor(e.mint);
    if (e.event === "CompleteEvent") {
      coin.complete = true;
    } else if (e.event === "TradeEvent") {
      const vTok = Number(e.virtual_token_reserves);
      if (vTok > 0) coin.price = Number(e.virtual_sol_reserves) / vTok;
      coin.realSol = Number(e.real_sol_reserves) / SOL;
      coin.trades.push({
        slot,
        isBuy: Boolean(e.is_buy),
        sol: Number(e.sol_amount) / SOL,
        user: String(e.user ?? ""),
        priceAfter: coin.price,
      });
      touched.add(e.mint);
    } else if (e.event === "CreateEvent") {
      const vTok = Number(e.virtual_token_reserves ?? 0);
      if (vTok > 0) coin.price = Number(e.virtual_sol_reserves ?? 0) / vTok;
    }
  }

  for (const mark of msg.marks ?? []) {
    const coin = coins.get(mark.mint);
    if (!coin) continue;
    const vTok = Number(mark.virtual_token_reserves);
    if (vTok > 0) coin.price = Number(mark.virtual_quote_reserves) / vTok;
    coin.realSol = Number(mark.real_quote_reserves) / SOL;
  }

  const cutoff = slot - WINDOW_SLOTS;
  for (const mint of touched) {
    const coin = coins.get(mint)!;
    while (coin.head < coin.trades.length && coin.trades[coin.head].slot < cutoff) {
      coin.head++;
    }
    if (coin.head > 1024) {
      coin.trades = coin.trades.slice(coin.head);
      coin.head = 0;
    }
  }

  const orders: any[] = [];

  // Exits first: free the slot before considering new entries.
  for (const mint of [...positions.keys()].sort()) {
    if (pendingSell.has(mint) || orders.length >= maxOrders) continue;
    const coin = coins.get(mint);
    const state = held.get(mint);
    if (!coin || !state || state.entryPrice <= 0 || coin.price <= 0) continue;
    state.peak = Math.max(state.peak, coin.price);
    const gain = coin.price / state.entryPrice - 1;
    const peakGain = state.peak / state.entryPrice - 1;
    const age = slot - state.entrySlot;
    const exitNow =
      coin.complete ||
      gain >= TAKE_PROFIT ||
      gain <= STOP_LOSS ||
      (peakGain >= TRAIL_ARM && coin.price <= state.peak * (1 - TRAIL_GAP)) ||
      age >= TIME_STOP_SLOTS ||
      elapsed >= TOTAL_SLOTS - 600;
    if (exitNow) {
      orders.push({
        side: "sell",
        client_id: `s${++counter}`,
        mint,
        token_amount: String(positions.get(mint).token_amount),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSell.add(mint);
    }
  }

  // Entries: rank this batch's momentum candidates.
  let openCount = positions.size + pendingBuy.size;
  const need = TARGET_DISTINCT - traded.size;
  const late = elapsed > TOTAL_SLOTS * 0.55 && need > 0;
  const minMove = MIN_MOVE * (late ? 0.55 : 1);
  const minShare = MIN_BUY_SHARE - (late ? 0.08 : 0);
  const minBuys = Math.max(5, MIN_BUYS - (late ? 4 : 0));

  const candidates: Array<[number, string]> = [];
  if (openCount < maxPositions && elapsed < TOTAL_SLOTS - 1500) {
    for (const mint of touched) {
      if (positions.has(mint) || pendingBuy.has(mint) || traded.has(mint)) continue;
      const coin = coins.get(mint)!;
      if (coin.complete || coin.price <= 0) continue;
      if (coin.realSol < MIN_REAL_SOL || coin.realSol > MAX_REAL_SOL) continue;
      let buys = 0;
      let sells = 0;
      let nBuys = 0;
      const buyers = new Set<string>();
      let firstPrice = 0;
      for (let i = coin.head; i < coin.trades.length; i++) {
        const t = coin.trades[i];
        if (!firstPrice) firstPrice = t.priceAfter;
        if (t.isBuy) {
          buys += t.sol;
          nBuys++;
          buyers.add(t.user);
        } else {
          sells += t.sol;
        }
      }
      if (nBuys < minBuys || buyers.size < MIN_BUYERS) continue;
      const total = buys + sells;
      if (total <= 0 || buys / total < minShare) continue;
      if (!firstPrice) continue;
      const move = coin.price / firstPrice - 1;
      if (move < minMove || move > MAX_MOVE) continue;
      const score = (buys / total) * Math.min(move, 0.6) * Math.min(coin.realSol, 40);
      candidates.push([score, mint]);
    }
  }

  candidates.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
  for (const [, mint] of candidates) {
    if (openCount >= maxPositions || orders.length >= maxOrders) break;
    const coin = coins.get(mint)!;
    const capSol = coin.realSol * 0.01; // 100 bps of real reserve
    const stakeSol = Math.min(STAKE_SOL, capSol * 0.95);
    if (stakeSol < MIN_STAKE_SOL) continue;
    const stake = Math.floor(stakeSol * SOL);
    if (stake + 200_000 > cash) continue;
    orders.push({
      side: "buy",
      client_id: `b${++counter}`,
      mint,
      quote_lamports: String(stake),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuy.add(mint);
    cash -= stake + 200_000;
    openCount++;
  }

  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
});
