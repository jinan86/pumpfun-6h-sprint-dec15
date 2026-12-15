# Six-Hour Flow Surfer

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jinan86/pumpfun-6h-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jinan86/pumpfun-6h-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint (Dec 15)
on make.fun's `pumpfun-replay` template. Paper money only: no real funds,
no wallet, no signing — the bot only answers replay batches with orders.

## Strategy

The final window is six hours and the guardrail wants round trips on at
least twenty different coins inside it, so the bot runs two tracks:

- **Core: pullback + returning flow.** A coin becomes a core candidate
  when its curve is mature (6–50 SOL real reserve, past its first
  minutes, some trade history), trades 5–55% below the peak it already
  proved it can reach, is not in freefall or already vertical, and the
  last ~6 minutes show strong returning buy flow: buy volume at least
  1.6× sell volume, at least 0.4 SOL net inflow, several distinct buyers.
- **Convex sizing and exits.** Core positions start at 0.22 SOL (clipped
  to 95% of the harness per-order cap) and scale in by 0.32 SOL clips
  only while winning, up to three adds. Losers are cut at −10%, flat
  positions leave on a no-traction timer, and winners ride behind a wide
  trailing exit (armed at +20%, out after giving back 25% of the peak
  mark) with a 60-minute hard stop, so the occasional moonshot pays for
  the many small losses. A cooldown prevents immediate re-entry, and
  never-traded coins rank first.
- **Breadth filler.** Whenever the distinct-coin pace falls behind what a
  six-hour window demands (target 32), up to two tiny 0.03 SOL filler
  positions rotate through fresh, still-trading coins with fast
  take-profit/stop/time exits, banking the guardrail cheaply; behind
  pace, the core entry bar also eases slightly and its time stop shortens.

Decisions are a pure function of the batches received — no clock, no
environment, no randomness — so two executions produce byte-identical
order logs.

## Layout

- `main.ts` — the strategy and entrypoint (Node 22, TypeScript as-is).
- `vendor/makefun-bot.ts` — the official kit SDK shim, copied byte-identical.

## License

MIT — see `LICENSE`.
