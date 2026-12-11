# Early-momentum pyramid: 5–30 SOL probes, 5 earned adds, 22% shock exit, 25-mint budget

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=badge&utm_medium=readme)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/msgoone/pumpfun-6h-sprint-v2/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=badge&utm_medium=readme)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/msgoone/pumpfun-6h-sprint-v2/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=badge&utm_medium=readme)

A paper-trading bot for the make.fun Pump.fun 6h Paper Sprint
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL among entries
that round-trip at least 0.01 SOL on 20+ coins with max drawdown at most 50%).

## Strategy

The money on pump.fun curves is in the tail: most young curves die, a few run
toward the 85 SOL completion point. This bot probes young curves whose real
reserve is 5–30 SOL, grew at least 20% over the last ~160 slots, and show
broad buy flow (6+ recent buyers, at least 62% of recent SOL flow buying, no
single seller above 35% of flow). Probes are reserve-capped at 0.95% of real
reserve (the harness cap is 1%), at most 0.35 SOL.

Size is earned, never assumed: a position may add up to five times, each add
only when the position is at least +4% and the reserve is still climbing on
buy-dominated flow, capped at 1.9 SOL per coin. Exits are mechanical: a 22%
reserve shock from the peak, a 20% trailing stop, a 15% hard stop, a
600-slot time stop, a stale-reserve slot recycle, take-profit at +200%, or
selling into the approach of graduation at 83.5 SOL real reserve.

Guards: creators seen launching 3+ mints (or whose coin shocked us out) are
shielded off; new mints stop after a 25-mint budget; probe size halves at 6%
portfolio drawdown, entries stop at 12%, and everything liquidates at 20%.
If the 20-mint guardrail pace falls behind late in a 6-hour window, tiny
0.03 SOL filler probes on relaxed signals protect the guardrail without
risking real size.

## Dev results (kit local grader, process driver, run twice, identical)

- Net PnL **+1.025 SOL** (+10.25%), 90% interval -0.431 .. +3.156 SOL.
- Max drawdown **3.52%**. Guardrails met: 25 coins, 35 round trips.
- 95 fills, win rate 22.9%; fees 0.236 SOL curve + 0.010 SOL tx;
  at 2x fees net PnL is still +0.769 SOL.
- Concentration is the honest caveat: the top 3 coins made 99% of the gains;
  without them net PnL is -0.47 SOL. This is a tail strategy and the dev
  window is one sample.

## Layout

- `main.ts` — the strategy (authored for this entry).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, copied unchanged
  from the competition kit as its rules direct.
- `LICENSE` — MIT.
