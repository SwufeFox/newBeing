export interface ArbitrageInstrumentRow {
  key: string;
  venue: string;
  underlying: string;
  settlementCurrency: string;
  effectiveAt: number;
  version: number;
}

export interface ArbitrageDatasetRow {
  datasetId: string;
  events: number;
  startAt: number;
  endAt: number;
  createdAt: string;
}

export interface ArbitrageExperimentRow {
  specId: string;
  hypothesis: string;
  datasetId: string;
  createdAt: string;
  parentSpecId: string | null;
}

export interface ArbitrageRunRow {
  runId: string;
  specId: string;
  outcomeId: string;
  status: string;
  createdAt: string;
  hasReport: boolean;
}

export interface ArbitrageOverview {
  instruments: ArbitrageInstrumentRow[];
  datasets: ArbitrageDatasetRow[];
  experiments: ArbitrageExperimentRow[];
  runs: ArbitrageRunRow[];
}

export interface ArbitrageOpportunityLeg {
  instrumentKey: string;
  venue: string;
  price: string;
  observedAt: number;
}

export interface ArbitrageOpportunity {
  buy: ArbitrageOpportunityLeg;
  sell: ArbitrageOpportunityLeg;
  grossSpread: string;
  netSpread: string | null;
  executableUnits: string;
  feeBasis: string;
}

export function formatArbitrageAmount(value: string | null, currency: string | null): string {
  if (value === null) return "unavailable";
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return `${value}${currency === null ? "" : ` ${currency}`}`;
  const magnitude = Math.abs(parsed);
  const digits = magnitude >= 1000 ? 2 : magnitude >= 1 ? 4 : 6;
  return `${parsed.toFixed(digits)}${currency === null ? "" : ` ${currency}`}`;
}

/** Signed change with an explicit sign; direction never rests on colour alone. */
export function formatSignedAmount(value: string | null): string {
  if (value === null) return "—";
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return value;
  return `${parsed > 0 ? "+" : ""}${value}`;
}

export function evidenceLabel(state: string): string {
  switch (state) {
    case "observed": return "Observed";
    case "assumed": return "Assumed";
    case "missing": return "Missing";
    case "invalid": return "Invalid";
    default: return state;
  }
}

export function legStatusLabel(status: string): string {
  switch (status) {
    case "filled": return "Filled";
    case "partially-filled": return "Partial";
    case "pending": return "Working";
    case "rejected": return "Rejected";
    case "cancelled": return "Cancelled";
    default: return status;
  }
}

export async function readArbitrageJson<T>(url: string, options: RequestInit, unavailable: string): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...options });
  const payload = await response.json().catch(() => { throw new Error(unavailable); });
  if (!response.ok) throw new Error((payload as { error?: string } | null)?.error ?? unavailable);
  return payload as T;
}
