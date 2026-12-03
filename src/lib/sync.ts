import { useEffect } from "react";
import { useChats, usePortfolio, useSettings, type AuthUser, type Conversation } from "@/store";
import type { Holding } from "@/lib/finance";
import { api } from "./api";
import { services } from "./live";
import { mergeById, mergeList, mergeSettings } from "./syncMerge";

// Cloud sync through the Equidy server (Postgres): the signed-in user's portfolio, watchlist, conversations and settings
// are saved on the server and restored on any device. Last writer wins, compared by modification time.

const PUSH_DEBOUNCE_MS = 2500;
const PUSH_MAX_WAIT_MS = 15_000;

interface SyncedSettings {
  theme: string;
  currency: string;
  riskFree: number;
  liveTicks: boolean;
  responseStyle: string;
  riskProfile: string;
  profile: { name: string; email: string };
}

interface UserData {
  portfolio: { holdings: Holding[]; watchlist: string[] };
  chats: Conversation[];
  settings: Partial<SyncedSettings>;
  updatedAt: number;
}

const modifiedKey = (uid: string) => `equidy.sync.modified.${uid}`;
const readModified = (uid: string) => {
  try { return Number(localStorage.getItem(modifiedKey(uid))) || 0; } catch { return 0; }
};
const writeModified = (uid: string, t: number) => {
  try { localStorage.setItem(modifiedKey(uid), String(t)); } catch { /* storage unavailable */ }
};

function collect(updatedAt: number): UserData {
  const { holdings, watchlist } = usePortfolio.getState();
  const s = useSettings.getState();
  return {
    portfolio: { holdings, watchlist },
    chats: useChats.getState().conversations,
    settings: { theme: s.theme, currency: s.currency, riskFree: s.riskFree, liveTicks: s.liveTicks, responseStyle: s.responseStyle, riskProfile: s.riskProfile, profile: s.profile },
    updatedAt,
  };
}

let applying = false;

function apply(d: UserData) {
  applying = true;
  try {
    if (d.portfolio) usePortfolio.setState({ holdings: d.portfolio.holdings ?? [], watchlist: d.portfolio.watchlist ?? [] });
    if (Array.isArray(d.chats)) useChats.setState({ conversations: d.chats });
    if (d.settings && typeof d.settings === "object") {
      const cur = useSettings.getState();
      useSettings.getState().set({ ...(d.settings as Partial<typeof cur>), profile: { ...cur.profile, ...(d.settings.profile ?? {}) } });
    }
  } finally {
    applying = false;
  }
}

export type SyncState = "off" | "syncing" | "synced" | "error";
let state: SyncState = "off";
let errorMessage = "";
const listeners = new Set<(s: SyncState) => void>();
const setState = (s: SyncState) => {
  state = s;
  if (s === "synced" || s === "off") errorMessage = "";
  listeners.forEach((l) => l(s));
};
const SYNC_FAILED = "Your latest changes aren't saved to your account yet. Equidy will keep trying.";
const fail = (err: unknown) => {
  // The server explains actionable cases (too much data, signed out); show that to the user.
  const status = (err as { status?: number }).status ?? 0;
  errorMessage = status >= 400 && status < 500 && err instanceof Error ? `Not saved to your account: ${err.message}` : SYNC_FAILED;
  setState("error");
};
export const syncState = () => state;
/** Why the last sync failed, or "" once a later one succeeds. Stays set while a retry is running. */
export const syncError = () => errorMessage;
export function onSyncState(fn: (s: SyncState) => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

const syncedKey = (uid: string) => `equidy.sync.synced.${uid}`;
const readSynced = (uid: string) => {
  try { return Number(localStorage.getItem(syncedKey(uid))) || 0; } catch { return 0; }
};
const writeSynced = (uid: string, t: number) => {
  try { localStorage.setItem(syncedKey(uid), String(t)); } catch { /* storage unavailable */ }
};

const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 5 * 60_000;

const EMPTY: UserData = { portfolio: { holdings: [], watchlist: [] }, chats: [], settings: {}, updatedAt: 0 };

function merge(base: UserData, ours: UserData, theirs: UserData): UserData {
  return {
    portfolio: {
      holdings: mergeById(base.portfolio.holdings, ours.portfolio.holdings, theirs.portfolio?.holdings ?? []),
      watchlist: mergeList(base.portfolio.watchlist, ours.portfolio.watchlist, theirs.portfolio?.watchlist ?? []),
    },
    chats: mergeById(base.chats, ours.chats, theirs.chats ?? []),
    settings: mergeSettings<SyncedSettings>(base.settings, ours.settings, theirs.settings ?? {}),
    updatedAt: ours.updatedAt,
  };
}

const settingsKey = () => JSON.stringify(collect(0).settings);

/**
 * Starts syncing for a signed-in user; returns a function that stops it.
 * Changes are tracked from the first moment, so edits made while the cloud copy is still loading
 * (or can't be loaded) are never mistaken for old data. Nothing is uploaded until a load has succeeded.
 */
export function startSync(user: AuthUser): () => void {
  const base = collect(0);
  let stopped = false;
  let ready = false;
  let editedBeforeReady = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryMs = RETRY_MIN_MS;
  let firstPending = 0;
  let loading = false;
  let lastSettings = settingsKey();

  // Signing into another account re-labels this browser's data before the old sync stops; leave it alone then.
  const foreignData = () => {
    const owner = usePortfolio.getState().owner;
    return !!owner && owner !== user.id;
  };

  const scheduleRetry = (fn: () => Promise<void>) => {
    if (stopped) return;
    clearTimeout(retry);
    retry = setTimeout(() => void fn(), retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  };

  const push = async () => {
    clearTimeout(timer);
    clearTimeout(retry);
    timer = retry = undefined;
    firstPending = 0;
    if (foreignData()) return;
    setState("syncing");
    const body = collect(readModified(user.id) || Date.now());
    try {
      await api("/api/data", { method: "PUT", body });
      writeSynced(user.id, body.updatedAt);
      retryMs = RETRY_MIN_MS;
      if (!stopped) setState("synced");
    } catch (err) {
      console.warn("[equidy] cloud sync: push failed:", err);
      if (stopped) return;
      fail(err);
      scheduleRetry(push);
    }
  };

  /** Brings this device and the cloud copy together after a successful load. */
  const reconcile = async (remote: UserData | null) => {
    const localModified = readModified(user.id);
    const synced = readSynced(user.id);
    const unsynced = editedBeforeReady || (synced > 0 && localModified > synced);
    const cloudMoved = !!remote && remote.updatedAt > synced && (synced > 0 || editedBeforeReady);

    if (remote && unsynced && cloudMoved) {
      // Both sides changed. The data this session started with is only a trustworthy starting point
      // when it held nothing unsynced of its own; otherwise keep everything from both sides.
      const knownBase = editedBeforeReady && base.updatedAt <= (synced || remote.updatedAt);
      apply(merge(knownBase ? base : EMPTY, collect(localModified), remote));
      writeModified(user.id, Math.max(Date.now(), remote.updatedAt + 1));
      ready = true; // edits made while uploading must schedule their own push
      await push();
    } else if (remote && remote.updatedAt >= localModified) {
      apply(remote);
      writeModified(user.id, remote.updatedAt);
      writeSynced(user.id, remote.updatedAt);
      ready = true;
      setState("synced");
    } else {
      if (!localModified) writeModified(user.id, Date.now());
      ready = true;
      await push();
    }
  };

  const load = async () => {
    if (loading || ready || stopped) return;
    loading = true;
    clearTimeout(retry);
    setState("syncing");
    try {
      const res = await api<{ data?: UserData | null }>("/api/data");
      // A 200 without a `data` key (proxy/CDN page, truncated body) must not read as "no cloud data":
      // that would make us push local state over the user's cloud copy.
      if (!res || !("data" in res)) throw new Error("Unexpected response from /api/data");
      if (stopped) return;
      retryMs = RETRY_MIN_MS;
      await reconcile(res.data ?? null);
    } catch (err) {
      console.warn("[equidy] cloud sync: initial fetch failed:", err);
      if (stopped) return;
      fail(err);
      scheduleRetry(load);
    } finally {
      loading = false;
    }
  };

  // The version this device last had before any edits in this session.
  base.updatedAt = readModified(user.id);

  const onChange = () => {
    if (applying || foreignData()) return;
    const now = Date.now();
    writeModified(user.id, now);
    if (!ready) {
      editedBeforeReady = true;
      return;
    }
    firstPending ||= now;
    if (timer) clearTimeout(timer);
    const wait = Math.max(0, Math.min(PUSH_DEBOUNCE_MS, firstPending + PUSH_MAX_WAIT_MS - now));
    timer = setTimeout(() => void push(), wait);
  };
  const unsubs = [
    usePortfolio.subscribe((s, prev) => (s.holdings !== prev.holdings || s.watchlist !== prev.watchlist) && onChange()),
    useChats.subscribe((s, prev) => s.conversations !== prev.conversations && onChange()),
    // Re-saving identical settings (as sign-in does) is not an edit.
    useSettings.subscribe(() => {
      const next = settingsKey();
      if (next === lastSettings) return;
      lastSettings = next;
      onChange();
    }),
  ];
  const flush = () => {
    if (ready && timer) void push();
  };
  const reconnect = () => {
    if (!ready) void load();
    else if (retry) void push();
  };
  window.addEventListener("pagehide", flush);
  window.addEventListener("online", reconnect);
  void load();

  return () => {
    flush();
    stopped = true;
    clearTimeout(retry);
    unsubs.forEach((u) => u());
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("online", reconnect);
    setState("off");
  };
}

/** Syncs the signed-in user's data with the server for as long as the component is mounted. */
export function useCloudSync(user: AuthUser | null) {
  const uid = user && !user.demo ? user.id : null;
  useEffect(() => {
    if (!uid || !user) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    void services().then((svc) => {
      if (!cancelled && svc?.sync) stop = startSync(user);
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [uid]); // eslint-disable-line react-hooks/exhaustive-deps
}
