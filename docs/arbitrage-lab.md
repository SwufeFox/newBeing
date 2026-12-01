# Arbitrage Lab

The Arbitrage Lab researches one **mechanism hypothesis** at a time, not a return curve. An experiment freezes a hypothesis, a multi-leg basket, instrument rule versions, recorded market events, an execution model, per-account capital and pre-declared falsification conditions; a run replays those events deterministically and reconciles the result against its own ledger.

Route: `/arbitrage`. MCP exposes the same use cases through `list_arbitrage_*`, `freeze_arbitrage_experiment`, `run_arbitrage_experiment` and `get_arbitrage_run`; there is no second implementation.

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
| Markout | 30s / 5m / 15m samples, matured only when enough time has been revealed; never added to net PnL | engine `matureMarkouts` |
| Bounded capture | public spot depth and native derivatives quotes, hard event/duration/byte budgets, cancellation, resumable without duplicating events, explicit failure on a public-read error | `packages/application/src/capture.ts` |
| Run persistence and resume | checkpoint every N events, event budget, resume re-derives the prefix and refuses a mismatched checkpoint | `runFrozenExperiment` |
| UI | `/arbitrage`: Opportunities, Experiments, Evidence panels | `apps/web/src/components/arbitrage-lab.tsx` |

## Usage

Capture a small public sample (bounded, real public reads only):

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

## Binding rules

- **Event visibility is local receive time.** A rule effective at 10:00, published at 10:02 and received at 10:03 is invisible before 10:03. `visiblePrefix` and the engine both key on `observedAt`.
- **No invented prices.** A fill needs a recorded book level, recorded print or recorded quote. A market order with no book and no mark does not fill, and a position without a mark keeps net PnL `null` instead of valuing it at zero.
- **Lot rules are instrument rules.** A leg below `minimumQuantity` or off `quantityStep` is rejected at freeze time; the engine never fills a fractional size the venue could not place.
- **No atomicity assumption.** Each leg fills independently; the engine never cancels or back-dates a fill. Exposure includes unconfirmed orders when the spec says so.
- **Accounts are separate.** An underfunded account buys only what its own cash covers; another account's profit or balance is never transferred.
- **Currencies are separate.** USDT, USDC, USD1 and USD are never merged. Multi-currency capital needs an observed FX input, and mixed-settlement reports have `netPnl: null`.
- **No funding invention.** Funding applies only from recorded `funding-settlement` events, only to perpetual/future exposure. `assumed` funding is rejected at freeze time.
- **Fixtures never substitute.** `test-fixture` provenance is accepted for flow tests only; a mixed fixture/public dataset is refused, and a public read failure fails the capture.
- **Implementation drift is detected.** `arbitrageImplementationHash()` walks all compiled JS under `@newbeing/core/dist` and `@newbeing/application/dist`, so a change in the event engine, matching model or normalization invalidates a frozen spec rather than silently reproducing a different number. The existing spot `researchImplementationHash()` and historical research results are unchanged.
- **Replay stays authoritative.** Arbitrage routes and MCP tools refuse while a frozen Replay owns the workspace.

## Model limits

- Queue models are declared assumptions. Fewer fills is not automatically more conservative; `depth-share` and `queue-position` can produce different fill sets from the same events, and the report exposes which model ran.
- Derivative margin is a local input, not an exchange liquidation engine. Liquidation safety is **not modelled**: `margin: null` in a report means the input was absent, and a local shortfall is a warning, not proof a real account would survive.
- Carrying-cost research uses recorded funding only; a dataset with no settlement events reports `fundingEvents: 0` and an explicit missing-input note.
- Options and inverse contracts are not modelled by this engine.
- Markout is a diagnostic. It never changes the reconciled result.

## Tests

```sh
pnpm --filter @newbeing/core exec vitest run tests/arbitrage.test.ts
pnpm --filter @newbeing/storage exec vitest run tests/events.test.ts
pnpm --filter @newbeing/application exec vitest run tests/arbitrage.test.ts tests/capture.test.ts
pnpm mcp:smoke
```
