import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_WORKSPACE_STATE } from "@newbeing/core";
import { closeDatabaseForTests, getDatabase, saveWorkspaceState } from "@newbeing/storage";
import { sql } from "drizzle-orm";
import { GET } from "../src/app/api/accounts/route.js";

let directory: string;
const previousDirectory = process.env.NEWBEING_DATA_DIR;
beforeEach(() => {
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-account-routes-"));
  process.env.NEWBEING_DATA_DIR = directory;
});
afterEach(() => {
  closeDatabaseForTests();
  if (previousDirectory === undefined) delete process.env.NEWBEING_DATA_DIR;
  else process.env.NEWBEING_DATA_DIR = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
});

describe("account overview HTTP boundary", () => {
  it("serves an empty local overview without opening a wallet", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ mode: "paper", source: "local-ledger", wallets: [], summary: { walletCount: 0, pendingOrderCount: 0 } });
    expect(getDatabase().get<{ count: number }>(sql`SELECT count(*) AS count FROM paper_accounts`)?.count).toBe(0);
  });

  it("returns a conflict instead of account data during Replay", async () => {
    saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay" });
    const response = await GET();
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Account overview is unavailable during Replay." });
  });

  it("reports unreadable persisted state as an uncached error rather than an empty balance", async () => {
    saveWorkspaceState(DEFAULT_WORKSPACE_STATE);
    getDatabase().run(sql`UPDATE workspace_states SET payload = '{' WHERE id = 1`);
    const response = await GET();
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json();
    expect(payload.error).toEqual(expect.any(String));
    expect(payload).not.toHaveProperty("wallets");
  });
});
