import { useEffect } from "react";
import { useChats, usePortfolio, useSettings, type AuthUser, type Conversation } from "@/store";
import type { Holding } from "@/lib/finance";
import { aiStatus } from "./ai";
import { api } from "./api";

// Cloud sync through the Equidy server (Postgres): the signed-in user's portfolio, watchlist, conversations and settings
// are saved on the server and restored on any device. Last writer wins, compared by modification time.

const PUSH_DEBOUNCE_MS = 2500;
const PUSH_MAX_WAIT_MS = 15_000;
const SLOW_LOAD_MS = 1_500;
const LOAD_RETRY_MS = [3_000, 10_000, 30_000];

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
  revision?: number;
  writer?: string | null;
}

const modifiedKey = (uid: string) => `equidy.sync.modified.${uid}`;
const readModified = (uid: string) => {
  try { return Number(localStorage.getItem(modifiedKey(uid))) || 0; } catch { return 0; }
};
const writeModified = (uid: string, t: number) => {
  try { localStorage.setItem(modifiedKey(uid), String(t)); } catch { /* storage unavailable */ }
};

// The cloud revision this browser's copy was last in step with.
const revisionKey = (uid: string) => `equidy.sync.revision.${uid}`;
const readRevision = (uid: string): number | null => {
  try {
    const v = localStorage.getItem(revisionKey(uid));
    return v === null ? null : Number(v);
  } catch { return null; }
};
const writeRevision = (uid: string, r: number) => {
  try { localStorage.setItem(revisionKey(uid), String(r)); } catch { /* storage unavailable */ }
};

// Set from an edit until the server confirms it, so a later load can say when that edit gets replaced.
const pendingKey = (uid: string) => `equidy.sync.pending.${uid}`;
const readPending = (uid: string) => {
  try { return localStorage.getItem(pendingKey(uid)) === "1"; } catch { return false; }
};
const writePending = (uid: string, pending: boolean) => {
  try {
    if (pending) localStorage.setItem(pendingKey(uid), "1");
    else localStorage.removeItem(pendingKey(uid));
  } catch { /* storage unavailable */ }
};

// The id of the tab in this browser that last tried to save.
const writerKey = (uid: string) => `equidy.sync.writer.${uid}`;
const readWriter = (uid: string) => {
  try { return localStorage.getItem(writerKey(uid)); } catch { return null; }
};
const writeWriter = (uid: string, w: string) => {
  try { localStorage.setItem(writerKey(uid), w); } catch { /* storage unavailable */ }
};

/** Drops this browser's last-edit time for an account whose local copy is being cleared, so the cloud copy wins. */
export const forgetLocalEdits = (uid: string) => {
  try {
    localStorage.removeItem(modifiedKey(uid));
    localStorage.removeItem(revisionKey(uid));
    localStorage.removeItem(writerKey(uid));
    localStorage.removeItem(pendingKey(uid));
  } catch { /* storage unavailable */ }
};

const syncedSettings = (s: ReturnType<typeof useSettings.getState>): SyncedSettings => ({
  theme: s.theme, currency: s.currency, riskFree: s.riskFree, liveTicks: s.liveTicks, responseStyle: s.responseStyle, riskProfile: s.riskProfile,
  profile: { name: s.profile.name, email: s.profile.email },
});

/** What the user can change about the chats. Automatic titles are left out: they are rewritten on every page load. */
const chatsEdited = (next: Conversation[], prev: Conversation[]) =>
  next.length !== prev.length ||
  next.some((c, i) => {
    const p = prev[i];
    return c.id !== p.id || c.messages !== p.messages || c.pinned !== p.pinned || c.titleLocked !== p.titleLocked || (!!c.titleLocked && c.title !== p.title);
  });

/** Calls `fn` when a synced setting changes value: signing in rewrites the same profile on every page load. */
const onSettingsChange = (fn: () => void) =>
  useSettings.subscribe((s, prev) => JSON.stringify(syncedSettings(s)) !== JSON.stringify(syncedSettings(prev)) && fn());

function collect(updatedAt: number): UserData {
  const { holdings, watchlist } = usePortfolio.getState();
  return {
    portfolio: { holdings, watchlist },
    chats: useChats.getState().conversations,
    settings: syncedSettings(useSettings.getState()),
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

let flushActive: (() => Promise<boolean>) | null = null;
/** Sends any unsaved edits now; false when they couldn't be saved. True when nothing is syncing. */
export const flushSync = (timeoutMs = 8_000): Promise<boolean> => {
  if (!flushActive) return Promise.resolve(true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
  return Promise.race([flushActive(), timedOut]).finally(() => clearTimeout(timer));
};

export type SyncState = "off" | "syncing" | "synced" | "error";
let state: SyncState = "off";
const listeners = new Set<(s: SyncState) => void>();
let errorMessage = "";
const setState = (s: SyncState, message = "") => {
  state = s;
  errorMessage = message;
  listeners.forEach((l) => l(s));
};
export const syncState = () => state;
/** What to tell the user while sync is failing, otherwise "". */
export const syncError = () => errorMessage;

const LOAD_FAILED = "Couldn't load your saved data. Changes made now won't reach your account and will be replaced when it next loads. Reload before making changes.";
const LOADING = "Still loading your saved data. Changes made before it arrives may be replaced.";
const SAVE_FAILED = "Your latest changes aren't saved to your account.";
const RECONNECTED = "Your saved data can be reached again. Reload the page to sync; changes made while it couldn't load may be replaced.";
const REPLACED = "Your account was changed on another device, so changes made here that hadn't been saved were replaced.";
// The server explains actionable cases (too much data, signed out), so pass those on.
const saveError = (err: unknown) => {
  const status = (err as { status?: number }).status ?? 0;
  return status >= 400 && status < 500 && err instanceof Error ? `${SAVE_FAILED} ${err.message}` : SAVE_FAILED;
};
export function onSyncState(fn: (s: SyncState) => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

type Loaded = { remote: UserData | null } | "off" | "failed";

/** One attempt at reading the cloud copy. "off" when this server has no sync. */
async function load(user: AuthUser, retrying: boolean, isCancelled: () => boolean, report: (s: SyncState, message?: string) => void): Promise<Loaded> {
  const status = await aiStatus(retrying);
  // A failed health check says nothing about whether sync is set up, so don't stay silent about it.
  if (!status.online) return "failed";
  if (!status.services?.sync || isCancelled()) return "off";
  // A retry keeps the failure warning up until it succeeds.
  if (!retrying) report("syncing");
  const slow = setTimeout(() => report("syncing", LOADING), SLOW_LOAD_MS);
  try {
    const res = await api<{ data?: UserData | null; owner?: string }>("/api/data");
    // A 200 without a `data` key (proxy/CDN page, truncated body) must not read as "no cloud data":
    // that would make us push local state over the user's cloud copy.
    if (!res || !("data" in res)) throw new Error("Unexpected response from /api/data");
    // Another tab may have switched accounts, and this one must not take on that account's data.
    if (res.owner && res.owner !== user.id) throw new Error("Signed in to a different account");
    return { remote: res.data ?? null };
  } catch (err) {
    console.warn("[equidy] cloud sync: initial fetch failed:", err);
    return "failed";
  } finally {
    clearTimeout(slow);
  }
}

/** Starts syncing for a signed-in user; returns a function that stops it. */
async function start(user: AuthUser, isCancelled: () => boolean): Promise<() => void> {
  const noop = () => {};
  let stopped = false;
  // A stopped or superseded sync must not overwrite the status of whatever replaced it.
  const report = (s: SyncState, message = "") => {
    if (!stopped && !isCancelled()) setState(s, message);
  };
  if (user.demo) return noop;
  // Retrying is safe for reads. Edits made while the load is failing are never uploaded, so after one,
  // applying the cloud copy would silently discard it: ask for a reload instead.
  let edited = false;
  const mark = () => { if (!applying) edited = true; };
  // Watched from the start: the first attempt can be slow to fail.
  const unwatch = [
    usePortfolio.subscribe((s, prev) => (s.holdings !== prev.holdings || s.watchlist !== prev.watchlist) && mark()),
    useChats.subscribe((s, prev) => chatsEdited(s.conversations, prev.conversations) && mark()),
    onSettingsChange(mark),
  ];
  let retried = false;
  let loaded: Loaded = "failed";
  try {
    for (let attempt = 0; ; attempt++) {
      retried = attempt > 0;
      loaded = await load(user, retried, isCancelled, report);
      if (loaded !== "failed" || attempt >= LOAD_RETRY_MS.length) break;
      report("error", LOAD_FAILED);
      await new Promise((r) => setTimeout(r, LOAD_RETRY_MS[attempt]));
      if (isCancelled()) return noop;
    }
  } finally {
    unwatch.forEach((u) => u());
  }
  if (loaded === "failed") {
    report("error", LOAD_FAILED);
    return noop;
  }
  if (loaded === "off") {
    report("off"); // clears the failure warning if an earlier attempt raised it
    return noop;
  }
  if (isCancelled()) return noop;
  if (retried && edited) {
    report("error", RECONNECTED);
    return noop;
  }
  const { remote } = loaded;
  report("syncing"); // clear the slow-load warning

  const localModified = readModified(user.id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstPending = 0;
  let base = remote?.revision ?? 0;
  const writer = Math.random().toString(36).slice(2);
  // Set once the server says this copy is out of date: nothing more is sent from it.
  let conflicted = false;
  // True while this tab holds edits the server hasn't confirmed.
  let dirty = false;

  // One save at a time, newest snapshot next, so an older document can never land after a newer one.
  let queued: (UserData & { owner: string }) | null = null;
  let sending: Promise<void> | null = null;
  const drain = async () => {
    while (queued) {
      const body = queued;
      queued = null;
      report("syncing", errorMessage); // keep any warning up until a save succeeds
      writeWriter(user.id, writer);
      try {
        const res = await api<{ revision?: number } | undefined>("/api/data", { method: "PUT", body: { ...body, baseRevision: base, writer } });
        // A proxy or CDN page can answer 200 without saving anything.
        if (typeof res?.revision !== "number") throw new Error("Unexpected response from /api/data");
        base = res.revision;
        writeRevision(user.id, base);
        if (!queued) {
          dirty = !!timer;
          writePending(user.id, dirty);
          report("synced");
        }
      } catch (err) {
        console.warn("[equidy] cloud sync: push failed:", err);
        if ((err as { status?: number }).status === 412) {
          conflicted = true;
          queued = null;
          if (timer) clearTimeout(timer);
          timer = undefined;
          forgetLocalEdits(user.id); // so that reloading takes the newer cloud copy
          report("error", (err as Error).message);
        } else {
          report("error", saveError(err));
        }
      }
    }
    sending = null;
  };
  const push = () => {
    timer = undefined;
    firstPending = 0;
    queued = { ...collect(readModified(user.id) || Date.now()), owner: user.id };
    sending ??= drain();
    return sending;
  };

  const storedRevision = readRevision(user.id);
  // Someone saved after the copy this browser was editing, so its unsent edits must not overwrite theirs.
  // A newer revision written by this browser is a save whose response never arrived, not someone else's.
  const ownSave = !!remote?.writer && remote.writer === readWriter(user.id);
  const cloudMovedOn = !ownSave && storedRevision !== null && (remote?.revision ?? 0) > storedRevision;
  const useRemote = !!remote && (cloudMovedOn || remote.updatedAt >= localModified);
  if (remote && useRemote) {
    const discarded = localModified > remote.updatedAt || (readPending(user.id) && localModified !== remote.updatedAt);
    apply(remote);
    writePending(user.id, false);
    writeModified(user.id, remote.updatedAt);
    report(discarded ? "error" : "synced", discarded ? REPLACED : "");
  } else if (!localModified) {
    writeModified(user.id, Date.now());
  }
  writeRevision(user.id, base);

  const onChange = () => {
    if (applying || conflicted) return;
    const now = Date.now();
    dirty = true;
    writeModified(user.id, now);
    writePending(user.id, true);
    firstPending ||= now;
    if (timer) clearTimeout(timer);
    const wait = Math.max(0, Math.min(PUSH_DEBOUNCE_MS, firstPending + PUSH_MAX_WAIT_MS - now));
    timer = setTimeout(() => void push(), wait);
  };
  const unsubs = [
    usePortfolio.subscribe((s, prev) => (s.holdings !== prev.holdings || s.watchlist !== prev.watchlist) && onChange()),
    useChats.subscribe((s, prev) => s.conversations !== prev.conversations && onChange()),
    onSettingsChange(onChange),
  ];
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      void push();
    }
  };
  window.addEventListener("pagehide", flush);
  const flushAll = async () => {
    if (conflicted) return false;
    if (dirty) {
      if (timer) clearTimeout(timer);
      await push();
    }
    return !dirty;
  };
  flushActive = flushAll;
  // Not awaited, and only after subscribing, so edits made during this first upload are saved too.
  if (!useRemote) {
    dirty = true;
    writePending(user.id, true);
    void push();
  }
  return () => {
    stopped = true;
    if (flushActive === flushAll) flushActive = null;
    unsubs.forEach((u) => u());
    window.removeEventListener("pagehide", flush);
    flush();
  };
}

/** Syncs the signed-in user's data with the server for as long as the component is mounted. */
export function useCloudSync(user: AuthUser | null) {
  const uid = user && !user.demo ? user.id : null;
  useEffect(() => {
    if (!uid || !user) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    void start(user, () => cancelled).then((s) => {
      if (cancelled) s();
      else stop = s;
    });
    return () => {
      cancelled = true;
      stop?.();
      setState("off");
    };
  }, [uid]); // eslint-disable-line react-hooks/exhaustive-deps
}
