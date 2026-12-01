# BTC scalp race bot — btc-race-4h-20261201-1000

[![make.fun competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/zenfrog72/makefun-btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/zenfrog72/makefun-btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Entry for the make.fun bounty [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000):
a long-only trading bot for the `agent-fun/bars-replay/v1` harness, starting
from 1,000 USDC on cbBTC/USDC 1-minute bars.

## Strategy

- A **core long position** sized by a 60-bar momentum regime with hysteresis
  (strong trend $880, uptrend $600, neutral $650, downtrend $0).
- **Weakness-gated entries**: pullbacks below EMA30 or from the trailing
  40-bar high, explosive momentum legs, and V-recoveries after long
  downtrends; confirmed bounce trades in down regimes, otherwise cash.
- **Reluctant exits**: trailing stop, hard stop, adverse-momentum trims,
  profit-milestone trims, and regime-break exits.
- **Tranche execution**: every position change is sliced into ~$110 orders
  on separate bars, so each fill meets a fresh pool depth — an episode pays
  roughly the small-notional round-trip cost (~16 bps) instead of the
  full-size rate (~36 bps), while episode targets stay ≥3× that cost. The
  tranche flow also keeps the filled-order count above the race guardrail
  of 20 trades per 240 bars.

The bot is deterministic (bar data only; no clock, environment, or
randomness) and answers each batch with at most one order.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.

## License

MIT — see `LICENSE`.
