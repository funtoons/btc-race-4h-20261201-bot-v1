[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/funtoons/btc-race-4h-20261201-bot-v1/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/funtoons/btc-race-4h-20261201-bot-v1/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC scalp race bot

A trading bot for the make.fun bounty **"BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"** (`btc-race-4h-20261201-1000`). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, speaking `agent-fun/bars-replay/v1` over NDJSON stdin/stdout. It starts with $1,000 of paper money, long only, no leverage.

## Strategy

Researched and tuned on the kit's 1,440-bar dev window (local grade: **net PnL +$9.77**, 109 trades, max drawdown 1.17%; positive on both halves of the window).

- **Core — deep-dip mean reversion.** Buy $360 when the close falls more than 2.0 standard deviations below the 120-bar mean, add $240 below -2.2σ. Hold for the slow reversion: sell half above +0.5σ, the rest above +1.0σ, at +60 bps take-profit, -80 bps stop, or after 90 bars. A full-size round trip costs ~26 bps in fees, slippage and impact, so only these rare deep dips (60–85 bps of reversion) clear the cost.
- **Filler — small dip scalps.** $100 lots bought below the 20-bar mean (z < -0.7, only once the last bar stopped falling), sold on recovery, +25 bps, -30 bps, or after 8 bars. They keep the bot trading (the race needs 20+ trades) and ride the core's exits when a $100 lot under the $100 min notional cannot sell alone.
- **Adaptive pace.** If fewer than 10 of the bot's own trades were decided in the last 120 bars, the filler threshold loosens to -0.4; below 6, to -0.3 with no reversal filter — so the trade count holds up in quiet stretches.
- **Deterministic.** Lots are tracked from the fills each batch reports; no clock, no environment, no randomness. Two runs on the same data produce byte-identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte-identical.
- `.makefun/owner.json` — claim file naming the entrant wallet.

## Run locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
