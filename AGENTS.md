# Repository Guidelines

## Project Overview

newBeing is a local-first, AI-native trading research workstation: a pnpm monorepo with a Next.js workbench, deterministic research and Replay engines, Paper-only execution, SQLite persistence, and a local stdio MCP server.

- Public market data, deterministic backtests, Replay, Paper accounts, saved research, and local AI/MCP access.
- Everything runs on the operator's machine; SQLite defaults to `.newbeing/` and moves with `NEWBEING_DATA_DIR`.
- One rule outranks convenience: **never invent data**. No fabricated fills, inferred balances or FX rates, future candles, or silent substitution when a lookup fails.
- Trading is **Paper only**. There is no live order route and no exchange credential handling.
- Saved strategy source is text, never executable. Only reviewed built-in strategies run.

## Architecture & Data Flow

```mermaid
flowchart LR
  browser[Browser UI] --> web[Next.js UI + API routes]
  web --> app[@newbeing/application]
  app --> core[@newbeing/core]
  app --> market[@newbeing/market-data]
  app --> storage[@newbeing/storage]
  mcp[Local MCP stdio server] --> app
  browser -. public klines .-> binance[Binance public WebSocket]
```

- Dependency direction is one-way: `core` is the base; `market-data` and `storage` depend on `core`; `application` composes all three; `web` and `mcp` are callers only. `web` and `mcp` are never execution engines or secret stores.
- `core` is pure and synchronous: types, strategies, backtest, ledger, Paper, Replay, spot, policy, factors. No network, filesystem, clock, or randomness.
- `market-data` owns public transport and normalization: CCXT adapters, native derivatives/options clients, completed-window helpers (`fetchLatestCompletedCandles`, `fetchCompletedCandlesRange`), and request coalescing.
- `storage` owns SQLite schema, migrations, transactions, repositories, and immutable research snapshots (Drizzle + `better-sqlite3`, WAL).
- `application` contains use cases behind dependency objects so tests can inject clocks, adapters, and failure points.
- `web` serves public exchange requests server-side; the browser subscribes directly only to Binance's public kline stream. `mcp` exposes application/storage operations over local stdio; it must not duplicate domain calculations or accept executable model output.
- Determinism contracts: strategies see the candle prefix ending at the evaluated bar; signals generated at a close fill at the **next bar open**; entry-bar stops are allowed while entry-bar targets wait; stops win ambiguous OHLC ranges; fees, slippage, and precision are explicit. Replay exposes only the revealed prefix of a frozen dataset, and Replay fills use the next revealed bar's open.

## Key Directories

- `apps/web/src/app/` — App Router pages and `api/*` route handlers.
- `apps/web/src/components/` — workstation UI; kebab-case file names (`bottom-dock.tsx`, `watchlist.tsx`, `arbitrage-lab.tsx`), thin `components/ui/` bridges over ak-ui.
- `apps/web/src/lib/` — client/server helpers: route error mapping (`research-route.ts`), loopback guard (`local-api-guard.ts`), derivatives HTTP (`derivatives-http.ts`), formatting, i18n.
- `apps/web/src/store/workspace.ts` — Zustand workspace state and persisted client preferences.
- `apps/web/src/proxy.ts` — Next 16 middleware equivalent (`export function proxy`), matched on `/api/:path*`.
- `apps/web/tests/` — Vitest route, guard, and helper contracts.
- `packages/core/src/` — domain contracts and deterministic math; `arbitrage/` holds the event-level multi-leg engine, rule versions, quality checks and PnL reconciliation; `packages/core/bench/` has informational benchmarks.
- `packages/application/src/` — use cases and orchestration seams (`index.ts` holds `runResearchBacktest`; `research-inputs.ts`, `sweep.ts`, `train-holdout.ts`, `evaluations.ts`, `replay.ts`, `paper.ts`, `spot.ts`, `derivatives.ts`, `arbitrage.ts`, `capture.ts`, `implementation.ts`).
- `packages/market-data/src/` — exchange adapters, normalized contracts, derivatives normalization and fixtures.
- `packages/storage/src/` — `db.ts` migrations, `schema.ts`, repositories, `spot.ts`, `derivatives.ts`, `snapshots.ts`, `research.ts`, plus `events.ts` (immutable event chunks) and `arbitrage.ts` (rule versions, frozen specs, runs).
- `packages/mcp/src/` — `server.ts`, `tools.ts`, `derivatives-tools.ts`, `arbitrage-tools.ts`, `ai-guidance.ts`, `smoke.ts`.
- `e2e/` — Playwright browser/API flows, API stubs (`api-mocks.ts`), fixture Replay helpers (`replay-api.ts`).
- `docs/` — behavior specs and dated decision records.
- `.agents/skills/ak-ui/` — the local ak-ui design skill.

## Development Commands

Run from the repository root with pnpm:

```sh
pnpm install
pnpm dev          # build:packages, then next dev (webpack) on 127.0.0.1
pnpm start        # serve the built web app
pnpm build
pnpm typecheck
pnpm lint
pnpm test         # build:packages, then package suites serially
pnpm exec playwright install chromium   # once per machine
pnpm test:e2e
pnpm mcp
pnpm mcp:smoke
pnpm bench
```

- Add a dependency in the current checkout with `pnpm install --no-frozen-lockfile`; CI installs with `--frozen-lockfile` and fails on drift.
- Single package: `pnpm --filter @newbeing/storage test`.
- Single file / test name: `pnpm --filter @newbeing/core exec vitest run tests/backtest.test.ts -t "fees"`.
- Single browser spec: `pnpm exec playwright test e2e/workstation.e2e.ts`.
- Playwright starts its own dev server on `127.0.0.1:3100` with `.next-e2e` and fixtures unless `PLAYWRIGHT_BASE_URL` points at an existing loopback server.

## Code Conventions & Common Patterns

- TypeScript is strict: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax` (`tsconfig.base.json`, ES2022, `moduleResolution: "Bundler"`). ESLint makes explicit `any` an error (`eslint.config.mjs`).
- Use `.js` extensions on package-relative imports, including type imports; web code uses the `@/` alias. Respect manifest export maps and keep each package's public API in `src/index.ts`.
- Keep `core` calculations synchronous and side-effect free. Network, clock, filesystem, and randomness belong at adapter/application/storage/route boundaries.
- Retain dependency-object seams in `packages/application/src/*`, for example `{ now, marketAdapter, candleProvenance }` on `runResearchBacktest`, and injected adapters in sweep/paper/replay use cases. Tests inject clocks and failure points.
- Fail explicitly. Invalid domain transitions throw `Error`; money/precision violations throw `LedgerValidationError` (`packages/core/src/ledger.ts`); routes translate these into 400/409/422 rather than degrading to empty results. Shared mapping sends syntax errors to 400, typed `ResearchError` to its `status`, and other research failures to 422 (`apps/web/src/lib/research-route.ts`).
- Parse request bodies with Zod `safeParse`, return explicit statuses, and set `Cache-Control: no-store` where required. State-changing routes require same-host `Origin` plus JSON and reject non-loopback `Host` headers (`apps/web/src/lib/local-api-guard.ts`).
- Persist through one immediate SQLite transaction per mutation. Re-check Replay and ownership guards **inside** the transaction, not only in the route, so a concurrent workspace switch cannot interleave (`packages/storage/src/spot.ts`, `paper-orders.ts`). Keep read paths read-only: serve an existing wallet without an upsert so polling never contends for the write lock.
- Research publication is write-once and content-addressed: canonical JSON + SHA-256, temp file flush, non-overwriting hard link, byte verification, then metadata (`packages/storage/src/snapshots.ts`). Readers verify bytes rather than trusting the registry. Reruns use saved inputs and reject outcome drift.
- Component files are kebab-case; tests are `*.test.ts` and browser specs are `*.e2e.ts` (`research-route.ts`, `paper-recovery.test.ts`, `workflow-continuity.e2e.ts`).
- Browser state lives in `apps/web/src/store/workspace.ts` as typed Zustand actions with `persist`. Select grouped fields with `useShallow`. The URL owns the active workspace; persisted client state excludes it. Server sync is optimistic on `updatedAt`; a stale write gets 409, adopts the server version, and retries once.
- Polling components pause on `document.hidden` and use the narrowest API view available (for example `/api/paper?view=positions`).
- MCP tools are registered only in `packages/mcp/src/tools.ts` and `derivatives-tools.ts`; the smoke test asserts the exact approved tool list, so adding or renaming a tool requires updating `smoke.ts` deliberately. Tool payloads use the versioned envelope `{ schemaVersion: 1, ok, data, error: { code, retryable, nextAction } }`; failures are returned, not thrown as prose.
- Browser-mutating routes and MCP writes both refuse during a frozen Replay (`assertResearchAvailable`, `*ReplayBlocked`); keep that guard ahead of any data read that could reveal future bars.
- Arbitrage research never treats an OHLC touch as a maker fill, never assumes cross-venue atomicity, never merges USDT/USDC/USD without an observed FX input, and never values an unmarked position at zero. See `docs/arbitrage-lab.md` before changing `packages/core/src/arbitrage/`.
- UI work follows the local ak-ui contract (`.agents/skills/ak-ui/`): CSS imported into the `ak-ui` Tailwind layer, brand values mapped to `--ak-*` tokens, desktop density retained, and 44px touch targets restored under `(hover: none), (pointer: coarse)`.
- Fixture-fed responses must stay labeled. `NEWBEING_E2E_FIXTURES=1` produces deterministic data outside production; never present fixtures or synthetic candles as live market data.

## Important Files

- `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml` — scripts, workspaces, native build allowlist, release-age exclusions.
- `tsconfig.base.json`, `eslint.config.mjs`, `playwright.config.ts` — shared compiler, lint, and E2E settings.
- `apps/web/next.config.ts` — `NEWBEING_NEXT_DIST_DIR`, `transpilePackages`, tracing and server externals.
- `apps/web/AGENTS.md` — binding Next.js rule: read the relevant guide under `node_modules/next/dist/docs/` from `apps/web/` before writing web code (this Next version differs from training data).
- `apps/web/src/lib/research-route.ts`, `derivatives-http.ts`, `local-api-guard.ts` — route error/status, Replay guard, and loopback/origin guard helpers.
- `packages/storage/src/schema.ts`, `db.ts`, `snapshots.ts`, `research.ts` — schema, transactional migrations, immutable snapshots, publication validation.
- `packages/storage/src/paper-orders.ts`, `replay.ts`, `spot.ts` — guarded Paper intents, Replay cursor/revision checks, spot wallets.
- `packages/application/src/research-inputs.ts` — Replay gating, implementation hash, saved-input reconstruction, outcome identity.
- `docs/functional-architecture.md` — audit/delivery plan (package responsibilities, target boundaries, safety invariants); `docs/derivatives.md`, `docs/sweeps.md`, `docs/research-evaluations.md`, `docs/paper-recovery.md`, `docs/spot-foundation-closure.md` — behavior specs and closure evidence.
- `docs/ai-interaction-design.md` (MCP workflow), `docs/design-plan.md` (UI hierarchy), `docs/cross-venue-plan.md` / `docs/cross-venue-audit.md` (dated decisions and audits), `docs/research/references.md` (pinned references and licensing). Treat dated status claims as historical; verify current behavior in source.
- `README.md` — product boundaries and local workflow; `e2e/HANDOFF.md` — fixture-backend limits.

## Runtime/Tooling Preferences

- Node `>=22.12` (CI pins Node 24); `packageManager: pnpm@12.10.1`. Use pnpm workspace commands — never npm or yarn.
- Next.js 16.4.6; dev and the Playwright server use the Webpack dev bundler and bind `127.0.0.1`/loopback only. `pnpm build` runs `next build`. Web `typecheck` runs `next typegen && tsc --noEmit` because route types are generated.
- SQLite via `better-sqlite3` + Drizzle in WAL mode with `busy_timeout`; `pnpm-workspace.yaml` `allowBuilds` controls native builds (`better-sqlite3`, `esbuild` allowed; `bufferutil`, `ccxt`, `unrs-resolver` denied). `minimumReleaseAgeExclude` records the only release-age exceptions; expect to add one when adopting a very fresh dependency version.
- Packages expose types from `src/` but runtime entry points from `dist/`. `build:packages` runs sequentially `core → market-data → storage → application`; always build before running or typechecking a consumer. A stale `dist` can pass typecheck and fail at runtime.
- Environment: `NEWBEING_DATA_DIR` (state root, default `.newbeing/`), `NEWBEING_NEXT_DIST_DIR`, `NEWBEING_E2E_FIXTURES=1` (deterministic providers outside production), `NEWBEING_MARKET_DATA_FIXTURE=1` (derivatives fixtures outside production), `NEWBEING_DERIVATIVES_LIVE=1` (opt-in live market-data test), `PLAYWRIGHT_BASE_URL` (loopback only), `PLAYWRIGHT_API_STUBS=1` (browser-only mocks).
- Public exchange access needs network reachability (Binance, OKX, Deribit, Coinbase, Kraken); no API keys are required for documented workflows.
- CI (`.github/workflows/ci.yml`) runs in order: `pnpm install --frozen-lockfile`, `test`, `typecheck`, `lint`, `build`, Chromium install, `test:e2e`, `mcp:smoke`.
- `apps/web/next-env.d.ts` is generated and ignored; never hand-edit or commit it.

## Testing & QA

- Vitest `5.0.5` for packages and web routes (`*.test.ts`); Playwright `1.64.1` for browser/API E2E (`*.e2e.ts`). The `application`, `storage`, and `web` vitest configs set a 20s test timeout; hooks keep the 10s default. MCP's `test` and `smoke` scripts both run `tsx src/smoke.ts`.
- Suites: `packages/*/tests/`, `apps/web/tests/`, `e2e/`. `pnpm test` builds packages first and runs suites serially. No coverage threshold is configured, so do not assume coverage gates.
- Storage-backed tests must isolate state: `closeDatabaseForTests()`, a fresh `mkdtempSync` directory, `process.env.NEWBEING_DATA_DIR = directory`, then close and remove it in cleanup. Never run storage tests against the default/shared database. See `packages/storage/tests/derivatives.test.ts`.
- Crash/restart behavior uses subprocess stages in `packages/storage/tests/paper-recovery.test.ts` (`crashAt`: `created`, `submitted`, `wallet-write`, `committed`), asserting persisted recovery and idempotency at exit 73.
- Snapshot interruption is proven at `temp-written`, `file-published`, and `metadata-published` (`packages/storage/tests/snapshots.test.ts`); Replay guards inject SQLite `RAISE(ABORT)` triggers (`replay-execution.test.ts`).
- E2E defaults to `NEWBEING_E2E_FIXTURES=1`, a fresh `.newbeing/e2e-<NEWBEING_E2E_RUN_ID>` directory (`NEWBEING_E2E_DATA_DIR` overrides) shared by server and workers, port 3100, and `.next-e2e`. One worker; 120s test/navigation timeouts; CI uses one retry and forbids `.only`. `PLAYWRIGHT_BASE_URL` must be `localhost`, `127.0.0.1`, or `::1`.
- `PLAYWRIGHT_API_STUBS=1` selects browser-only mocks; real-ledger and real-Replay cases deliberately skip in that mode (Paper full-close, proxy guard, manual Replay training, evaluation/research-history flows, and the derivatives→Replay handoff).
- MCP verification uses the stdio smoke client (`packages/mcp/src/smoke.ts`) against a disposable `NEWBEING_DATA_DIR`. It checks the approved tool list, guidance, frozen research reproduction, arbitrage stress comparisons, draft non-executability, and Replay restrictions.
- `pnpm bench` builds core and runs `packages/core/bench/backtest.mjs` on synthetic 1k/10k/100k bars, reporting backtest and signal timings plus heap delta. Override with `BENCH_SIZES`, `BENCH_WARMUPS`, `BENCH_REPEATS`, `BENCH_POSITION_FRACTION`. Results are informational, never CI gates.
- Before claiming a change works, run the specific test or scenario that exercises it — a passing unrelated suite is not proof. For UI changes, inspect the real browser at desktop and narrow widths, including keyboard focus, open/closed, disabled, error, and loading states.
