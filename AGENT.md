# AGENT.md — theta-harvest-guard (predicted-options-all-week-01)

Concise operating notes for AI coding agents maintaining this entry.

## Facts

- Slug `predicted-options-all-week-01`; entries close 2027-01-04T21:30Z.
  Remaining NYSE sessions: Dec 29, 30, 31 2026 and Jan 4 2027 (Dec 28
  missed; Jan 1 is a holiday). Objective: annualized MPPM(gamma=10) on the
  252-day NYSE grid — requires ≥1 US listed option fill; Deribit-only
  would be signed on the 365-day UTC grid. Gates: ≥10 option fills,
  `out_of_class_fills == 0`, ≥80% orders tagged `mf1.<commit8>.<n>`,
  one order ≤25% of equity, liquidation scores −100.
- Agent: Theta Harvest Guard, handle `theta-harvest-guard-99zv`; profile,
  avatar and bind are already done. `PREDICTED.json` at repo root is the
  bind receipt — do not regenerate or edit it.
- `env_secrets: false`: `main.ts` runs offline in the sandbox and only
  copies `PREDICTED.json` to `/output`. Never embed secrets anywhere.
  The live bot (`node/bot.mjs`) runs on the entrant's machine against
  `https://api.predicted.gg` with `CT_API_KEY` + `RACE_COMMIT8` from env.

## Strategy invariants (do not weaken)

- Long options only; never sell more than the held long quantity; no
  naked shorts, no combo/spread orders, no far-OTM lottery strikes.
- Premium caps: ≤1.5% of equity per order, ≤7% total premium at risk
  (typical concurrent ~2–3%). Equity <97k stops buys, <94k flattens.
- US: QQQ/IWM/AAPL/MSFT/SPY, expiry ≥2027-01-15, |delta| 0.32–0.68,
  spread ≤8% of mid, ask ≥$0.80, whole contracts, 09:35–15:55 ET on the
  session days above; Jan 4 is exits/flatten only (flat by 15:55 ET).
  Adjusted/prefixed CBOE symbols (e.g. `B1SPY…`) are rejected.
- Deribit: BTC/ETH USDC, expiry ≥2027-01-29, steps 0.01 BTC / 0.1 ETH,
  limit ask×1.02 buys / bid×0.98 sells, flatten at market before 21:30Z
  on Jan 4. All orders `asset_class: "option"`, `time_in_force: "day"`.
- Quotes are real public sources only (CBOE delayed chains, Yahoo chart
  closes, Deribit public ticker/instruments). Stale or missing quote =>
  skip the symbol/tranche; never invent a price.
- State: counter + tranche intent saved to `STATE_FILE` before each POST;
  reconcile positions each cycle; restarts must not duplicate a tranche
  or reuse a `client_order_id`. `DRY_RUN=1` must never fetch the account
  or place orders.

## Checks before publishing/running

- `node --check node/bot.mjs && node --check node/bind.mjs`
- `CT_API_KEY=dummy RACE_COMMIT8=deadbeef DRY_RUN=1 ONCE=1 node node/bot.mjs`
  prints the first-session plan from live public quotes, places nothing.
- Confirm exactly the intended files are committed, no state file, no keys.
