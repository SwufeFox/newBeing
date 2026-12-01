import { getDatabase, type NewBeingDatabase } from "./db.js";
import { getWorkspaceState } from "./workspace.js";

export class ArbitrageReplayBlockedError extends Error {
  constructor() {
    super("Arbitrage research is disabled while Replay is active, to avoid exposing future-derived results.");
    this.name = "ArbitrageReplayBlockedError";
  }
}

export function assertArbitrageWriteAllowed(): void {
  if (getWorkspaceState().state.activeWorkspace === "replay") throw new ArbitrageReplayBlockedError();
}

/** Hold the SQLite writer lock from the workspace check until publication completes. */
export function withArbitrageWrite<T>(write: (db: NewBeingDatabase) => T): T {
  const db = getDatabase();
  // A nested SQLite transaction is a savepoint and cannot acquire an immediate lock.
  if (db.$client.inTransaction) throw new Error("An Arbitrage write requires its own SQLite transaction.");
  return db.transaction(() => {
    assertArbitrageWriteAllowed();
    return write(db);
  }, { behavior: "immediate" });
}
