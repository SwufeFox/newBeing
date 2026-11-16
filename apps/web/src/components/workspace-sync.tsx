"use client";

import { useEffect } from "react";
import { replayIdentity, toSharedWorkspaceState, useWorkspaceStore } from "@/store/workspace";
import { SUPPORTED_EXCHANGES, type ExchangeId, type WorkspaceState } from "@newbeing/core";
import { WORKSPACE_PATH } from "@/lib/workspace-routes";

interface WorkspaceEnvelope {
  state: WorkspaceState;
  updatedAt: number;
}

/** Field-by-field equality for the projected shared state, so a store
 *  notification that only touched local slices (hover, dock, inspector) costs
 *  no JSON serialisation. Kept explicit: every shared field must appear here. */
function sharedWorkspaceEqual(current: WorkspaceState, prior: WorkspaceState): boolean {
  return current.symbol === prior.symbol &&
    current.timeframe === prior.timeframe &&
    current.exchange === prior.exchange &&
    current.mode === prior.mode &&
    current.activeWorkspace === prior.activeWorkspace &&
    current.selectedStrategyId === prior.selectedStrategyId &&
    current.activeBacktestId === prior.activeBacktestId &&
    current.activeReplayId === prior.activeReplayId &&
    current.visibleRange.from === prior.visibleRange.from &&
    current.visibleRange.to === prior.visibleRange.to &&
    current.layout.watchlistWidth === prior.layout.watchlistWidth &&
    current.layout.inspectorWidth === prior.layout.inspectorWidth &&
    current.layout.bottomHeight === prior.layout.bottomHeight;
}

async function readRemote(): Promise<WorkspaceEnvelope | null> {
  try {
    const response = await fetch("/api/workspace", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null || !("state" in payload) || !("updatedAt" in payload)) return null;
    return payload as WorkspaceEnvelope;
  } catch {
    return null;
  }
}

export function WorkspaceSync(): null {
  useEffect(() => {
    let stopped = false;
    let ready = false;
    let lastServerTime = 0;
    let lastLocalWrite = 0;
    let lastSyncedJson = "";
    let revision = 0;
    let identityRevision = 0;
    let isSending = false;
    let isPolling = false;
    /* A stale `expectedUpdatedAt` costs one conflict. Retry once against the
       version the server just returned; a genuinely newer remote edit still
       wins because the second write conflicts too and stops. */
    let conflictRetries = 0;
    let lastFocusRefreshAt = 0;
    let pendingSend = false;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let poll: number | undefined;
    const currentJson = (): string => JSON.stringify(toSharedWorkspaceState(useWorkspaceStore.getState()));

    const sendState = async (): Promise<void> => {
      if (stopped) return;
      if (isSending) {
        pendingSend = true;
        const current = useWorkspaceStore.getState();
        if (current.activeWorkspace === "replay" && current.replayConfirmedJson !== replayIdentity(current)) {
          useWorkspaceStore.setState({ replaySyncError: "Replay confirmation is queued until the pending server request finishes. You can cancel the switch." });
        }
        return;
      }
      isSending = true;
      const sentState = toSharedWorkspaceState(useWorkspaceStore.getState());
      const stateJson = JSON.stringify(sentState);
      const sentIdentity = replayIdentity(sentState);
      const sentIdentityRevision = identityRevision;
      const sentRevision = revision;
      /* Optimistic concurrency: commit only if the server row is still at the
         version this tab last read. A stale request that hung in the browser
         and lands later is rejected instead of overwriting newer state, so a
         retry does not have to wait for the old request to finish. */
      const expectedVersion = lastServerTime;
      const timeout = setTimeout(() => {
        const current = useWorkspaceStore.getState();
        if (!stopped && sentIdentityRevision === identityRevision && current.activeWorkspace === "replay" && current.replayConfirmedJson !== sentIdentity) {
          useWorkspaceStore.setState({ replaySyncError: "The server request timed out and will be retried automatically. You can cancel the switch." });
        }
      }, 10_000);
      try {
        const response = await fetch("/api/workspace", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...sentState, expectedUpdatedAt: expectedVersion }),
          // A hung write must settle so the next attempt can run. If the server
          // actually committed before the abort, its version moved ahead and the
          // retry gets a 409 carrying the authoritative state, so the late
          // arrival can no longer overwrite anything.
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          if (response.status === 409) {
            // The server rejected this write as stale. Adopt its authoritative
            // state; the local change that lost simply becomes unsynced and the
            // next local edit (or an explicit retry) resends against the new
            // version. No waiting on the losing request is required.
            let conflictJson: string | null = null;
            try {
              const conflict = (await response.json()) as WorkspaceEnvelope & { error: string };
              if (stopped) return;
              conflictJson = JSON.stringify(conflict.state);
              lastServerTime = Math.max(lastServerTime, conflict.updatedAt);
              lastSyncedJson = conflictJson;
              if (sentRevision === revision && sentIdentityRevision === identityRevision) {
                const store = useWorkspaceStore.getState();
                if (store.activeWorkspace !== "replay" || replayIdentity(store) === replayIdentity(conflict.state)) {
                  store.setFromRemote(conflict.state, conflict.updatedAt);
                } else {
                  useWorkspaceStore.setState({ replaySyncError: "The server changed the requested Replay state. Retry or cancel the switch." });
                }
              }
            } catch { /* A malformed conflict body still counts as a failed write. */ }
            /* A workspace switch made while the row moved (for example after a
               Replay command) must not leave the shell on the new view while the
               server still refuses the old one. Retry the surviving local intent
               once against the version just learned. */
            if (conflictJson !== null && currentJson() !== conflictJson && conflictRetries < 1) {
              conflictRetries += 1;
              pendingSend = true;
            }
            return;
          }
          throw new Error(`Workspace sync failed (${response.status}).`);
        }
        const envelope = (await response.json()) as WorkspaceEnvelope;
        if (stopped) return;
        conflictRetries = 0;
        const serverJson = JSON.stringify(envelope.state);
        lastLocalWrite = envelope.updatedAt;
        lastServerTime = Math.max(lastServerTime, envelope.updatedAt);
        lastSyncedJson = serverJson;
        // An older response must never overwrite or confirm a newer selection,
        // even if the user navigated away and back to identical values.
        if (sentIdentityRevision !== identityRevision || replayIdentity(useWorkspaceStore.getState()) !== sentIdentity) return;
        if (replayIdentity(envelope.state) !== sentIdentity) {
          if (useWorkspaceStore.getState().activeWorkspace === "replay") {
            useWorkspaceStore.setState({ replaySyncError: "The server changed the requested Replay state. Retry or cancel the switch." });
          } else if (currentJson() === stateJson) {
            useWorkspaceStore.getState().setFromRemote(envelope.state, envelope.updatedAt);
          }
        } else {
          useWorkspaceStore.getState().markSynced(envelope.updatedAt);
          if (envelope.state.activeWorkspace === "replay") {
            useWorkspaceStore.setState({ replayConfirmedJson: sentIdentity, replaySyncError: null });
          }
        }
      } catch {
        if (!stopped && sentIdentityRevision === identityRevision && replayIdentity(useWorkspaceStore.getState()) === sentIdentity && useWorkspaceStore.getState().activeWorkspace === "replay" && useWorkspaceStore.getState().replayConfirmedJson !== sentIdentity) {
          useWorkspaceStore.setState({ replaySyncError: "Could not confirm Replay with the server. Retry or cancel the switch." });
        }
      } finally {
        clearTimeout(timeout);
        isSending = false;
        if (pendingSend && !stopped) {
          pendingSend = false;
          void sendState();
        }
      }
    };

    const pollRemote = async (): Promise<void> => {
      if (stopped || !ready || document.hidden || isSending || isPolling || currentJson() !== lastSyncedJson) return;
      const readRevision = revision;
      isPolling = true;
      try {
        const next = await readRemote();
        if (stopped || !next || isSending || readRevision !== revision || currentJson() !== lastSyncedJson || next.updatedAt <= lastServerTime) return;
        lastServerTime = next.updatedAt;
        if (next.updatedAt <= lastLocalWrite) return;
        lastSyncedJson = JSON.stringify(next.state);
        useWorkspaceStore.getState().setFromRemote(next.state, next.updatedAt);
        if (next.state.activeWorkspace === "replay" && replayIdentity(useWorkspaceStore.getState()) === replayIdentity(next.state)) {
          useWorkspaceStore.setState({ replayConfirmedJson: replayIdentity(next.state), replaySyncError: null });
        }
      } finally {
        isPolling = false;
      }
    };

    const refreshWhenVisible = (): void => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastFocusRefreshAt < 250) return;
      lastFocusRefreshAt = now;
      void pollRemote();
    };

    const synchronize = async (): Promise<void> => {
      if (!useWorkspaceStore.persist.hasHydrated()) await useWorkspaceStore.persist.rehydrate();
      if (stopped) return;
      const readRevision = revision;
      const remote = await readRemote();
      if (stopped) return;
      if (readRevision !== revision) {
        void sendState();
      } else if (remote) {
        lastServerTime = remote.updatedAt;
        const localTimestamp = useWorkspaceStore.getState().syncUpdatedAt;
        if (remote.updatedAt >= localTimestamp) {
          lastSyncedJson = JSON.stringify(remote.state);
          useWorkspaceStore.getState().setFromRemote(remote.state, remote.updatedAt);
          if (remote.state.activeWorkspace === "replay" && replayIdentity(useWorkspaceStore.getState()) === replayIdentity(remote.state)) {
            useWorkspaceStore.setState({ replayConfirmedJson: replayIdentity(remote.state), replaySyncError: null });
          }
        } else {
          void sendState();
        }
      } else if (useWorkspaceStore.getState().activeWorkspace === "replay") {
        useWorkspaceStore.setState({ replaySyncError: "Could not confirm Replay with the server. Retry or cancel the switch." });
      } else {
        lastSyncedJson = currentJson();
      }
      const location = new URL(window.location.href);
      const handoffExchange = location.searchParams.get("exchange");
      const handoffSymbol = location.searchParams.get("symbol");
      const handoffAccount = location.searchParams.get("account");
      if (location.pathname === WORKSPACE_PATH.terminal && handoffExchange && SUPPORTED_EXCHANGES.includes(handoffExchange as ExchangeId)
        && handoffSymbol && /^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}$/.test(handoffSymbol) && (handoffAccount === "legacy" || handoffAccount === "shared-spot")) {
        const store = useWorkspaceStore.getState();
        store.setWorkspace("terminal");
        store.setExchange(handoffExchange as ExchangeId);
        store.setSymbol(handoffSymbol);
        store.setPaperAccountMode(handoffAccount);
        store.setDockTab("positions");
        window.history.replaceState(null, "", WORKSPACE_PATH.terminal);
      }
      ready = true;
      useWorkspaceStore.getState().setWorkspaceReady(true);
      if (!isSending && currentJson() !== lastSyncedJson) void sendState();
      poll = window.setInterval(() => { void pollRemote(); }, 3_000);
      document.addEventListener("visibilitychange", refreshWhenVisible);
      window.addEventListener("focus", refreshWhenVisible);
    };

    const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
      const currentShared = toSharedWorkspaceState(state);
      const priorShared = toSharedWorkspaceState(previous);
      const sharedChanged = !sharedWorkspaceEqual(currentShared, priorShared);
      if (sharedChanged) revision += 1;
      if (replayIdentity(state) !== replayIdentity(previous)) {
        identityRevision += 1;
        if (state.replayConfirmedJson || state.replaySyncError) {
          useWorkspaceStore.setState({ replayConfirmedJson: null, replaySyncError: null });
        }
      }
      if (!ready || stopped) return;
      if (state.replayRetry !== previous.replayRetry) {
        clearTimeout(debounce);
        void sendState();
        return;
      }
      if (!sharedChanged) return;
      const stateJson = JSON.stringify(currentShared);
      if (stateJson === lastSyncedJson && !isSending && state.activeWorkspace !== "replay") return;
      const isOnlyContinuous = currentShared.activeWorkspace === priorShared.activeWorkspace && currentShared.symbol === priorShared.symbol &&
        currentShared.timeframe === priorShared.timeframe && currentShared.exchange === priorShared.exchange &&
        currentShared.selectedStrategyId === priorShared.selectedStrategyId && currentShared.activeBacktestId === priorShared.activeBacktestId &&
        currentShared.activeReplayId === priorShared.activeReplayId;
      clearTimeout(debounce);
      /* Chart pan/zoom and splitter drags are view-only and arrive at pointer
         rate. Coalesce them into one write after the user pauses instead of
         hitting SQLite while the gesture is still moving. */
      if (isOnlyContinuous) debounce = setTimeout(() => void sendState(), 400);
      else void sendState();
    });

    void synchronize();
    return () => {
      stopped = true;
      unsubscribe();
      clearTimeout(debounce);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refreshWhenVisible);
    };
  }, []);
  return null;
}
