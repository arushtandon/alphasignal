# Phase 2: offline daily strategy replay

Research only. Run from the repository root (verified on Node 24.14):

```powershell
node --test test/strategy-replay.test.js
node --permission --allow-fs-read=. --max-old-space-size=384 scripts/run-strategy-replay.js
node --permission --allow-fs-read=. --max-old-space-size=384 scripts/run-strategy-replay.js --market=US --json
```

`--market=Commodities` selects just the futures. Output goes to stdout. No server,
credentials, downloads, order API, checkpoint or cache writes. Missing benchmarks,
sector proxy series or dated US membership fail the run. The JSON includes annual
and aggregate metrics, missing symbols, capacity/sector/correlation rejections,
stale marks, pending orders and fingerprints of the local inputs.

## Observations on this cache

2022-01-01 through 2026-09-30, cumulative net return and daily close drawdown.
Counts below distinguish days with at least one qualifying signal from days with
at least one entry. Neither is the number of trades.

The union of trend and reversal candidates was nonempty on 1,147 of 1,190
eligible US sessions (96.4%), including 553 sessions without an MR signal.
For commodities this was 290 of 1,193 sessions, including 283 without MR.
These are pre-holdings research counts, not expected orders or guarantees.
In `--json`, `coverage` counts distinct dates, and `regimes` groups closed
trades by benchmark trend at signal time. Capped US reversal averaged
−0.096% per trade in flat markets. Sized commodity trend averaged −0.436%
in flat markets and −0.740% in down markets. None qualifies for live capital.

- US short MR: −32.73%, 32.73% DD, PF 0.793, −0.271% mean net trade, 1,390
  closed. 606 signal days and 518 entry days out of 1,190 scan days. Switching
  only to the 2R bracket returned −22.51%; sized and capped MR returned −21.78%.
- US capped reversal: +5.45%, 16.81% DD, PF 1.030, +0.071% mean net trade,
  1,026 closed, five still open. 682 signal days, 537 entry days. Annual
  returns: −13.20%, +4.43%, +4.05%, +5.07%, +6.43% through September 2026.
  Equal-ticket reversal returned +0.67%; sizing alone +4.94% with **lower**
  DD (15.79%) than the capped book. Capped US trend lost 33.58%.
- Commodity medium MR: −1.43%, 6.44% DD, PF 0.853, −0.369% mean net trade,
  36 closed despite a 75% win rate. 50 signal days, 29 entry days out of
  1,193 scan days. The 2R bracket returned −3.42%; capped MR −0.68%.
- Commodity capped trend: +3.74%, 5.65% DD, PF 1.172, +0.522% mean net trade,
  120 closed. 245 signal days, 109 entry days. Annual returns: +1.25%, −2.22%,
  −1.48%, +5.81%, +0.51% through September 2026. Equal tickets returned
  +6.49% with 12.19% DD; sizing alone +6.40% with 7.94% DD. Commodity capped
  reversal lost 3.38%.

These are not deployment results. US reversal's margin is small relative to
cost uncertainty. Commodity trend's 2025 gain exceeds its entire net gain; its
capped book averaged only 4.90% close exposure. The books are not matched for
exposure. No rule demonstrated a consistent improvement in all periods and markets.

## Timing and execution

- Prices from September 2020 through December 2021 are indicator warm-up only.
  Start flat in January 2022. Use fixed rules and sequential calendar-year
  evaluation periods through September 2026, carrying positions, capital and
  pending orders over year boundaries. No parameter fitting, selection by
  profit, or random train/test split. These are chronological **pseudo-out-of-
  sample** periods: earlier research already used this history. There is no
  untouched post-design holdout in this sample.
- `eligibleDates` counts sessions with at least one member with 275 bars and
  a warmed benchmark. `signalDates` counts qualifying dates before holdings or
  other portfolio limits. `tradeDays` counts actual entry days; `exposedDays`
  includes held positions. Final signals may remain pending. No daily quota.
- Frozen `US_SHORT_MR` and `COMMODITIES_MEDIUM_MR` use the setup registry,
  shared volatility gate, MR trigger/sector filter, levels and exit decisions.
  Only the risk-off/down portion of the server's market regime is needed:
  benchmark at or below SMA200 and SMA50 not rising over ten sessions. Require
  the same benchmark date for MR. `mr-2R` keeps MR entries and time limits,
  replacing the partial exit with a 1.5 ATR stop and 3 ATR full target.
  Trend and reversal call the same `researchCandidates` as shadow research,
  passing the historical index. Trend uses the preceding benchmark session.
- Rank by signal score, then ticker. Reserve capital at the signal close. Enter
  at the next book session's open or cancel if absent or the stop would be
  nonpositive. No rank substitutes or same-session capital recycling. Process
  the entry bar too. Gap through a stop fills at the worse open; stops precede
  targets on ambiguous bars. No favorable target improvement. The frozen MR
  runner starts on the next bar after a half exit. Missing held marks carry
  forward and are counted. No simulated liquidation at the sample boundary.
- Each independent long-only book starts with unit equity. One position per
  symbol, ten names maximum, up to 10% of equity each, cash constrained.
  `-sized` targets 0.35% equity risk using stop distance divided by the signal
  close (actual opening gaps can change risk). `-capped` also allows at most
  two names per sector and rejects pairwise Pearson correlation ≥0.75 or
  undefined using 60 matched close-return intervals up to the signal close.
- Reserve the full `implementation-cost-v1` round trip at entry, once per
  original notional (US 22 bp, commodities 62 bp). Returns and drawdowns use
  cash plus all open closing marks. Annual DD starts from prior year-end equity.
  PF is summed net winning P&L / absolute net losing P&L; `noLosses` distinguishes
  infinite PF from no evidence. Expectancy is unweighted mean net trade return
  or net return divided by initial fractional stop risk. These trade measures
  use closed positions only, attributed by exit date.

## Data limitations

- Under `data/research/`: `strategy-amendment-prices` US OHLC, SPY and sector
  ETFs, `fmp/us-universe.json` via `membershipAt` on the decision date and
  `fmp-profiles` for current sector labels. 622 symbols loaded; 186 candidate
  histories missing and one insufficient. 577,146 of 607,112 member sessions
  were usable. Two bars outside their reported range were retained. Missing
  delistings, imperfect reconstructed index changes and current sector labels
  can bias results. Broad sector ETFs approximate live mappings, not individual
  ticker overrides. The current rules do not need volume, absent from US OHLC.
- `exit-amendment-prices`: DBC, eight continuous futures and their tracking
  ETFs. 9,539 of 9,544 symbol sessions usable on the union calendar. Energy
  and metals are separate groups. One stale mark in the capped trend book.
  Fractional notional comparisons, **not** executable one-lot futures:
  no explicit contract multipliers, roll trades, margin or intraday session
  reconstruction. Daily OHLC cannot establish intrabar path. No dividends,
  cash yield or additional taxes beyond repository costs.
- Cache SHA-256: US `209110fc12f548c58dabe1243941f2dd69a2ee5e0b6be22a417375dc9233621d`;
  commodities `b1c72ecf9b2bd28d3044b2cf4e11c31310cda13229bbd68afa62edd523c1f363`.

## Promotion is a separate decision

`GET /api/risk/promotion` reports blockers. The IBKR new tab reads it on
demand; it does not advance the stage. The admin-only advance route also
requires the pre-existing canonical validation, liquidity/risk evidence and
execution checks. Neither watchlist signals nor results from this script are
accepted as independent evidence.

For the corrected `mr-atr-gap-v1` book, record a genuine independent study
in `DATA_DIR/strategy-validation.json` only after freezing the strategy and
testing on unseen data. The required fields are `cohort`, `costVersion`,
`generatedAt`, `frozenAt`, `untouched`, `afterCosts`, `pointInTimeUniverse`
and `outOfSample` containing `start`, `end`, `profitFactor`, `maxDrawdownPct`
and `expectancyPct` by `up`, `flat`, `down`. Dates are ISO, percentages are
percentage points, and validation expires after seven days. A new rule set
requires a new cohort. Do not relabel a replay or fill missing values with zero.

The server independently counts closed paper trades linked to this cohort's
published decisions. It needs 100 distinct profitable-on-average round trips
across at least 20 signal dates, fresh matching orders and positions, and no
unresolved ledger items. Use the broker's execution-level export to investigate
missing legs, corrections or fees; a position snapshot cannot recover them.
