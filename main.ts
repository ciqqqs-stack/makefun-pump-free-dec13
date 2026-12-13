// Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13) — entry point.
//
// The grader runs `node /bot/main.ts` (Node 22 type-stripping, no build step).
// The vendored shim owns the agent-fun/replay/v2 wire protocol; all trading
// logic lives in strategy.ts. See README.md for the strategy explanation.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

// One strategy instance for the whole replay window: it carries the
// per-coin flow history and position state across batches, so it must
// not be recreated per batch.
const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
  onDone(state, done) {
    // stderr only: stdout is reserved for protocol replies.
    // Report cash in SOL as well as lamports so the finish line is
    // readable at a glance when comparing local grader runs.
    const cashSol = (Number(state.cash) / 1e9).toFixed(4);
    console.error(
      `[finish] ${done.reason} | ${state.seq} batches | ` +
        `${state.cash} lamports (${cashSol} SOL) cash | ` +
        `${state.positions.size} positions open`,
    );
  },
});
