# Sprint Sniper — Pump.fun 6H Paper Bot Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Qeiii87/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Qeiii87/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A paper-trading bot for make.fun's ["Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win"](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) bounty ($2 in USDC). It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, ranked by net PnL.

## Strategy

Small-stake, fast-exit scalping, built from measurements on the kit's 24h dev window (1,222 coins, 126,801 trades):

- **Enter early:** buy a young coin the moment its real SOL first crosses 1 SOL, but only within 40 slots of that crossing and only with a qualifying opening tape — at least 3 distinct buyers among its first five trades, or a first trade of at least 0.5 SOL.
- **Rug filter:** skip any coin whose creator sold in its first five trades (those win 11% of the time vs 39% otherwise).
- **Stake the minimum:** 0.01 SOL per coin (the guardrail's round-trip floor), sized down further by the 1%-of-real-reserve cap. One entry per coin, at most five open at once.
- **Exit fast:** take profit at +25% of cost, no stop-loss (the bonding-curve price cannot fall below its creation price, so the floor caps the downside), and exit after 10 slots regardless. Short holds keep the per-trade loss near the fee floor while keeping hundreds of small lottery tickets on coins that run.
- **Guardrail probe:** if completed round trips ever lag the pace toward 20 coins, tiny 0.02 SOL probe round trips top the count up.

Honest numbers: on the dev window this scores **-0.32 SOL over 682 trips on 682 coins** (149 wins, max drawdown 0.033) — it does **not** beat hold-cash (0) on dev, and neither does any other rule tested (momentum, dip-buying, completion holds, hold-to-end, premium-gated and creator-filtered entries, and the house's own sniper pilot at -0.49 SOL and momentum pilot at -9.39 SOL all lose on this window). On five 6-hour slices of dev it averages -0.040 SOL with the best slice at -0.006. The entry is a valid, guardrail-meeting lottery ticket on the fresh 6h final window, not a claim of a dev edge.

## Layout

- `main.ts` — entrypoint (the grader runs `node /bot/main.ts`).
- `strategy.ts` — the strategy, written from scratch for this bounty.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, vendored byte for byte.
- `LICENSE` — MIT.

## Determinism

The bot is a pure function of the batches the harness sends: no clock, no environment, no randomness. Two runs produce byte-identical action logs.
