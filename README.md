# Pump.fun 6H Paper Sprint — Launch-Quality Sniper

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/haidildariell/pump-dec15-sprint-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/haidildariell/pump-dec15-sprint-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Sprint
(Dec 15). It trades 10 SOL of paper money on a 6-hour bonding-curve replay,
ranked by net PnL after all fees, with a guardrail of round trips on at
least 20 coins and max drawdown at most 50%.

## Strategy

One mechanism: launch-quality sniping. The bot enters only young curves
where the launch itself looks real — the creator put SOL in early and has
not sold, demand is broad (many distinct buyers, buy volume clearly ahead
of sell volume, momentum rising but not parabolic), and no dump signal is
present (no fresh large sell, price not far under its peak, no single
wallet dominating the buy side). Stakes stay small (0.09–0.15 SOL, scaled by
launch quality and capped by the 1%-of-reserve order limit) because the
round-trip cost is about 2.5% and overtrading is what kills PnL here.

Second beat: pacing. Completed round trips are tracked against the elapsed
fraction of the 6-hour window; when the bot falls behind the path to the
20-coin guardrail it opens a probe tier with looser quality gates and much
smaller stakes (~0.05 SOL), and a late rescue tier looser still, so the
guardrail is met without burning PnL on weak coins early.

Exits: stop-loss at −11%, take-profit at +30%, a trailing exit once a peak
of +14% is reached and 10 points are given back, a sell-pressure flip exit,
a 13-minute time stop, and a full flatten near the end of the window. One
round trip per mint, no re-entry.

Fully deterministic: time comes only from event timestamps; no clock, no
randomness, no network, no external files.

## Layout

- `main.ts` — the strategy (single file, erasable TypeScript, Node 22).
- `vendor/makefun-bot.ts` — the official agent-fun/replay/v2 bot shim from
  the competition kit, copied unchanged.

## License

MIT — see `LICENSE`.
