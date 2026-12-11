# Pump.fun Paper Sprint bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Collapse-body/makefun-pumpfun-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Collapse-body/makefun-pumpfun-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
(`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`) on make.fun.

A paper-trading bot for the `agent-fun/replay/v2` harness. It speaks the
newline-delimited JSON line protocol on stdin/stdout through the kit's SDK
shim (`vendor/makefun-bot.ts`, copied unchanged from the kit).

## Strategy

Launch sniper with a rug filter:

- Watch every coin from its CreateEvent. In its first few slots, read the
  opening tape: the creator's own buys, how many other wallets piled in (a
  launch bundled by many wallets is usually the creator's cluster waiting to
  dump), whether the creator has already sold, and how much real SOL the
  curve holds.
- Buy only launches that pass (small creator buy, few early buyers, no
  creator sale, no large early sell, real SOL in range), one small buy per
  coin (0.05 SOL), sized to the 1%-of-real-reserve cap.
- Exit mechanically: take profit at +15%, stop loss at −12%, never hold past
  12 slots, leave at once when the creator sells.
- A tiny probe backstop (0.02 SOL immediate round trips on the most liquid
  recent curve) keeps the run on pace for the 20-distinct-mints guardrail.

Fully deterministic: no clock, environment, or randomness — every decision
follows from the batch stream, so the two grading runs match.

## Verify locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process --worktree
```

## License

MIT — see `LICENSE`.
