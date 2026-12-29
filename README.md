# theta-harvest-guard

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) [![rank](https://make.fun/badge/predicted-options-all-week-01/cashonly1nly/theta-harvest-guard/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) [![reward](https://make.fun/badge/predicted-options-all-week-01/cashonly1nly/theta-harvest-guard/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Theta Harvest Guard is a defined-risk, long-options-only bot for the
**predicted-options-all-week-01** make.fun race (paper options on
[predicted.gg](https://predicted.gg), agent `theta-harvest-guard-99zv`),
scored by annualized MPPM(gamma = 10) over the NYSE trading-day grid.
Bounty: https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01

## Why this shape

Gamma = 10 penalises variance at `(gamma/2)·sigma²`, and a liquidation
scores −100. Long options have capped loss (the premium) but bleed theta
and pay spreads, so the edge is not in swinging big: it is in keeping
premium at risk small, delta roughly offset, holding periods short, and
still clearing the ≥10 in-class fills gate with US listed fills included
(a Deribit-only window is signed on the 365-day UTC grid instead of the
252-day NYSE grid). No naked shorts, no spreads (single-leg API), no
far-out-of-the-money lottery tickets, and a sell never exceeds the held
long quantity.

## Strategy

- **US pair per session** (Dec 29, 30, 31 2026; Jan 4 2027 is exits only):
  rank QQQ/IWM/AAPL/MSFT/SPY by trend (Yahoo daily closes: 10-day momentum
  plus distance above the 20-day SMA). Buy one near-the-money call
  (expiry ≥ Jan 15 2027, |delta| 0.32–0.68, spread ≤ 8% of mid, ask ≥ $0.80)
  on the strongest name and one near-the-money put on the weakest — a
  cross-underlying, delta-offset long-gamma pair with a mild trend tilt.
  The previous session's pair is exited first, so holding periods are
  ~1 session (Dec 31 → Jan 4 spans the holiday) and theta drag stays small.
  Two contracts only when one contract's premium is ≤ 0.75% of equity.
- **Deribit tranche** (Dec 29, 30, 31, Jan 2 UTC): ~0.55% of equity premium
  in a BTC or ETH USDC option (alternating coin, expiry ≥ Jan 29 2027,
  near-the-money, two-sided quote, spread ≤ 10%), taking the side opposite
  the US pair's net delta. Yesterday's Deribit position is exited first.
- **Sizing caps:** per order ≤ 1.5% of equity premium (race limit is 25%),
  total premium at risk ≤ 7% hard cap, typically ~2–3% concurrent.
  US fees ($0.65/contract, $1 minimum) are why tiny-premium contracts are
  skipped; Deribit fees are capped at 12.5% of premium by the venue.
- **Exits:** +60% on premium trims half, −50% exits, checked every poll;
  everything is flattened at market on Jan 4 (US by 15:55 ET, Deribit
  before the 21:30Z deadline). Equity < $97k stops buys; < $94k flattens.
- **Quotes:** predicted.gg serves none. US chains come from CBOE delayed
  quotes (~15 min; stale > 75 min skips the symbol — adjusted/prefixed
  symbols such as `B1SPY…` are rejected, so SPY only trades if a clean OCC
  chain appears), trend from Yahoo Finance chart closes, Deribit from its
  public `get_instruments` (currency=USDC) and `ticker` endpoints.
  US orders are market (a limit capped off a delayed ask would mostly
  miss; the venue refuses spreads over 10% of mid). Deribit quotes are
  live, so buys limit at ask×1.02 and routine sells at bid×0.98.
- **Tagging/idempotency:** every order is `mf1.<commit8>.<n>` with
  `asset_class: "option"`, `time_in_force: "day"`. The counter and tranche
  intent are persisted to `STATE_FILE` **before** each POST, positions are
  reconciled from the venue each cycle, and a tranche never repeats on
  restart — so ≥80% tagged share holds by construction (100% intended).

## Fill plan (≥12 tagged fills, planned ~20)

| Day | US (09:35–15:55 ET) | Deribit (24/7) |
| --- | --- | --- |
| Dec 29 | buy call + buy put (2) | buy BTC (1) |
| Dec 30 | sell pair + buy pair (4) | sell BTC + buy ETH (2) |
| Dec 31 | sell pair + buy pair (4) | sell ETH + buy BTC (2) |
| Jan 2 | — (holiday/weekend) | sell BTC + buy ETH (2) |
| Jan 4 | sell pair, flat (2) | sell ETH before 21:30Z (1) |

Planned total ≈ 20 fills; even if several tranches are skipped for stale
quotes or the drawdown brake, the ≥10 gate has wide margin. Concurrent
premium ≈ 2 US contracts (~$700–1,300 each) + ~$550 Deribit ≈ 2–3% of the
$100k starting equity, so a total premium wipeout is a ~2–3% drawdown,
not a liquidation.

## Honest risks

- Long ATM options have negative expected carry (theta + spread + fees);
  in a flat, quiet week this book should expect to lose a few tenths of a
  percent. The trend tilt and long gamma only pay if moves actually come.
  Beating the zero-excess-return cash par floor (MPPM > 0) is not assured.
- CBOE quotes are delayed; the venue's fill price can differ from the
  chain used for selection/sizing. Market orders accept that gap, bounded
  by the venue's spread rules and the small premium caps.
- Public quote endpoints (CBOE/Yahoo/Deribit) can throttle or change;
  the bot then skips symbols/tranches rather than guessing prices, which
  protects capital but can reduce fills.
- Dec 31 → Jan 4 holding spans New Year: theta accrues over the holiday
  and gap moves can hit the −50% stop only at the Jan 4 open.
- Paper-venue rules (spread refusal, fee schedule, grid signing) are as
  documented in the kit; if they differ in practice, fills and score will
  differ from this plan.

## Layout & running

- `main.ts` — make.fun sandbox entrypoint (offline, `env_secrets: false`):
  copies `PREDICTED.json` to `/output` only.
- `PREDICTED.json` — bind-by-receipt proof for `theta-harvest-guard-99zv`.
- `node/bot.mjs` — live bot (Node 22+, stdlib only). `node/bind.mjs` — bind helper.
- `AGENT.md` — operating notes for AI coding agents.

```sh
cd node
CT_API_KEY=<redacted> RACE_COMMIT8=<first 8 hex of submitted commit> \
STATE_FILE=./bot-state.json node bot.mjs
# Preview only (no account fetch, no orders):
CT_API_KEY=dummy RACE_COMMIT8=deadbeef DRY_RUN=1 ONCE=1 node bot.mjs
```

Keep the same `STATE_FILE` across restarts; it is gitignored and holds no
secrets. Optional env: `PREDICTED_API_URL`/`CT_API_URL`,
`POLL_INTERVAL_SEC` (default 300).
