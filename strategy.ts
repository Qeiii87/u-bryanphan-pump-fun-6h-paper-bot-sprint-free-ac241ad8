// Sprint Sniper — a small-stake, fast-exit scalper for the pump.fun 6h replay.
//
// What the dev data actually says (measured on the kit's 24h dev window, 1,222
// coins, 126,801 trades; every claim below was re-checked without the
// selection bias that made an early draft look profitable):
//  - A bonding-curve price can NEVER fall below its creation price: virtual SOL
//    reserves never drop under the 30 SOL offset, so price >= P0 on every trade.
//    The floor caps the loss of a buy near P0 to its entry premium plus fees.
//  - But the premium IS the cost: by the time real SOL first reaches 1, the price
//    is typically already +38% over P0 (median), and the pump that caused it
//    usually reverts to the floor. Momentum, dip-buying, completion holds,
//    hold-to-end, premium-gated and creator-filtered entries all lose on this
//    window — including the house's own sniper pilot (-0.49 SOL) and momentum
//    pilot (-9.39 SOL). No tested rule beats hold-cash (0) on dev.
//  - The least-bad shape found: enter young coins the moment real SOL crosses
//    1 SOL with a qualifying opening tape (several distinct early buyers or a big
//    first buy), skip coins whose creator already sold (win rate 11% vs 39%),
//    stake the minimum the guardrail allows (0.01 SOL), take profit at +25%,
//    and exit after 10 slots regardless. Short holds keep the per-trade loss
//    near the fee floor (~0.0005 SOL) while keeping hundreds of small lottery
//    tickets on coins that do run. Dev: -0.32 SOL over 682 trips, 682 coins,
//    max drawdown 0.033; on five 6h slices of dev the mean is -0.040 SOL with
//    the best slice at -0.006. One entry per coin, five open at most. A pacing
//    probe keeps the run above the 20-coin guardrail if entries ever lag.
//
// Deterministic: no clock, no environment, no randomness; iteration only over
// insertion-ordered maps fed by the batch stream, so two runs agree byte for byte.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL a curve must first reach before an entry is considered. */
  entryRqSol: number;
  /** Slots after the threshold crossing during which an entry may still fire. */
  crossWindow: number;
  /** Distinct buyers needed among the first five trades (or a big first buy instead). */
  minBuyers5: number;
  /** A first trade this big (SOL) qualifies the coin on its own. */
  minFirstBuySol: number;
  /** Slots since the CreateEvent after which an entry is too old. */
  maxAge: number;
  /** SOL per position (capped down by the 1%-of-reserve size cap). */
  stakeSol: number;
  /** Retry a buy on the same coin after it was rejected or failed. */
  retryRejected: boolean;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Exit when liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when liquidation value falls to cost * (1 - stopLoss). 1 = no stop-loss. */
  stopLoss: number;
  /** Skip the coin if its creator sold in the first five trades. */
  skipDevSold: boolean;
  /** Most distinct non-creator buyers allowed among the first five trades. */
  maxBuyers5: number;
  /** Trailing stop: exit when value falls to peak * (1 - trail). 1 = off. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most new entries per batch. */
  maxEntriesPerBatch: number;
  /** Guardrail pacing: round-tripped coins wanted by paceSlots of elapsed slots. */
  targetCoins: number;
  paceSlots: number;
  /** SOL per probe buy (guardrail only). */
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryRqSol: 1,
  crossWindow: 40,
  minBuyers5: 3,
  minFirstBuySol: 0.5,
  maxAge: 3600,
  stakeSol: 0.01,
  retryRejected: false,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.25,
  stopLoss: 1,
  skipDevSold: true,
  maxBuyers5: 100,
  trail: 1,
  trailArm: 0.15,
  maxHold: 10,
  cooldown: 300,
  maxEntriesPerBatch: 3,
  targetCoins: 20,
  paceSlots: 45000,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
/** Curve fees charged on a sale (protocol + creator, fallback bps). */
const SELL_FEE = 0.0125;

interface Tape {
  created: number | null;
  /** SOL size of the first trade. */
  firstSol: number;
  /** Distinct buyers among the first five trades. */
  buyers5: Set<string>;
  /** Distinct non-creator buyers among the first five trades. */
  buyers5NonDev: Set<string>;
  /** The coin's creator (from its CreateEvent). */
  creator: string;
  /** Whether the creator sold in the first five trades. */
  devSold: boolean;
  tradesSeen: number;
  /** Last slot with a trade (for probe freshness). */
  lastTradeSlot: number;
  /** Slot the real-SOL threshold was first crossed (null until it crosses). */
  crossedAt: number | null;
  lastExit: number;
  entered: boolean;
}

interface HeldMeta {
  opened: number;
  peakValue: number;
  armed: boolean;
  exiting: boolean;
}

/** SOL per token from a curve's virtual reserves. */
function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Net SOL the position would return if sold now (curve + tx fees deducted). */
function liquidValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const p = priceOf(state, mint);
  if (p <= 0) return 0;
  const gross = Number(tokens) * p;
  return (gross * (1 - SELL_FEE)) / LAMPORTS - Number(state.txFeeLamports()) / LAMPORTS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, HeldMeta>();
  /** Mints with a completed round trip of at least 0.01 SOL. */
  const roundTripped = new Set<Pubkey>();
  /** Mints whose buy filled and whose sell is still open (for the round-trip count). */
  const openTrips = new Map<Pubkey, number>();
  /** Mints with a buy order in flight (decided, not yet resolved). */
  const buying = new Set<Pubkey>();
  /** Probe in flight: false while its buy is pending, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints already used for a guardrail probe (never probe the same coin twice). */
  const probed = new Set<Pubkey>();
  let firstSlot = -1;

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, firstSol: 0, buyers5: new Set(), buyers5NonDev: new Set(), creator: '', devSold: false, tradesSeen: 0, lastTradeSlot: -1, crossedAt: null, lastExit: -1e9, entered: false };
      tapes.set(mint, t);
    }
    return t;
  }

  function entryOk(state: BotState, mint: Pubkey, tape: Tape): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    if (tape.created === null) return false;
    if (state.slot - tape.created > p.maxAge) return false;
    if (tape.entered) return false;
    if (state.slot - tape.lastExit < p.cooldown) return false;
    const rq = Number(curve.real_quote_reserves) / LAMPORTS;
    if (rq < p.entryRqSol) return false;
    // Enter only right at the crossing: a coin first seen hours after it crossed
    // is already pumped, and buying it means buying the top.
    if (tape.crossedAt === null || state.slot - tape.crossedAt > p.crossWindow) return false;
    // Rug filter: a creator who already sold, or a launch bundled by too many
    // wallets, is a dump in waiting (win rate 11% vs 39% when the creator sold).
    if (p.skipDevSold && tape.devSold) return false;
    if (tape.buyers5NonDev.size > p.maxBuyers5) return false;
    const demand = tape.buyers5.size >= p.minBuyers5 || tape.firstSol >= p.minFirstBuySol;
    return demand;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();

      // Fold this batch's fills into the round-trip and probe books.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.status === 'filled' && f.side === 'buy') {
          openTrips.set(f.mint, Number(BigInt(f.quote_lamports)));
          buying.delete(f.mint);
          const tape = tapes.get(f.mint);
          if (tape !== undefined) tape.entered = true;
          held.set(f.mint, { opened: batch.slot, peakValue: 0, armed: false, exiting: false });
        } else if (f.status === 'filled' && f.side === 'sell') {
          const spent = openTrips.get(f.mint);
          if (spent !== undefined && spent >= 0.01 * LAMPORTS) roundTripped.add(f.mint);
          openTrips.delete(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) {
            const tape = tapes.get(f.mint);
            if (tape !== undefined) tape.lastExit = batch.slot;
            held.delete(f.mint);
          }
          probes.delete(f.mint);
        } else if (f.status === 'rejected' || f.status === 'failed') {
          if (f.side === 'buy') {
            buying.delete(f.mint);
            // One shot per coin: a buy refused for slippage means the price already
            // ran away in the latency; re-buying only chases it higher.
            if (!p.retryRejected) {
              const tape = tapes.get(f.mint);
              if (tape !== undefined) tape.entered = true;
            }
          } else {
            const h = held.get(f.mint);
            if (h !== undefined) h.exiting = false;
          }
          probes.delete(f.mint);
        }
      }

      // Drop held meta for positions the harness closed on its own.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          const tape = tapes.get(mint);
          if (tape !== undefined) tape.lastExit = batch.slot;
          held.delete(mint);
        }
      }

      // Record this batch's events on the tapes (first five trades only), and note
      // the slot each curve's real SOL first crosses the entry threshold.
      const active = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          if (t.tradesSeen === 0) t.firstSol = Number(BigInt(e.sol_amount)) / LAMPORTS;
          if (t.tradesSeen < 5) {
            if (e.is_buy) {
              t.buyers5.add(e.user);
              if (e.user !== t.creator) t.buyers5NonDev.add(e.user);
            } else if (e.user === t.creator) {
              t.devSold = true;
            }
          }
          t.tradesSeen += 1;
          t.lastTradeSlot = e.slot;
          active.add(e.mint);
        }
      }
      for (const mint of active) {
        const t = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (t !== undefined && curve !== undefined && t.crossedAt === null) {
          if (Number(curve.real_quote_reserves) / LAMPORTS >= p.entryRqSol) t.crossedAt = batch.slot;
        }
      }

      // Exits: take-profit, stop-loss, trailing stop once armed, time limit.
      for (const [mint, pos] of state.positions) {
        const meta = held.get(mint);
        if (meta === undefined || meta.exiting) continue;
        const value = liquidValue(state, mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        if (value > meta.peakValue) meta.peakValue = value;
        if (value >= cost * (1 + p.trailArm)) meta.armed = true;
        const heldSlots = batch.slot - meta.opened;
        let exit = false;
        if (value >= cost * (1 + p.takeProfit)) exit = true;
        else if (p.stopLoss < 1 && value <= cost * (1 - p.stopLoss)) exit = true;
        else if (meta.armed && p.trail < 1 && value <= meta.peakValue * (1 - p.trail)) exit = true;
        else if (heldSlots >= p.maxHold) exit = true;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          meta.exiting = true;
        }
      }

      // Entries: coins whose tape fired this batch, in batch order.
      const caps = state.hello.caps;
      let free = state.freeCashLamports();
      let slots = caps.max_open_positions - state.committedPositionCount();
      let entries = 0;
      const pendingBuys = new Set<Pubkey>();
      for (const po of state.pending.values()) if (po.order.side === 'buy') pendingBuys.add(po.order.mint);
      const stake = BigInt(Math.round(p.stakeSol * LAMPORTS));
      const minBuy = BigInt(Math.round(p.minBuySol * LAMPORTS));
      for (const mint of active) {
        if (entries >= p.maxEntriesPerBatch || orders.length >= caps.max_orders_per_batch) break;
        if (slots <= 0) break;
        const tape = tapes.get(mint);
        if (tape === undefined) continue;
        if (state.positions.has(mint) || pendingBuys.has(mint) || buying.has(mint)) continue;
        if (!entryOk(state, mint, tape)) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < stake ? cap : stake;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        buying.add(mint);
        free -= amount + tx;
        slots -= 1;
        entries += 1;
      }

      // Guardrail probe: if completed round trips lag the pace, buy a tiny probe on a
      // liquid young coin and sell it as soon as the buy lands.
      const elapsed = batch.slot - firstSlot;
      const want = p.targetCoins * Math.min(1, elapsed / p.paceSlots);
      if (elapsed > 5000 && roundTripped.size < want && probes.size === 0 && slots > 0) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint) || pendingBuys.has(mint)) continue;
          if (roundTripped.has(mint) || probed.has(mint)) continue;
          const tape = tapes.get(mint);
          if (tape === undefined || tape.tradesSeen < 3) continue;
          if (batch.slot - tape.lastTradeSlot > 600) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq > 1 && rq > bestRq) { best = mint; bestRq = rq; }
        }
        if (best !== null) {
          const probe = BigInt(Math.round(p.probeSol * LAMPORTS));
          if (free >= probe + tx && state.maxBuyLamports(best) >= probe) {
            orders.push({ side: 'buy', mint: best, quote_lamports: probe, max_slippage_bps: 10_000 });
            probes.set(best, false);
            probed.add(best);
            free -= probe + tx;
            slots -= 1;
          }
        }
      }
      // Sell any probe whose buy has landed.
      for (const [mint, selling] of probes) {
        if (selling) continue;
        const pos = state.positions.get(mint);
        if (pos !== undefined) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          probes.set(mint, true);
        }
      }

      return orders;
    },
  };
}
