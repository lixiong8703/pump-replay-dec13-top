# Strategy notes

## Why this shape

Fresh pump.fun curves mostly die, and the round-trip cost is real: roughly
1.25% in curve fees plus 0.000105 SOL tx fee per order, with 2 slots of
latency between decision and fill. Churn is a tax. The bot therefore trades
rarely and asymmetrically: a small number of rider entries on curves that
have already attracted serious money, plus the minimum probe traffic the
guardrail demands.

The rider gate is deliberately conjunctive — reserve depth (the curve has
real money in it), price above creation (early buyers are in profit, not
trapped), broad recent inflow (many distinct buyers, strongly net positive,
so it is not one wallet painting the tape), near the recent high (momentum
intact at entry), and no taint (creator selling or a >= 3 SOL dump marks a
curve as poisoned forever, both for entry and as an immediate exit).

Exits use spot value (virtual reserves) against actual filled cost. Spot
overstates what a sell would recover, so the +25% take-profit fires a little
early; on dev that beat both +20% and +30%, and -12% beat -15%.

Probes are scheduled by the slot clock, counted by fills rather than sends,
so failed/rejected orders reschedule themselves. 26 filled probes against a
20-coin guardrail leaves slack for completes and write-offs, and the
600-slot cadence finishes the schedule about 17k slots in — well inside a
6-hour final (~54k slots) even if several probes fail.

## Dev parameter scan

Each row is one `grade-local` run on the published dev dataset, changing one
parameter from the baseline (reserve 50, TP +25%, SL -12%, probe every 900
slots, rider 0.15 SOL, buy slippage 300 bps; baseline net +0.032231 SOL).

| variant | net PnL (SOL) | fills/coins | max DD | 2x-fee net |
|---|---|---|---|---|
| rider 0.10 SOL | +0.017396 | 60/30 | 0.00260 | -0.007290 |
| rider 0.20 SOL | +0.046785 | 60/30 | 0.00508 | +0.011495 |
| rider 0.30 SOL | +0.078747 | 60/30 | 0.00751 | +0.032789 |
| buy slippage 1000 bps | +0.032645 | 60/30 | 0.00383 | +0.002643 |
| reserve >= 40 SOL | -0.277996 | 74/37 | 0.03629 | -0.327875 |
| reserve >= 60 SOL | -0.109037 | 56/28 | 0.01333 | -0.127700 |
| take-profit +20% | +0.015120 | 60/30 | 0.00382 | -0.014449 |
| take-profit +30% | -0.124825 | 60/30 | 0.01664 | -0.150938 |
| stop-loss -15% | +0.027266 | 60/30 | 0.00433 | -0.002603 |
| probe every 600 slots | +0.040129 | 60/30 | 0.00383 | +0.010050 |
| probe every 1200 slots | +0.031825 | 60/30 | 0.00383 | +0.001951 |

Final parameters combine the robust choices — rider 0.25 SOL (midpoint of
the monotonically positive 0.10–0.30 size range, keeping final-window
variance in check), buy slippage 1000 bps (fewer latency rejections),
probe every 600 slots — for a dev net of **+0.072137 SOL**, 60 fills over
30 coins, max drawdown 0.006275, 2x-fee net +0.031389 SOL, guardrails met,
and byte-identical action logs across two executions.

## Known weaknesses

- The reserve gate is a spike, not a plateau: 40 and 60 SOL both lose on
  dev. Treat the dev edge as partly dataset-specific.
- Gains concentrate in 3 coins (90% of dev gains; -0.06 SOL without them).
- The final window is unseen; a quiet 6 hours with no qualifying curves
  leaves only probe bleed and a likely non-positive net. No guarantee.
