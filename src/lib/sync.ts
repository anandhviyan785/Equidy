import { useEffect } from "react";
import { useChats, usePortfolio, useSettings, type AuthUser, type Conversation } from "@/store";
import type { Holding } from "@/lib/finance";
import { api } from "./api";
import { services } from "./live";

// Cloud sync through the Equidy server (Postgres): the signed-in user's portfolio, watchlist, conversations and settings
// are saved on the server and restored on any device. Last writer wins, compared by modification time.

const PUSH_DEBOUNCE_MS = 2500;
const PUSH_MAX_WAIT_MS = 15_000;
// Kept short: saves are last-writer-wins, so retrying much later could replace a newer save from another device.
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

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

/** Drops this browser's last-edit time for an account whose local copy is being cleared, so the cloud copy wins. */
export const forgetLocalEdits = (uid: string) => {
  try { localStorage.removeItem(modifiedKey(uid)); } catch { /* storage unavailable */ }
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

const LOAD_FAILED = "Couldn't load your saved data. Changes made now won't reach your account and may be lost. Reload to try again.";
const SAVE_FAILED = "Your latest changes aren't saved to your account.";
/** Worth sending again: no connection, rate limited or a server fault. */
const isTransient = (err: unknown) => {
  const status = (err as { status?: number }).status ?? 0;
  return status === 0 || status === 429 || status >= 500;
};
// The server explains actionable cases (too much data, signed out), so pass those on.
const saveError = (err: unknown) => {
  const status = (err as { status?: number }).status ?? 0;
  return status >= 400 && status < 500 && err instanceof Error ? `${SAVE_FAILED} ${err.message}` : SAVE_FAILED;
};
export function onSyncState(fn: (s: SyncState) => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Starts syncing for a signed-in user; returns a function that stops it. */
async function start(user: AuthUser, isCancelled: () => boolean): Promise<() => void> {
  const noop = () => {};
  let stopped = false;
  // A stopped or superseded sync must not overwrite the status of whatever replaced it.
  const report = (s: SyncState, message = "") => {
    if (!stopped && !isCancelled()) setState(s, message);
  };
  const svc = await services();
  if (!svc?.sync || user.demo || isCancelled()) return noop;
  setState("syncing");

  let remote: UserData | null = null;
  try {
    const res = await api<{ data?: UserData | null; owner?: string }>("/api/data");
    // A 200 without a `data` key (proxy/CDN page, truncated body) must not read as "no cloud data":
    // that would make us push local state over the user's cloud copy.
    if (!res || !("data" in res)) throw new Error("Unexpected response from /api/data");
    // Another tab may have switched accounts, and this one must not take on that account's data.
    if (res.owner && res.owner !== user.id) throw new Error("Signed in to a different account");
    remote = res.data ?? null;
  } catch (err) {
    console.warn("[equidy] cloud sync: initial fetch failed:", err);
    report("error", LOAD_FAILED);
    return noop;
  }
  if (isCancelled()) return noop;

  const localModified = readModified(user.id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstPending = 0;

  // One save at a time, newest snapshot next, so an older document can never land after a newer one.
  let queued: (UserData & { owner: string }) | null = null;
  let sending: Promise<void> | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const drain = async () => {
    while (queued) {
      const body = queued;
      queued = null;
      report("syncing", errorMessage); // keep any warning up until a save succeeds
      try {
        await api("/api/data", { method: "PUT", body });
        attempts = 0;
        if (!queued) report("synced");
      } catch (err) {
        console.warn("[equidy] cloud sync: push failed:", err);
        report("error", saveError(err));
        if (!queued && !stopped && isTransient(err) && attempts < RETRY_DELAYS_MS.length) {
          retry = setTimeout(() => void push(), RETRY_DELAYS_MS[attempts++]);
        }
      }
    }
    sending = null;
  };
  const push = () => {
    clearTimeout(retry);
    retry = undefined;
    timer = undefined;
    firstPending = 0;
    queued = { ...collect(readModified(user.id) || Date.now()), owner: user.id };
    sending ??= drain();
    return sending;
  };

  if (remote && remote.updatedAt >= localModified) {
    apply(remote);
    writeModified(user.id, remote.updatedAt);
    setState("synced");
  } else {
    if (!localModified) writeModified(user.id, Date.now());
    await push();
  }

  const onChange = () => {
    if (applying) return;
    const now = Date.now();
    writeModified(user.id, now);
    firstPending ||= now;
    if (timer) clearTimeout(timer);
    clearTimeout(retry); // the debounced save below replaces a pending retry
    retry = undefined;
    attempts = 0;
    const wait = Math.max(0, Math.min(PUSH_DEBOUNCE_MS, firstPending + PUSH_MAX_WAIT_MS - now));
    timer = setTimeout(() => void push(), wait);
  };
  const unsubs = [
    usePortfolio.subscribe((s, prev) => (s.holdings !== prev.holdings || s.watchlist !== prev.watchlist) && onChange()),
    useChats.subscribe((s, prev) => s.conversations !== prev.conversations && onChange()),
    useSettings.subscribe(onChange),
  ];
  const flush = () => {
    if (timer || retry) {
      clearTimeout(timer);
      void push();
    }
  };
  window.addEventListener("pagehide", flush);
  return () => {
    stopped = true;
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
