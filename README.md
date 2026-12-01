[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/aldi235/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/aldi235/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# Tidegrid — cbBTC grid scalper with stall-proof pacing

A trading bot for make.fun's "BTC scalp race on 1-minute bars" bounty. It trades
Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper
money. Nothing is traded for real.

## Strategy

One-minute cbBTC moves are mostly noise (median |1-minute return| ~3 bp), while
a $100 round trip costs ~15 bp in fees, slippage and pool impact. The bot
harvests swings instead of predicting them:

- a 40% long core, bought once after warm-up, rides the drift;
- a sell grid: one $100 slice sold per 25 bp climb, bought back on a 23 bp
  retrace below its fill;
- a dip grid: one $100 slice bought per 25 bp fall (max 3), sold on a 23 bp
  recovery above its fill;
- deep-dip buys: if the dip grid is full and the price keeps falling, up to 2
  more slices are bought, each 25 bp below the last dip fill;
- a buy-side stall reset: if the bot is nearly flat and has not traded for 20
  bars, the dip grid is re-centred on the current price, so a runaway rally
  cannot strand it flat;
- momentum re-buys: if nearly flat and the price has run 20 bp above the last
  sell, up to 2 slices rejoin the rally, exited at +12 bp or stopped at -15 bp.

It deliberately never sells an underwater slice on a bounce and never
force-exits a stale slice: backtests on the dev window showed both lock in
drift losses that later recover. A drawdown guard blocks new dip / momentum
buys while equity is more than 8% below its peak.

The bot is deterministic: pure functions of the bars and fills seen so far. No
clock, no environment, no randomness, no network. Standard library only, plus
the vendored `vendor/makefun-bars.ts` shim (a byte-identical copy of the kit SDK).

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout (one JSON
line per batch, one reply per batch) via the vendored SDK shim.

Grade locally with the kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot main.ts --driver process
```

<sub>Entered on [make.fun](https://make.fun/?ref=zeec&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
