# Arbitrage Lab

The Arbitrage Lab researches one **mechanism hypothesis** at a time, not a return curve. An experiment freezes a hypothesis, a multi-leg basket, instrument rule versions, recorded market events, an execution model, per-account capital and pre-declared falsification conditions; a run replays those events deterministically and reconciles the result against its own ledger.

The browser workbench is at `/arbitrage`. MCP exposes the same use cases through the `*_arbitrage_*` tools, including frozen runs and stress comparisons.

## What exists today

| Stage | Implemented | Evidence |
| --- | --- | --- |
| Instrument rule versions | `InstrumentSpecVersion` with native product id, economic underlying, quote/settlement/margin currency, quantity unit, multiplier, step, minimum size, funding, expiry, conversion, source URI + raw hash, confirmation, `observedAt`, `effectiveAt`. Key is `venue:productId`; a changed rule becomes a new `version`, and an unchanged rule is reused so captures do not churn versions | `packages/core/src/arbitrage/types.ts`, `packages/storage/src/arbitrage.ts` |
| Event datasets | `newbeing-events-v1`: book snapshots/deltas, trades, quotes, mark/index, funding settlements, rule changes, halts, official settlements, each with exchange time, local receive time, sequence, collector version, precision, quality | `packages/storage/src/events.ts` |
| Quality reporting | duplicates, out-of-order arrival, sequence gaps, snapshot resets, stale quotes, unknown precision | `inspectEvents` in `packages/core/src/arbitrage/events.ts` |
| Frozen experiments | spec ID = hash of every declared input; instrument content hashes; implementation fingerprint over `core` and `application` `dist` trees | `packages/application/src/arbitrage.ts`, `implementation.ts` |
| Multi-leg execution | order/cancel delay, post-only, partial fills, queue models (`trade-through`, `queue-position`, `depth-share`), late fills after a cancel request, remediation (`complete-missing`, `unwind-unhedged`, `hold-and-flag`) | `packages/core/src/arbitrage/engine.ts` |
| Multi-account ledger | per-account cash, reserve, positions with average entry, fees, funding, borrow fees, optional margin input, per-account risk state | same file |
| Reconciliation | single-currency net PnL must equal cash delta + position value delta; unmarked positions and mixed currencies report `null` with a reason | `reconcile` in the engine |
| Markout | 30s / 5m / 15m samples in settlement currency, sized by the contract multiplier and kept separate from net PnL | engine `matureMarkouts` |
| Bounded capture | public spot depth and native derivatives quotes, per-response receive time, event/duration/byte limits, cancellation, and retention of events recorded before a later public-read failure | `packages/application/src/capture.ts` |
| Run persistence and resume | Version 2 checkpoints store a running fill digest. Resume replays and verifies the saved prefix, including checkpoints with inline fills from a matching build | `runFrozenExperiment` |
| Paired stress tests | Replays explicit fee, latency, depth, and size assumptions against one baseline, then saves each scenario with its own spec and outcome IDs | `runArbitrageStress`, Evidence → Stress test |
| UI | `/arbitrage` loads spreads and run evidence when their respective panels are selected | `apps/web/src/components/arbitrage-lab.tsx` |

## Usage

The capture endpoint accepts a spot symbol, a derivative instrument ID, or both.

```sh
curl -X POST http://127.0.0.1:3000/api/arbitrage/capture \
  -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:3000' \
  -d '{"spotSymbol":"BTC/USDT","derivativeInstrumentId":"okx:perpetual:BTC-USDT-SWAP","maxEvents":60,"maxDurationMs":30000}'
```

Import a previously recorded file:

```sh
curl -X POST http://127.0.0.1:3000/api/arbitrage/datasets \
  -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:3000' \
  -d '{"events":[ ... ]}'
```

Publish a rule version (the response returns its content hash), freeze an experiment against a dataset, then run it:

```sh
curl -X POST http://127.0.0.1:3000/api/arbitrage/experiments -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:3000' -d @experiment.json
curl -X POST http://127.0.0.1:3000/api/arbitrage/runs -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:3000' -d '{"specId":"sha256:…"}'
```

`experiment.json` declares `hypothesis`, `datasetId`, `instrumentKeys`, `legs`, `policy`, `execution`, `capital`, `terminalPolicy`, `falsification` and `evidence`. See `packages/mcp/src/arbitrage-tools.ts` for the exact field names the MCP tool uses, and `/api/arbitrage/experiments` for the camelCase HTTP form.

### Paired stress tests

Run the frozen baseline and open **Evidence → Stress test**. To reopen a completed baseline or scenario from **Experiments**, select **View saved evidence**. Give the scenario a label and change at least one assumption. Each scenario keeps the baseline's event dataset, sample window, rule hashes, capital, terminal policy, and falsification conditions. An identical request reuses its saved scenario identity and first publication time.

```sh
curl -X POST http://127.0.0.1:3000/api/arbitrage/stress \
  -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:3000' \
  -d '{"specId":"<baseline spec ID>","scenario":{"label":"Higher fees and thinner book","takerFeeRate":"0.0015","bookLiquidityFraction":"0.25"}}'
```

`makerFeeRate` and `takerFeeRate` are absolute decimal fractions of notional. `orderDelayMs` is an absolute submit delay in milliseconds. `sizeMultiplier` scales every leg in its native units and the resulting sizes must satisfy each venue's lot rules. Setting `bookLiquidityFraction` in `[0, 1]` lets aggressive orders share that fraction of the recorded depth at each price. Only increases in observed size replenish available depth at an existing price, even at fraction `1`. Leaving the field empty inherits the baseline's snapshot behavior. Resting maker queues and last-mark terminal closes keep their declared execution rules.

Capacity and depth scenarios require size evidence for the affected legs inside the frozen sample. Capacity on a post-only leg requires recorded trades. The comparison gives a net PnL difference only when both runs finish with comparable, reconciled PnL in the same currency. The output includes per-leg fills, residual exposure, risk, and evidence provenance.

Read the latest 20 scenarios with `GET /api/arbitrage/stress?specId=<spec ID>` or `get_arbitrage_stress`. The MCP mutation is `run_arbitrage_stress`, which takes `spec_id` and uses snake_case for scenario fields. A baseline or scenario spec ID resolves to the same comparison. Saved comparisons remain readable after a build change. Running new scenarios requires the build recorded by the baseline or a new baseline frozen on the current build.

## Binding rules

- **Event visibility is local receive time.** A rule effective at 10:00, published at 10:02 and received at 10:03 is invisible before 10:03. `visiblePrefix` and the engine both key on `observedAt`.
- **Recorded liquidity.** Book and trade fills share the available quantity across orders. Quote-only market fills use the observed ask for buys and bid for sells. Valuation can use a recorded mark or index. A modeled terminal close requires a recorded mark. Opportunity rows pair books received within 30 seconds and expose both receive times.
- **Lot rules are instrument rules.** Before matching, the engine rejects a leg below `minimumQuantity` or off `quantityStep` and rounds partial fills down to the venue's quantity step.
- **No atomicity assumption.** Each leg fills independently; the engine never cancels or back-dates a fill. Exposure includes unconfirmed orders when the spec says so.
- **Accounts are separate.** An underfunded account buys only what its own cash covers; another account's profit or balance is never transferred.
- **Currencies are separate.** USDT, USDC, USD1 and USD are never merged. Multi-currency capital needs an observed FX input, and mixed-settlement reports have `netPnl: null`.
- **No funding invention.** Funding applies only from recorded `funding-settlement` events, only to perpetual/future exposure. `assumed` funding is rejected at freeze time.
- **Fixtures never substitute.** `test-fixture` provenance is accepted for flow tests only; a mixed fixture/public dataset is refused, and a public read failure fails the capture.
- **Dataset quality gates execution.** Imports can retain a quality report for inspection. An invalid dataset cannot back an opportunity or frozen run. Freeze selects the rule visible at the sample start, and later runs resolve that exact rule hash.
- **Implementation drift is detected.** `arbitrageImplementationHash()` walks all compiled JS under `@newbeing/core/dist` and `@newbeing/application/dist`, so a change in the event engine, matching model or normalization invalidates a frozen spec rather than silently reproducing a different number. The existing spot `researchImplementationHash()` and historical research results are unchanged.
- **Replay stays authoritative.** Arbitrage routes and MCP tools refuse while a frozen Replay owns the workspace.

## Model limits

- Queue models are declared assumptions. Fewer fills is not automatically more conservative; `depth-share` and `queue-position` can produce different fill sets from the same events, and the report exposes which model ran.
- Derivative margin is a local input, not an exchange liquidation engine. Liquidation safety is **not modelled**: `margin: null` in a report means the input was absent, and a local shortfall is a warning, not proof a real account would survive.
- With `official-settlement`, a report with open positions awaiting a recorded settlement reports `awaiting-settlement` and identifies the affected instruments.
- Carrying-cost research uses recorded funding only; a dataset with no settlement events reports `fundingEvents: 0` and an explicit missing-input note.
- Options and inverse contracts are not modelled by this engine.
- Markout is a diagnostic. It never changes the reconciled result.
- Run lists carry summaries. Retrieve a saved report with `GET /api/arbitrage/runs?runId=…` or the `get_arbitrage_run` MCP tool.

## Tests

```sh
pnpm --filter @newbeing/core exec vitest run tests/arbitrage.test.ts
pnpm --filter @newbeing/storage exec vitest run tests/events.test.ts
pnpm --filter @newbeing/application exec vitest run tests/arbitrage.test.ts tests/capture.test.ts
pnpm mcp:smoke
```
