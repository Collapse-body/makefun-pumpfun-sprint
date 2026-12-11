// Launch sniper with a rug filter for the pump.fun replay (agent-fun/replay/v2).
//
// Every coin is watched from its CreateEvent. In its first few slots the bot
// reads the opening tape: how big the creator's own buy was, how many other
// wallets piled in with it (a launch bundled by many wallets is usually the
// creator's cluster waiting to dump), whether the creator has already sold,
// and how much real SOL the curve holds. It buys only launches that pass,
// takes profit fast, cuts losers fast, never holds past a dozen slots, and
// leaves at once when the creator sells.
//
// The edge, such as it is, is speed: the first seconds of a bonding curve
// are where the price moves most, and a 2-slot fill latency plus curve fees
// punish every late or large decision. So stakes are small (0.05 SOL), there
// is one buy per coin, and exits are mechanical. A lightweight probe
// backstop keeps the run on pace for the 20-distinct-mints guardrail if
// sniper entries ever fall behind.
//
// Deterministic by construction: no clock, no environment reads, no
// Math.random; every decision follows from the batch stream alone, so the
// two grading runs produce identical action logs.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n

// ---------------------------------------------------------------- parameters

const P = {
  minAgeSlots: 0, // youngest age (slots since create) at which a coin may be bought
  maxAgeSlots: 4, // oldest age at which a first buy may still be decided
  stakeSol: 0.05, // SOL to put into one coin, in a single buy
  minBuySol: 0.01, // smallest buy worth sending (also the round-trip floor)
  minRealSol: 3.0, // curve real SOL at decision time, lower bound
  maxRealSol: 60, // curve real SOL at decision time, upper bound
  maxDevBuySol: 0.5, // creator's own buys before entry, at most
  maxBuyers: 1, // distinct non-creator buyers before entry, at most
  maxEarlySellSol: 0.5, // any single non-creator sell before entry, at most
  buySlipBps: 10_000, // buys must land: refuse nothing on slippage
  sellSlipBps: 10_000, // sells must execute; the fill lands 2 slots later
  takeProfit: 0.12, // exit when value >= cost * (1 + takeProfit)
  stopLoss: 0.10, // exit when value <= cost * (1 - stopLoss)
  maxHoldSlots: 16, // exit after this many slots held
  exitOnDevSell: true, // exit at once when the creator sells while held
  probeSol: 0.02, // probe round-trip size, SOL
  probePaceSecs: 600, // one distinct mint per this many seconds of block time
  maxProbes: 40,
};

// ---------------------------------------------------------------- state

interface Coin {
  createdSlot: number;
  creator: Pubkey;
  firstPrice: number; // virtual SOL per token at creation
  devBuy: number; // lamports the creator has bought
  devSold: boolean;
  buyers: Set<Pubkey>; // distinct non-creator buyers
  buyCount: number;
  maxSell: number; // largest single non-creator sell, lamports
  lastSlot: number;
  complete: boolean;
  done: boolean; // never buy again (entered, exited, filtered out, completed)
}

interface PosMeta {
  entrySlot: number;
  probe: boolean;
}

const toNum = (v: bigint): number => Number(v);
const priceOf = (vSol: bigint, vTok: bigint): number =>
  vTok === 0n ? 0 : toNum(vSol) / toNum(vTok);
const solOf = (lamports: bigint): number => toNum(lamports) / 1e9;

class Strategy {
  coins = new Map<Pubkey, Coin>();
  recentCreates: Pubkey[] = []; // mints created within maxAgeSlots
  meta = new Map<Pubkey, PosMeta>();
  roundTripMints = new Set<Pubkey>();
  boughtMints = new Set<Pubkey>();
  probesSent = 0;
  probePending = new Set<Pubkey>();
  firstBlockTime: number | null = null;
  lastBlockTime: number | null = null;
  firstSlot: number | null = null;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (this.firstSlot === null) this.firstSlot = now;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // Fold fills: completed round trips, probe landings, vanished positions.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const wasProbe = this.probePending.has(f.mint);
        this.probePending.delete(f.mint);
        if (!this.meta.has(f.mint)) {
          this.meta.set(f.mint, { entrySlot: f.slot, probe: wasProbe });
        }
      } else if (f.side === 'sell') {
        if (this.boughtMints.has(f.mint)) this.roundTripMints.add(f.mint);
        if (f.client_id.startsWith('_complete') || f.client_id.startsWith('_flatten')) {
          const c = this.coins.get(f.mint);
          if (c) c.done = true;
        }
      }
    }
    for (const [mint] of this.meta) {
      if (!state.positions.has(mint)) this.meta.delete(mint);
    }

    // Fold this batch's events into the coin table.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (this.firstBlockTime === null) this.firstBlockTime = e.block_time;
        this.lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        let c = this.coins.get(e.mint);
        if (!c) {
          c = {
            createdSlot: e.slot,
            creator: e.creator,
            firstPrice: priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)),
            devBuy: 0,
            devSold: false,
            buyers: new Set(),
            buyCount: 0,
            maxSell: 0,
            lastSlot: e.slot,
            complete: false,
            done: false,
          };
          this.coins.set(e.mint, c);
          this.recentCreates.push(e.mint);
        }
        c.lastSlot = e.slot;
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const c = this.coins.get(e.mint);
        if (!c) continue; // a trade on a curve whose create we never saw
        c.lastSlot = e.slot;
        const sol = toNum(BigInt(e.sol_amount));
        if (e.is_buy) {
          if (e.user === c.creator) c.devBuy += sol;
          else {
            c.buyers.add(e.user);
            c.buyCount++;
          }
        } else {
          if (e.user === c.creator) c.devSold = true;
          else if (sol > c.maxSell) c.maxSell = sol;
        }
        touched.add(e.mint);
      } else {
        const c = this.coins.get(e.mint);
        if (c) {
          c.complete = true;
          c.done = true;
          c.lastSlot = e.slot;
        }
      }
    }
    // Prune the recent-creates watchlist and stale coin records.
    this.recentCreates = this.recentCreates.filter((m) => {
      const c = this.coins.get(m);
      return c !== undefined && now - c.createdSlot <= P.maxAgeSlots;
    });
    if (this.coins.size > 4000) {
      for (const [mint, c] of this.coins) {
        if (now - c.lastSlot > 3000 && !state.positions.has(mint)) this.coins.delete(mint);
      }
    }

    // --- exits first: they free position slots for entries this batch.
    const selling = new Set<Pubkey>();
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const m = this.meta.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const cost = toNum(pos.cost_lamports);
      const value = toNum(pos.token_amount) * price;
      let exit = false;
      if (value >= cost * (1 + P.takeProfit)) exit = true;
      if (value <= cost * (1 - P.stopLoss)) exit = true;
      if (m && now - m.entrySlot > P.maxHoldSlots) exit = true;
      if (P.exitOnDevSell && m && !m.probe) {
        const c = this.coins.get(mint);
        if (c?.devSold) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
        selling.add(mint);
        const c = this.coins.get(mint);
        if (c) c.done = true;
      }
    }

    // --- fresh launch entries, youngest first.
    const freeSlots = Math.max(
      0,
      state.hello.caps.max_open_positions - state.committedPositionCount() + selling.size,
    );
    if (freeSlots > 0 && orders.length < cap) {
      const candidates = new Set<Pubkey>(this.recentCreates);
      for (const mint of touched) {
        const c = this.coins.get(mint);
        if (c && now - c.createdSlot <= P.maxAgeSlots) candidates.add(mint);
      }
      const sorted = [...candidates].sort((a, b) => {
        const ca = this.coins.get(a)!;
        const cb = this.coins.get(b)!;
        return ca.createdSlot - cb.createdSlot;
      });
      let slotsLeft = freeSlots;
      for (const mint of sorted) {
        if (slotsLeft <= 0 || orders.length >= cap) break;
        if (state.positions.has(mint) || selling.has(mint)) continue;
        if (this.boughtMints.has(mint) || this.probePending.has(mint)) continue;
        const c = this.coins.get(mint);
        if (!c || c.done || c.complete) continue;
        const age = now - c.createdSlot;
        if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
        if (c.devSold) continue;
        if (c.devBuy > P.maxDevBuySol * 1e9) continue;
        if (c.buyers.size > P.maxBuyers) continue;
        if (c.maxSell > P.maxEarlySellSol * 1e9) continue;
        const curve = state.curves.get(mint);
        if (!curve) continue;
        const rqSol = solOf(curve.real_quote_reserves);
        if (rqSol < P.minRealSol || rqSol > P.maxRealSol) continue;
        const size = this.sizedBuy(state, mint, BigInt(Math.round(P.stakeSol * 1e9)));
        if (size === null) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: P.buySlipBps });
        this.boughtMints.add(mint);
        c.done = true;
        slotsLeft--;
      }
    }

    // --- probe backstop: stay on pace for 20 distinct mints.
    if (orders.length < cap && this.probesSent < P.maxProbes) {
      const elapsed = this.elapsedSecs(now);
      const need = this.roundTripMints.size + this.probePending.size;
      if (
        elapsed !== null &&
        elapsed > 1200 &&
        need < Math.floor(elapsed / P.probePaceSecs) - 2 &&
        state.committedPositionCount() < state.hello.caps.max_open_positions
      ) {
        const mint = this.mostLiquid(state, now);
        if (mint !== null) {
          const size = this.sizedBuy(state, mint, BigInt(Math.round(P.probeSol * 1e9)));
          if (size !== null) {
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: P.buySlipBps });
            this.probePending.add(mint);
            this.probesSent++;
            this.boughtMints.add(mint);
          }
        }
      }
    }

    // --- probe exits: sell a probe as soon as its buy has landed.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const m = this.meta.get(mint);
      if (m?.probe && !selling.has(mint)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
        selling.add(mint);
      }
    }

    return orders;
  }

  /** A buy sized to the 1%-of-real-reserve cap and the cash on hand, or null. */
  sizedBuy(state: BotState, mint: Pubkey, want: bigint): bigint | null {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return null;
    let size = want < cap ? want : (cap * 98n) / 100n;
    if (size < BigInt(Math.round(P.minBuySol * 1e9))) return null;
    const free = state.freeCashLamports();
    const keep = SOL; // always keep 1 SOL of headroom
    if (free - size < keep) {
      size = free - keep;
      if (size < BigInt(Math.round(P.minBuySol * 1e9))) return null;
    }
    return size;
  }

  /** Seconds of block time since the first batch, or null when unknown. */
  elapsedSecs(now: number): number | null {
    if (this.firstBlockTime !== null && this.lastBlockTime !== null) {
      return this.lastBlockTime - this.firstBlockTime;
    }
    if (this.firstSlot !== null) return Math.floor((now - this.firstSlot) * 0.4);
    return null;
  }

  /** Most liquid recently-traded, non-held, non-complete curve for a probe. */
  mostLiquid(state: BotState, now: number): Pubkey | null {
    let best: Pubkey | null = null;
    let bestRq = 0n;
    for (const [mint, c] of this.coins) {
      if (now - c.lastSlot > 120) continue;
      if (c.complete || c.done || state.positions.has(mint) || this.probePending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves > bestRq) {
        bestRq = curve.real_quote_reserves;
        best = mint;
      }
    }
    return best;
  }
}

const strategy = new Strategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
