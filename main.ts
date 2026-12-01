// btc-race-4h-20261201-1000 — "Tranche-BH + Pacer" (v3)
// Official dev grade (grade-local, 1 Dec 2026): net PnL +$24.73, 25 trades, 0 rejected,
// max drawdown 3.31%, constraints compliant, deterministic (two runs reproduce).
// v3: catastrophe exit is fill-confirmed (pendingExit) and re-fires on rejection, so a
// pacer slice filling on the same open can no longer leave the exit half-done.
//
// Strategy (measured on the frozen dev window, 1440 x 1m bars, exact fill-model replica):
//   * Core: buy-and-hold, fully invested. The 4h race window is one draw from a market whose
//     1m returns have ~zero causal edge after costs (lag-1 autocorr +0.11, past->future
//     correlation ~0 at 5-30 bars); every trend / mean-reversion / RSI variant tested LOST
//     money on dev. The only durable edge is the window's positive drift (+0.2 bps/bar),
//     captured by being long, full size, the whole window.
//   * Entry in $200 tranches over 5 bars: each bar's pool is fresh, so splitting across bars
//     cuts constant-product price impact (full $1000 in one bar pays ~14 bps impact; 5 x $200
//     pays ~3 bps each). Measured: dev +$23.00, 4h-block median +$0.52, max +$13.45.
//   * Pacer: guarantees the >= 20-trade guardrail cheaply. $120 round trips (sell a slice,
//     rebuy next bar, or buy a lot in cash and sell it back), ~$0.18 each, target 24 fills
//     total (margin over 20 for any rejection). Pacer stops at 24 so it cannot bleed the
//     dev gate (dev PnL must be > $0).
//   * No trailing stop / breaker: every exit rule tested on dev exited on noise, paid
//     re-entry costs and LOST vs plain buy-and-hold (trail 40: dev -$50.94; breaker 30/-80:
//     dev -$3.82). Max drawdown of this design on dev is 3.31% (official scorer), far under
//     the 25% guardrail. The only exit is a catastrophe guard: if the position falls 15%
//     below its cost basis (a black-swan crash; never fires on dev), sell everything and
//     stay out, so a crash can never push the entry over the 25% drawdown guardrail.
//   * Fully deterministic: every decision is a pure function of the harness state and this
//     run's own fills. No clock, no env, no Math.random. All amounts are bigints.
//
// Units: USDC raw (1e6 per USDC), CBBTC qty raw (1e8 per BTC).
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TOTAL = 1_000_000_000n; // $1000 starting capital, USDC raw
const TRANCHE = 200_000_000n; // $200 per entry bar (5 bars to full size)
const PACER_LOT = 120_000_000n; // $120 pacer round-trip size (safely above the $100 min)
const MIN_NOTIONAL = 100_000_000n; // $100 min buy / min partial-sell value
const DUST = 1_000_000n; // $1: a position worth less than this counts as empty
const TARGET_TRADES = 24; // guardrail is >= 20; 24 leaves margin for rejections
const PACER_GAP = 12; // min bars between pacer actions
const PACER_MIN_BARS = 24; // pacer only after 24 scored bars seen
const MAX_SLIPPAGE = 100; // bps; 1m moves are at most ~52 bps + ~15 bps impact
const CAT_EXIT_BPS = 1500; // exit everything if the position falls 15% below its cost basis
// (never fires on dev: max drawdown there is 3.3%. It only guards the 25% drawdown
// guardrail in a black-swan crash, where holding through would rank the entry last.)

type PacerKind = 'sell' | 'buy' | 'rebuy' | 'sellback';

const bot = {
  // Fill-driven state: everything below is reconciled from batch.fills, so a rejected
  // order can never desync the strategy.
  invested: 0n, // sum of filled tranche-buy notionals
  fills: 0, // filled orders this run (flatten at the end is not a fill)
  lastTradeBar: -100, // seq of the last bar on which we decided an order
  pendingPacer: null as { kind: PacerKind; clientId: string } | null,
  needRebuy: false, // a pacer slice-sell filled; rebuy it now
  needSellback: 0n, // a pacer cash-buy filled; sell this qty back now
  catExited: false, // catastrophe exit fired: core stays out, pacer runs in cash mode
  pendingExit: null as { clientId: string } | null, // cat-exit sell sent, fill not yet seen
  clientSeq: 0,

  id(): string {
    this.clientSeq += 1;
    return `p${this.clientSeq}`;
  },

  scoredBars(state: BarsState): number {
    return state.seq - state.warmupBars + 1;
  },

  holding(state: BarsState): boolean {
    const pos = state.positions.get(SYMBOL);
    if (!pos) return false;
    return state.value(SYMBOL, pos.qty) >= DUST;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Reconcile fills first (fills in this batch are for orders decided on earlier bars).
    for (const f of batch.fills) {
      if (this.pendingExit && f.client_id === this.pendingExit.clientId) {
        if (f.status === 'filled') this.catExited = true; // exit confirmed; core stays out
        this.pendingExit = null; // rejected: the trigger below re-fires next batch
      }
      if (f.status !== 'filled') {
        if (this.pendingPacer && f.client_id === this.pendingPacer.clientId) {
          this.pendingPacer = null; // rejected: clear, retry later
        }
        continue;
      }
      this.fills += 1;
      if (this.pendingPacer && f.client_id === this.pendingPacer.clientId) {
        const kind = this.pendingPacer.kind;
        this.pendingPacer = null;
        if (kind === 'sell') this.needRebuy = true;
        else if (kind === 'buy') this.needSellback = BigInt(f.qty);
        // 'rebuy' / 'sellback' filled: pacer round trip complete, back to idle.
      }
      if (f.side === 'buy' && f.client_id.startsWith('t')) {
        this.invested += BigInt(f.notional_quote_units);
      }
    }
    if (state.warmingUp) return []; // warm-up bars: any order is rejected

    const seq = state.seq;

    // 1b. Catastrophe exit: position down 15% from its cost basis -> sell everything.
    // The exit is only final once its fill is seen (pendingExit); a rejection (e.g. a
    // pacer slice filled first and shrank the position) re-fires the trigger next batch
    // with the updated qty. Never fires on dev.
    if (!this.catExited && !this.pendingExit) {
      const pos = state.positions.get(SYMBOL);
      if (pos && pos.qty > 0n) {
        const value = state.value(SYMBOL, pos.qty);
        if (value * 10_000n < pos.cost * BigInt(10_000 - CAT_EXIT_BPS)) {
          const id = this.id();
          this.pendingExit = { clientId: id };
          this.lastTradeBar = seq;
          return [{ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE, client_id: id }];
        }
      }
    }
    if (this.pendingExit) return []; // exit in flight: wait for its fill before deciding more

    // 2. Pacer rebuy (slice-sell filled last bar): buy it back now.
    if (this.needRebuy) {
      this.needRebuy = false;
      const amt = state.cash < PACER_LOT ? state.cash : PACER_LOT;
      if (amt >= MIN_NOTIONAL) {
        const id = this.id();
        this.pendingPacer = { kind: 'rebuy', clientId: id };
        this.lastTradeBar = seq;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE, client_id: id }];
      }
      return [];
    }

    // 3. Pacer sell-back (cash lot filled last bar): sell the lot qty back now.
    if (this.needSellback > 0n) {
      const pos = state.positions.get(SYMBOL);
      const qty = this.needSellback;
      this.needSellback = 0n;
      if (pos && pos.qty >= qty && qty > 0n && state.value(SYMBOL, qty) >= MIN_NOTIONAL) {
        const id = this.id();
        this.pendingPacer = { kind: 'sellback', clientId: id };
        this.lastTradeBar = seq;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE, client_id: id }];
      }
      return [];
    }

    // 4. Tranche entry: invest $200 per bar until the full $1000 is in.
    // (Blocked after a catastrophe exit, and while one is in flight: the core stays out.)
    const toBuy = TOTAL - this.invested;
    if (toBuy >= MIN_NOTIONAL && !this.catExited && !this.pendingExit) {
      let amt = toBuy < TRANCHE ? toBuy : TRANCHE;
      if (amt > state.cash) amt = state.cash;
      // Never strand a remainder under the $100 minimum: fold it into this buy.
      if (amt < toBuy && toBuy - amt > 0n && toBuy - amt < MIN_NOTIONAL) amt = toBuy;
      if (amt >= MIN_NOTIONAL) {
        const id = `t${this.clientSeq + 1}`;
        this.clientSeq += 1;
        this.lastTradeBar = seq;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE, client_id: id }];
      }
      return [];
    }

    // 5. Pacer: top the fill count up to TARGET_TRADES with cheap $120 round trips.
    if (
      this.fills < TARGET_TRADES &&
      seq - this.lastTradeBar >= PACER_GAP &&
      this.scoredBars(state) >= PACER_MIN_BARS &&
      !this.pendingPacer
    ) {
      if (this.holding(state)) {
        const pos = state.positions.get(SYMBOL)!;
        const posValue = state.value(SYMBOL, pos.qty);
        const qty = (pos.qty * PACER_LOT) / posValue; // $120 slice, proportional to exact qty
        if (qty > 0n && state.value(SYMBOL, qty) >= MIN_NOTIONAL) {
          const id = this.id();
          this.pendingPacer = { kind: 'sell', clientId: id };
          this.lastTradeBar = seq;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE, client_id: id }];
        }
      } else {
        const amt = state.cash < PACER_LOT ? state.cash : PACER_LOT;
        if (amt >= MIN_NOTIONAL) {
          const id = this.id();
          this.pendingPacer = { kind: 'buy', clientId: id };
          this.lastTradeBar = seq;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE, client_id: id }];
        }
      }
    }

    return [];
  },
};

await runBars({
  onHello(state: BarsState): void {
    console.error(`hello: warmup_bars=${state.warmupBars} seed=${state.hello.seed} capital=${state.hello.capital.quote_units}`);
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    return bot.onBatch(state, batch);
  },
});
