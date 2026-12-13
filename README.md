# Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ciqqqs-stack/makefun-pump-free-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ciqqqs-stack/makefun-pump-free-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun **Pump.fun 6h Free Paper
Replay: Top 10 Bots Share $2 (Dec 13)** competition (`pumpfun-replay/v2`
harness, `pumpfun-forward-6h` template). It starts with 10 SOL of paper
money, trades pump.fun bonding-curve mints on a 6-hour replay of chain data
recorded after entries close, and is ranked on net PnL after fees. To place
it must finish above holding cash (net PnL > 0), complete a ≥0.01 SOL round
trip on at least 20 coins, and keep maximum drawdown at or below 50%. At
most 5 positions may be open at once, and each reply's buys on one coin are
capped at 1% of that coin's real SOL reserve.

## Strategy

A fresh bonding curve has an asymmetric payoff shape: the virtual SOL
reserve starts near 30 SOL, so a coin entered while its *real* reserve is
still small can only fall back toward its launch price — a bounded loss —
while a coin that keeps attracting buyers can multiply. The expensive
mistakes are mechanical: chasing a coin that has already gone vertical,
buying into one whale's flow, holding through a creator dump, and scalping
winners so tightly that the tail never pays for the bounded losses. The bot
is built around avoiding those four errors.

- **Entry — accelerating, broad-based flow.** Only coins ≤500 slots old
  (about 3–4 minutes) with 0.8–7 SOL of real reserve, at least 7 distinct
  buyers, buy share ≥72% over the last ~120 slots and ≥60% over the last
  ~600 slots, with the short window at least matching the long window
  (momentum building, not fading). No single buyer may account for more
  than 45% of buy volume, the creator must not have sold, and the curve
  price must be between 1.03× and 2.1× its launch price — some lift already,
  never a vertical chase. Buys carry a 700 bps slippage limit so a spike
  during the 2-slot fill latency is refused rather than chased.
- **Score-scaled sizing, accumulation without chasing.** Target stake scales
  from 0.12 to 0.30 SOL with an entry score (flow strength, buyer breadth,
  reserve-depth sweet spot). Because the per-reply cap makes a single early
  buy small, the position is built in up to 7 slices — but only while price
  stays within +15% of the first fill, the reserve is still ≤9 SOL, flow is
  still buy-dominated, and the creator still has not sold. Every buy is at
  least 0.012 SOL so each round trip clears the 0.01 SOL guardrail.
- **Exits — bank some, let the rest run.** A creator sell while holding
  exits immediately, ahead of every other rule. Otherwise: a −28% hard
  stop; 40% sold at +100% to bank profit; the remainder trails behind an
  exit that arms at +60% and triggers on a 28% give-back from the peak; a
  flow-reversal exit when recent flow flips sell-dominated while the
  position is barely in profit; a stagnation exit after ~900 slots without
  +25% to recycle the 5 position slots; and dead coins (no trades for 1,800
  slots) are dropped. Sell orders use maximum slippage tolerance — a
  rejected exit is worse than any fill price on a bonding curve.
- **Risk and window management.** The last 0.4 SOL of cash is never spent.
  Stakes de-risk in graduated bands (×0.85 / ×0.65 / ×0.45) as equity falls
  2% / 4% / 7% below starting capital, and new entries halt entirely at
  −10% equity, after 5.5 hours, with everything sold by 5.82 hours rather
  than left to the harness flatten. A coin is never re-entered after a
  filled buy.
- **Guardrail pacing.** The main sleeve normally clears the 20-coin
  round-trip requirement on its own. Only if the projected pace is behind
  after 2 hours are entry filters loosened a notch (age ≤900 slots, reserve
  ≤9 SOL, ≥5 buyers, ≥66% short-window buy share), and only after 3.75
  hours with the quota still unmet does a small-stake (0.03 SOL), fast-exit
  quota sleeve switch on.

The bot is fully deterministic: no clock, environment, or `Math.random`
reads. Elapsed time comes from event timestamps/slots inside the replay
itself, and candidate ordering has a mint-string tie-break, so the two
grading executions produce byte-identical action logs. Most individual
trades lose a bounded amount; the result depends on a minority of coins
running, which is the nature of this market — no outcome is promised.

## Layout

- `main.ts` — entry point; wires the strategy to the vendored shim.
- `strategy.ts` — all trading logic, with parameters documented inline.
- `vendor/makefun-bot.ts` — the house `agent-fun/replay/v2` shim (copied
  from the competition kit), which owns the stdin/stdout wire protocol.
- `.makefun/owner.json` — payout wallet declaration.

## Usage

Requires Node 22.18 or later (TypeScript type-stripping, no build step, no
dependencies):

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Diagnostics go to stderr; stdout carries protocol replies only. To grade
locally against the kit's published dev window, use the kit's CLI:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --worktree
```

## License

MIT — see [LICENSE](LICENSE).
