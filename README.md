# Pump.fun 6h Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/lixiong8703/pump-replay-dec13-top/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/lixiong8703/pump-replay-dec13-top/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only: 10 SOL of
simulated capital, every fill simulated by the house replay scorer on frozen
chain data. No wallet, no network, no real funds.

## Strategy in brief

Two books, kept strictly apart:

- **Rider book** — the only trades expected to make money. Buys 0.25 SOL of a
  curve only when it has already proven itself: real SOL reserve >= 50 SOL,
  price >= 1.5x the creation price, at least 8 distinct buyers with >= 2 SOL
  net inflow in the last 30 slots, price within 5% of the 30-slot high, and
  no taint (the creator has never sold, and no single sell >= 3 SOL). Exits
  at +25% take-profit / -12% stop-loss on spot value vs actual cost, on
  taint, or after 1500 slots. Each mint is ridden at most once.
- **Probe book** — guardrail round trips only. 0.012 SOL probes (just over
  the 0.01 SOL floor) on the deepest healthy, recently-traded curves,
  clock-scheduled every 600 slots after a 2000-slot warmup until 26 have
  filled (the guardrail needs 20 coins). Probes exit at +10% / -20% /
  1800 slots and never take the last position slot early in the window.

All price comparisons are bigint cross-multiplication; there is no clock,
randomness, or environment access, so two runs over the same window produce
byte-identical action logs. See `STRATEGY.md` for the parameter scan.

## Dev-window result (honest numbers)

Measured locally with the kit's `grade-local` (process driver) on the
published dev dataset:

- net PnL **+0.072137 SOL** (90% interval -0.083873 .. +0.240873 SOL)
- 60 fills over 30 coins, 30 round trips, win rate 0.367
- max drawdown 0.006275, guardrails met (30 coins >= 0.01 SOL round trip)
- at 2x fees net PnL is still +0.031389 SOL
- two executions reproduced byte for byte
  (action_log_sha256 `2e4d6c766f80bcc273f2f1cef6f2262d0298df5ceae61232410d342114c99d78`)

## Limitations

- Concentration: the top 3 coins made 90% of the dev gains; without them the
  dev net PnL is -0.06 SOL. The 90% interval's lower bound is negative.
- The 50 SOL reserve gate is a sharp threshold on this dataset: 40 SOL and
  60 SOL variants both lost money on dev. It is kept because it is the only
  positive band found, but it may be partly luck.
- The final is 6 hours of unseen data. If few curves pass the rider gate,
  the probe book's small bleed dominates and net PnL can be <= 0, which
  earns no prize. Nothing here guarantees a positive final score.
- Curves created before the final window opens have no CreateEvent in the
  stream, so the rider (which needs a creation-price baseline) skips them;
  probes are unaffected.

## Layout

- `main.ts` — the bot (entrypoint, run as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored as-is
- `STRATEGY.md` — design notes and the dev parameter scan
- `LICENSE` — MIT
