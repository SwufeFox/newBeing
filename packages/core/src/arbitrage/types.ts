/** Arbitrage research domain: mechanism hypothesis, versioned instrument rules,
 *  recorded market events, multi-leg execution and per-account ledgers.
 *
 *  Everything here is pure and synchronous. Hashing, clocks, transport and file
 *  IO live in storage/application; this module only describes what must be frozen. */

export type VenueId = "binance" | "okx" | "deribit" | "coinbaseexchange" | "kraken";

/** Where a value came from. Fixture data can never stand in for a failed public read. */
export type Provenance = "public-live" | "recorded-history" | "test-fixture" | "simulated-fill" | "shadow-quote";
export type EvidenceState = "observed" | "assumed" | "missing" | "invalid";

/** Rule text captured from an exchange document, with the exact bytes retained. */
export interface RuleSource {
  uri: string;
  /** Exchange publication time when the source states one; null when unknown. */
  publishedAt: number | null;
  /** Local receive time. This is the earliest moment the rule is knowable locally. */
  observedAt: number;
  /** SHA-256 of the retained raw text. */
  rawHash: string;
  confirmation: "confirmed" | "unconfirmed" | "conflicted";
}

export interface FundingTerms {
  /** Decimal string, fraction per funding interval. */
  rate: string;
  intervalMs: number;
  /** Scheduled settlements (UTC ms) that are known and recorded, ascending. */
  settlements: readonly number[] | null;
}

export interface ExpiryTerms {
  at: number;
  settlement: "cash" | "physical";
  /** Decimal string per unit, or null when the official value is unknown. */
  officialPrice: string | null;
}

export interface ConversionRule {
  /** Rules that change the position unit (split, rebase, contract conversion). */
  kind: "split" | "reverse-split" | "rebase" | "contract-conversion";
  /** Decimal ratio applied to held units: newUnits = oldUnits / ratio for split-like rules. */
  ratio: string;
  effectiveAt: number;
}

/** One immutable version of a product's economic and rule identity. */
export interface InstrumentSpecVersion {
  /** Stable local key for one product: `${venue}:${productId}`. It never carries a
   *  version, so an event recorded under the product still resolves after the rule is
   *  superseded. `version` and the stored content hash distinguish the rule revisions. */
  key: string;
  venue: VenueId;
  /** Exchange-native product id (e.g. `BTC-USDT-SWAP`). */
  productId: string;
  version: number;
  /** Economic underlying, uppercase (e.g. `BTC`). */
  underlying: string;
  /** Currency the price is quoted in. */
  quoteCurrency: string;
  /** Currency the contract settles in. Not interchangeable with quote. */
  settlementCurrency: string;
  /** Currency posted as collateral/margin, when the venue requires one. */
  marginCurrency: string | null;
  quantityUnit: "base" | "contract";
  /** Base units per contract as a decimal string. `"1"` for spot-like units. */
  contractMultiplier: string;
  quantityStep: string;
  priceTick: string;
  /** Smallest tradable size, in the instrument's own quantity unit. A leg below it
   *  is unrunnable and must be rejected rather than filled at a fractional size. */
  minimumQuantity: string;
  /** Smallest tradable notional in settlement currency, when the venue states one. */
  minimumNotional: string | null;
  marketType: "spot" | "perpetual" | "future" | "option";
  funding: FundingTerms | null;
  expiry: ExpiryTerms | null;
  conversion: ConversionRule | null;
  source: RuleSource;
  /** Effective start of the rule in exchange time. */
  effectiveAt: number;
  /** Set when a later rule version supersedes this one; null while current. */
  supersededAt: number | null;
}

export type MarketEventKind =
  | "book-snapshot"
  | "book-delta"
  | "trade"
  | "quote"
  | "mark"
  | "index"
  | "funding-settlement"
  | "rule-change"
  | "halt"
  | "resume"
  | "official-settlement";

export interface BookLevel { price: string; quantity: string }

/** Every event records exchange time, local receive time, sequence and quality.
 *  A precision the source did not provide is `null`, never invented. */
export interface MarketEvent {
  id: string;
  kind: MarketEventKind;
  instrumentKey: string;
  venue: VenueId;
  /** Exchange timestamp (UTC ms) as reported, or null when the source omits it. */
  exchangeTime: number | null;
  /** Local receive timestamp (UTC ms). Decision visibility uses this. */
  observedAt: number;
  /** Reported time resolution in ms; null when the feed does not state one. */
  timePrecisionMs: number | null;
  /** Per-stream sequence number when the venue provides one. */
  sequence: number | null;
  collectorVersion: string;
  provenance: Provenance;
  quality: "ok" | "stale" | "suspect";
  payload: MarketEventPayload;
}

export type MarketEventPayload =
  | { kind: "book-snapshot"; bids: readonly BookLevel[]; asks: readonly BookLevel[] }
  | { kind: "book-delta"; side: "bid" | "ask"; price: string; quantity: string }
  | { kind: "trade"; price: string; quantity: string; aggressor: "buy" | "sell" | "unknown"; tradeId: string }
  | { kind: "quote"; bid: string | null; ask: string | null }
  | { kind: "mark"; price: string }
  | { kind: "index"; price: string }
  | { kind: "funding-settlement"; rate: string; amount: string; currency: string; settlementTime: number }
  | { kind: "rule-change"; specKey: string; summary: string }
  | { kind: "halt"; reason: string }
  | { kind: "resume"; reason: string }
  | { kind: "official-settlement"; price: string; currency: string };

export interface EventQualityIssue {
  code:
    | "DUPLICATE_EVENT"
    | "OUT_OF_ORDER"
    | "SEQUENCE_GAP"
    | "SNAPSHOT_RESET"
    | "STALE_QUOTE"
    | "INSTRUMENT_MISMATCH"
    | "UNKNOWN_PRECISION";
  eventId: string;
  detail: string;
  state: "invalid" | "missing";
}

export interface EventQualityReport {
  events: number;
  issues: readonly EventQualityIssue[];
  gaps: number;
  duplicates: number;
  outOfOrder: number;
  snapshotResets: number;
  staleQuotes: number;
  /** Events whose payload is unusable for a price decision. */
  invalid: number;
  usable: boolean;
}

/** Immutable chunk of events plus the manifest that indexes it. */
export interface EventDatasetManifest {
  datasetId: string;
  format: "newbeing-events-v1";
  chunks: readonly EventChunkRef[];
  instruments: readonly string[];
  range: { startAt: number; endAt: number };
  collectors: readonly string[];
  provenance: readonly Provenance[];
  quality: EventQualityReport;
  coverage: { fundingSettlements: number; rules: number; hasDepth: boolean; hasTrades: boolean };
  createdAt: string;
}

export interface EventChunkRef {
  chunkId: string;
  firstEventId: string;
  lastEventId: string;
  firstObservedAt: number;
  lastObservedAt: number;
  events: number;
  bytes: number;
}

/** Execution assumptions. Queue behavior is a model, not a market law. */
export interface ExecutionModel {
  id: string;
  version: string;
  orderDelayMs: number;
  cancelDelayMs: number;
  /** How a resting order advances in the queue. */
  queueModel: "trade-through" | "queue-position" | "depth-share";
  /** Fraction of trade volume at the level allocated to this order under depth-share. */
  /** Share of level volume allocated when the depth-share model is selected. */
  depthShare: string | null;
  /** Venue/maker fee as a decimal fraction of notional. */
  makerFeeRate: string;
  takerFeeRate: string;
  /** Slippage applied to aggressive fills, as a decimal fraction. */
  slippageRate: string;
  /** Fraction of recorded book depth available to aggressive orders. Requires observed size. */
  bookLiquidityFraction?: string;
}

export interface ArbitrageStressAssumptions {
  label: string;
  makerFeeRate?: string;
  takerFeeRate?: string;
  orderDelayMs?: number;
  bookLiquidityFraction?: string;
  sizeMultiplier?: string;
}

export interface BasketLeg {
  clientOrderId: string;
  /** Capital account this leg trades in. Settlement currency must match the account currency. */
  account: string;
  instrumentKey: string;
  side: "buy" | "sell";
  /** Contract or base units, decimal string. */
  quantity: string;
  orderType: "limit" | "market";
  limitPrice: string | null;
  postOnly: boolean;
}

/** Risk envelope declared before the run. Nothing here may be chosen after the fact. */
export interface BasketPolicy {
  maxUnhedgedExposure: string;
  maxNakedTimeMs: number;
  /** Include the worst possible fills of working orders in the exposure limit. */
  countPendingExposure: boolean;
  failurePolicy: "complete-missing" | "unwind-unhedged" | "hold-and-flag";
  remediationPriceLimit: string | null;
  exitPriceLimit: string | null;
}

export interface BasketIntent {
  id: string;
  hypothesis: string;
  legs: readonly BasketLeg[];
  policy: BasketPolicy;
}

export interface FalsificationCondition {
  code: string;
  description: string;
  metric: "netPnl" | "fundingPnl" | "maxUnhedgedExposure" | "nakedTimeMs" | "costRatio";
  comparator: ">" | ">=" | "<" | "<=";
  threshold: string;
}

export type TerminalPolicy = "close-at-last-event" | "leave-open" | "official-settlement";

export interface CapitalAllocation {
  account: string;
  venue: VenueId;
  currency: string;
  amount: string;
}

/** The frozen experiment. Any change to an effective field creates a new spec. */
export interface ExperimentSpec {
  specId: string;
  parentSpecId: string | null;
  stressScenario?: ArbitrageStressAssumptions;
  hypothesis: string;
  datasetId: string;
  /** Instrument spec versions this experiment freezes; a leg may not point outside it. */
  instruments: readonly { key: string; contentHash: string }[];
  instrumentSpecs: readonly { key: string; contentHash: string }[];
  basket: BasketIntent;
  execution: ExecutionModel;
  fees: { maker: string; taker: string; fundingScenario: "recorded" | "none" | "assumed" };
  latency: { orderMs: number; cancelMs: number };
  capital: readonly CapitalAllocation[];
  terminalPolicy: TerminalPolicy;
  sample: { startAt: number; endAt: number };
  falsification: readonly FalsificationCondition[];
  evidence: {
    dataset: Provenance;
    instruments: EvidenceState;
    funding: EvidenceState;
    fx: EvidenceState;
    depth: EvidenceState;
  };
  implementation: { format: number; hash: string; components: readonly string[] };
  createdAt: string;
}

export interface RunCheckpoint {
  /** Format 2 stores a fill-history digest in state in place of the full array. */
  format?: 2;
  runId: string;
  specId: string;
  eventCursor: string | null;
  /** Strategy/execution state after replaying the prefix through `eventCursor`. */
  state: string;
  ledger: string;
  pendingOrders: string;
  updatedAt: string;
}

export interface LegExecutionReport {
  clientOrderId: string;
  instrumentKey: string;
  requested: string;
  filled: string;
  remaining: string;
  status: "pending" | "partially-filled" | "filled" | "rejected" | "cancelled";
  fees: string;
  reasons: readonly string[];
  lateReports: number;
}

export interface RunReport {
  runId: string;
  specId: string;
  outcomeId: string;
  status: "completed" | "awaiting-settlement" | "cancelled" | "failed";
  legs: readonly LegExecutionReport[];
  accounts: readonly AccountLedger[];
  /** Residual base-unit exposure per underlying; zero only when truly flat. */
  residualExposure: Readonly<Record<string, string>>;
  fundingEvents: number;
  pnl: PnlReconciliation;
  markout: readonly MarkoutSample[];
  risk: {
    maxUnhedgedExposure: string;
    nakedTimeMs: number;
    breaches: readonly string[];
    /** Peaks and actual unhedged duration in the base units of each underlying. */
    exposureByUnderlying?: Readonly<Record<string, {
      maxGrossExposure: string;
      maxUnhedgedExposure: string;
      maxPotentialExposure: string;
      nakedTimeMs: number;
    }>>;
  };
  costs: { fees: string; slippage: string; funding: string; borrow: string };
  evidence: {
    provenance: readonly Provenance[];
    state: EvidenceState;
    funding?: EvidenceState | "not-applicable";
    unavailable: readonly string[];
  };
  falsification: readonly FalsificationResult[];
  createdAt: string;
}

export interface PnlReconciliation {
  currency: string | null;
  netPnl: string | null;
  pricePnl: string;
  fees: string;
  funding: string;
  borrowFees: string;
  /** Cash change plus marked position change must equal netPnl for a single currency. */
  cashDelta: string;
  positionValueDelta: string;
  reconciled: boolean;
  /** Currencies are never merged without an explicit FX input. */
  comparable: boolean;
  note: string | null;
}

export interface MarkoutSample {
  instrumentKey: string;
  at: number;
  horizonMs: number;
  /** Decimal string, settlement currency. Diagnostic only; never added to netPnl. */
  markout: string;
  matured: boolean;
}

export interface FalsificationResult {
  code: string;
  triggered: boolean;
  observed: string | null;
  state: EvidenceState;
  detail: string;
}

export interface AccountLedger {
  id: string;
  venue: VenueId;
  account: string;
  currency: string;
  cash: string;
  reserved: string;
  realized: string;
  fees: string;
  funding: string;
  borrowFees: string;
  positions: readonly { instrumentKey: string; underlying: string; quantity: string; baseEquivalent: string }[];
  /** Margin/liquidation inputs present locally. Absent means "not modelled". */
  margin: { currency: string; balance: string; required: string; sufficient: boolean } | null;
  riskState: "normal" | "margin-warning" | "margin-shortfall";
}
