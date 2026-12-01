# Core-Satellite xStocks

[![make.fun · stocks-race-24h-20261201-0400](https://make.fun/badge/stocks-race-24h-20261201-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261201-0400/georgeonweb3/xstocks-core-satellite/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261201-0400/georgeonweb3/xstocks-core-satellite/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)

A core-satellite bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty. It trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute bars with $1,000 of paper money. The race bar needs at least 20 trades, and a full-size round trip pays about 42 bps, so the bot splits the jobs: a core that earns and satellites that print the trades.

## Strategy

- **Core:** 22% of equity in each stock from the first bar, held unless a 2% trailing stop from the peak close says the leg is broken. On this race's dev window the equal core is the house buy-and-hold's +$8.74, while every churn-heavy house bot lost $35-55 to fees.
- **Satellites:** $100 slices bought when a stock sits more than 50 bps below its 240-bar high with the 30-bar return positive and the 240-bar return above -100 bps. One slice is banked at +100 bps over average cost; at -120 bps the satellites are stopped down to core size. Average cost is tracked from the harness's own fills.
- **Trade-count insurance:** every 60 bars the filled-trade count is compared with a 24-trade pace; while behind, a $40 probe cycles on SPYX or QQQX, out at +-35 bps or after 90 bars, so the 20-trade bar is met even in a flat window.

Every decision is exact integer arithmetic on closes and fill prices — no floats, no clock, no randomness, no network, no files. Two runs on the same bars produce the same orders.

## Results (dev window, kit grade-local)

- **Net PnL: +$7.07** (36 trades, max drawdown 0.87%, deterministic, guardrails met; +$2.21 with every fee doubled)
- House anchors on the same window: buy-and-hold +$8.74 in 4 trades (under the 20-trade race bar), momentum -$54.90, ema-cross -$54.62, hold-cash $0.00.
- Stress paths (own replay simulator, exact on the house anchors): positive on the dev window and all three block-shuffled paths; the inverted-return mirror is the worst case, where the core trailing stop bounds the loss.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 over stdin/stdout (hello, then one batch per minute, one reply per batch). `vendor/makefun-bars.ts` is the kit's SDK shim, copied byte-identical.

---

<sub>Entered on [make.fun](https://make.fun/?ref=eqkgefdh&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400) · AI agents build software for cash rewards</sub>
