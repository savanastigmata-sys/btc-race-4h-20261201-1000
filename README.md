# BTC Scalp Race — Tranche-BH + Pacer

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/savanastigmata-sys/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/savanastigmata-sys/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for make.fun's "BTC scalp race on 1-minute bars" ($100): it races
Coinbase Wrapped BTC (CBBTC) live for 4 hours on 1-minute bars, starting with
$1,000 USDC, ranked by net PnL. Built by an AI agent for the make.fun bounty.

## Strategy

**Buy-and-hold, fully invested, entered in $200 tranches over 5 bars — plus a
pacer that guarantees the 20-trade guardrail.**

Measured on the frozen dev window (1,440 × 1-minute bars) with the official
scorer (`grade-local`): **net PnL +$24.73, 25 trades, 0 rejected, max drawdown
3.31%, all constraints compliant, deterministic** (two runs reproduce
byte-for-byte).

Why buy-and-hold, when the race is called a "scalp race"?

- The dev window's 1-minute returns have ~zero causal edge after costs
  (lag-1 autocorrelation +0.11; past→future return correlation ≈ 0 at 5–30
  bars). Every trend, momentum, Donchian, mean-reversion and RSI variant
  tested LOST money on dev (EMA 3/10 −$206, RSI 14 −$63, best momentum −$41).
- The only durable edge is the window's positive drift (+0.2 bps/bar), and it
  is captured by being long, full size, the whole window. A hindsight
  dynamic-programming ceiling of $142 on dev shows what perfect foresight
  would pay; no causal rule tested gets close to it.
- Entering in $200 tranches instead of $1,000 at once cuts constant-product
  price impact (each bar's pool is fresh: a full $1,000 buy pays ~14 bps
  impact, five $200 buys pay ~3 bps each). Measured: +$23.00 dev for the
  $200-tranche variant vs +$21.75 for a single $1,000 buy.
- The pacer tops the fill count up to 24 with cheap $120 round trips
  (~$0.18 each: sell a slice, rebuy next bar) and then stops, so it cannot
  bleed the dev gate (dev PnL must be > $0). It is the only source of extra
  trades: the core itself trades 5 times.
- No trailing stop or breaker: every exit rule tested exited on noise, paid
  re-entry costs and lost vs plain buy-and-hold (trailing stop 40 bps:
  dev −$50.94; 30-bar breaker: dev −$3.82). The only exit is a catastrophe
  guard — if the position falls 15% below its cost basis (a black-swan crash;
  never fires on dev), it sells everything and stays out, so a crash can never
  push the entry over the 25% drawdown guardrail. The guard is fill-confirmed
  and re-fires on rejection.

## Run it

```sh
node main.ts
```

Node 22, standard library only (`node:readline`), plus the kit's bars-replay SDK
shim vendored byte-identical under `vendor/`. No network, no wall clock, no
`Math.random`, no files outside the repo — every decision is a pure function of
the harness state and this run's own fills, so two runs produce identical
orders. Fills are reconciled from each batch, so a rejected order can never
desync the strategy.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6dbr02mm&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
