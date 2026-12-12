import { create } from "zustand";
import { persist, createJSONStorage, type StateStorage } from "zustand/middleware";
import { INDICES, SECURITIES } from "@/data/securities";
import { history } from "@/lib/market";
import type { Holding, PriceMap } from "@/lib/finance";
import { uid } from "@/lib/format";

// localStorage can be unavailable (private mode, sandboxed previews) — degrade to memory.
// A full store is different: the user expects these changes to survive a reload, so say when they won't.
export const useStorageHealth = create<{ full: boolean }>(() => ({ full: false }));
const unsaved = new Set<string>();
const noteWrite = (key: string, ok: boolean) => {
  if (ok) unsaved.delete(key);
  else unsaved.add(key);
  if (useStorageHealth.getState().full !== unsaved.size > 0) useStorageHealth.setState({ full: unsaved.size > 0 });
};

const memory = new Map<string, string>();
const safeStorage: StateStorage = {
  getItem: (k) => { try { return localStorage.getItem(k); } catch { return memory.get(k) ?? null; } },
  setItem: (k, v) => {
    try {
      localStorage.setItem(k, v);
      noteWrite(k, true);
    } catch (err) {
      memory.set(k, v);
      if (!(err instanceof DOMException && /quota/i.test(err.name))) return;
      console.warn("[equidy] browser storage is full:", err);
      noteWrite(k, false);
    }
  },
  removeItem: (k) => { try { localStorage.removeItem(k); noteWrite(k, true); } catch { memory.delete(k); } },
};
const storage = createJSONStorage(() => safeStorage);

// ---------------- Settings ----------------

export type Theme = "dark" | "light" | "system";

interface SettingsState {
  theme: Theme;
  currency: string;
  riskFree: number;
  liveTicks: boolean;
  responseStyle: "concise" | "balanced" | "detailed";
  riskProfile: "conservative" | "moderate" | "aggressive";
  profile: { name: string; email: string };
  set: (p: Partial<Omit<SettingsState, "set">>) => void;
}

export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      theme: "system", // new users follow their device's light/dark setting
      currency: "USD",
      riskFree: 0.04,
      liveTicks: true,
      responseStyle: "balanced",
      riskProfile: "moderate",
      profile: { name: "", email: "" },
      set: (p) => set(p),
    }),
    { name: "equidy.settings", storage },
  ),
);

// ---------------- Portfolio & watchlist ----------------

interface PortfolioState {
  owner: string | null; // account the saved data belongs to
  ownerEmail: string | null; // that account's sign-in email (the profile's email can be edited)
  holdings: Holding[];
  watchlist: string[];
  addHolding: (h: Omit<Holding, "id" | "addedAt">) => void;
  updateHolding: (id: string, p: Partial<Holding>) => void;
  removeHolding: (id: string) => void;
  toggleWatch: (symbol: string) => void;
  reset: () => void;
  claim: (owner: string) => void;
}

const DEFAULT_HOLDINGS: Holding[] = [];

const DEFAULT_WATCH = ["TSLA", "AMZN", "META", "V", "XOM", "BTC"];

export const usePortfolio = create<PortfolioState>()(
  persist(
    (set) => ({
      owner: null,
      ownerEmail: null,
      holdings: DEFAULT_HOLDINGS,
      watchlist: DEFAULT_WATCH,
      addHolding: (h) =>
        set((s) => {
          const existing = s.holdings.find((x) => x.symbol === h.symbol);
          if (existing) {
            const shares = existing.shares + h.shares;
            const costBasis = (existing.shares * existing.costBasis + h.shares * h.costBasis) / shares;
            return { holdings: s.holdings.map((x) => (x.id === existing.id ? { ...x, shares, costBasis } : x)) };
          }
          return { holdings: [...s.holdings, { ...h, id: uid(), addedAt: Date.now() }] };
        }),
      updateHolding: (id, p) => set((s) => ({ holdings: s.holdings.map((h) => (h.id === id ? { ...h, ...p } : h)) })),
      removeHolding: (id) => set((s) => ({ holdings: s.holdings.filter((h) => h.id !== id) })),
      toggleWatch: (symbol) =>
        set((s) => ({ watchlist: s.watchlist.includes(symbol) ? s.watchlist.filter((x) => x !== symbol) : [...s.watchlist, symbol] })),
      reset: () => set({ holdings: DEFAULT_HOLDINGS, watchlist: DEFAULT_WATCH }),
      // A different account signing in on this browser starts with its own empty portfolio.
      claim: (owner) => set((s) => (s.owner === owner ? s : { owner, holdings: DEFAULT_HOLDINGS, watchlist: DEFAULT_WATCH })),
    }),
    {
      name: "equidy.portfolio",
      storage,
      // v2: all portfolios reset to empty (previous versions seeded sample holdings).
      version: 2,
      migrate: (old) => ({ ...(old as PortfolioState), holdings: [], owner: null }),
    },
  ),
);

// ---------------- Conversations ----------------

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  error?: boolean;
  source?: "ai" | "offline";
}

export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
  titleLocked?: boolean; // renamed by the user, so automatic titles leave it alone
}

interface ChatState {
  conversations: Conversation[];
  create: (title?: string) => string;
  rename: (id: string, title: string) => void;
  setAutoTitle: (id: string, title: string) => void;
  remove: (id: string) => void;
  togglePin: (id: string) => void;
  append: (id: string, m: ChatMessage) => void;
  patchMessage: (id: string, mid: string, p: Partial<ChatMessage>) => void;
  truncateAfter: (id: string, mid: string) => void;
  clearAll: () => void;
}

export const useChats = create<ChatState>()(
  persist(
    (set) => ({
      conversations: [],
      create: (title = "New conversation") => {
        const id = uid();
        const now = Date.now();
        set((s) => ({ conversations: [{ id, title, messages: [], createdAt: now, updatedAt: now }, ...s.conversations] }));
        return id;
      },
      rename: (id, title) => set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? { ...c, title, titleLocked: true } : c)) })),
      setAutoTitle: (id, title) =>
        set((s) => ({ conversations: s.conversations.map((c) => (c.id === id && !c.titleLocked && c.title !== title ? { ...c, title } : c)) })),
      remove: (id) => set((s) => ({ conversations: s.conversations.filter((c) => c.id !== id) })),
      togglePin: (id) => set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? { ...c, pinned: !c.pinned } : c)) })),
      append: (id, m) =>
        set((s) => ({
          conversations: s.conversations.map((c) => (c.id === id ? { ...c, messages: [...c.messages, m], updatedAt: Date.now() } : c)),
        })),
      patchMessage: (id, mid, p) =>
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === id ? { ...c, messages: c.messages.map((m) => (m.id === mid ? { ...m, ...p } : m)) } : c,
          ),
        })),
      truncateAfter: (id, mid) =>
        set((s) => ({
          conversations: s.conversations.map((c) => {
            if (c.id !== id) return c;
            const i = c.messages.findIndex((m) => m.id === mid);
            return i < 0 ? c : { ...c, messages: c.messages.slice(0, i) };
          }),
        })),
      clearAll: () => set({ conversations: [] }),
    }),
    { name: "equidy.chats", storage },
  ),
);

// ---------------- Live market (not persisted) ----------------

export type PriceSource = "alphavantage" | "finnhub" | "simulated";

interface MarketState {
  prices: PriceMap;
  updatedAt: number;
  /** Where each symbol's current price came from (absent = simulated). */
  sources: Record<string, Exclude<PriceSource, "simulated">>;
  /** When each real price was quoted (epoch ms). */
  asOf: Record<string, number>;
  /** Bumped whenever real history arrives, so memoised charts and statistics recompute. */
  historyVersion: number;
  tick: () => void;
  applyQuotes: (q: Record<string, { price: number; prevClose: number; asOf?: number; source: "alphavantage" | "finnhub" }>) => void;
  applyHistory: (symbol: string, last: { price: number; prevClose: number; asOf?: number }) => void;
}

function initialPrices(): PriceMap {
  const out: PriceMap = {};
  for (const s of SECURITIES) {
    const h = history(s.symbol, s.price, s.vol, s.drift, s.beta);
    out[s.symbol] = { price: h[h.length - 1].close, prevClose: h[h.length - 2].close };
  }
  for (const i of INDICES) {
    const h = history(i.symbol, i.price, i.vol, i.drift, 1);
    out[i.symbol] = { price: h[h.length - 1].close, prevClose: h[h.length - 2].close };
  }
  return out;
}

const VOL: Record<string, number> = Object.fromEntries([...SECURITIES, ...INDICES].map((s) => [s.symbol, s.vol]));

export const useMarket = create<MarketState>()((set) => ({
  prices: initialPrices(),
  updatedAt: Date.now(),
  sources: {},
  asOf: {},
  historyVersion: 0,
  applyQuotes: (q) =>
    set((s) => {
      if (!Object.keys(q).length) return s;
      const prices = { ...s.prices };
      const sources = { ...s.sources };
      const asOf = { ...s.asOf };
      for (const [sym, v] of Object.entries(q)) {
        prices[sym] = { price: v.price, prevClose: v.prevClose };
        sources[sym] = v.source;
        if (v.asOf) asOf[sym] = v.asOf;
      }
      return { prices, sources, asOf, updatedAt: Date.now() };
    }),
  // Real history without a live quote: use its last two closes so price and chart agree.
  applyHistory: (symbol, { asOf, ...last }) =>
    set((s) => ({
      historyVersion: s.historyVersion + 1,
      ...(s.sources[symbol]
        ? {}
        : { prices: { ...s.prices, [symbol]: last }, sources: { ...s.sources, [symbol]: "alphavantage" as const }, ...(asOf ? { asOf: { ...s.asOf, [symbol]: asOf } } : {}) }),
    })),
  // Simulated movement only for symbols without real data.
  tick: () =>
    set((s) => {
      const common = (Math.random() - 0.5) * 0.0006;
      const prices: PriceMap = {};
      for (const [sym, p] of Object.entries(s.prices)) {
        if (s.sources[sym]) {
          prices[sym] = p;
          continue;
        }
        const sigma = (VOL[sym] ?? 0.2) / Math.sqrt(252 * 390);
        const move = common + sigma * (Math.random() - 0.5) * 3.4;
        prices[sym] = { ...p, price: p.price * (1 + move) };
      }
      return { prices, updatedAt: Date.now() };
    }),
}));

// ---------------- Auth ----------------

export type ProviderId = "google" | "microsoft" | "apple";

export interface AuthUser {
  id: string;
  provider: ProviderId | "email" | "clerk";
  name: string;
  email: string | null;
  avatar: string | null;
  demo?: boolean; // local-only account used when the server has no sign-in providers configured
}

interface AuthState {
  user: AuthUser | null;
  checked: boolean; // server session has been checked this page load
  setUser: (u: AuthUser | null) => void;
  setChecked: (v: boolean) => void;
}

export const useAuth = create<AuthState>()(
  persist(
    (set) => ({
      user: null,
      checked: false,
      setUser: (user) => set({ user }),
      setChecked: (checked) => set({ checked }),
    }),
    { name: "equidy.auth", storage, partialize: (s) => ({ user: s.user }) },
  ),
);
