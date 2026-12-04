import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { apiMock, effects } = vi.hoisted(() => ({ apiMock: vi.fn(), effects: [] as (() => void)[] }));
vi.mock("../src/lib/api", () => ({ api: apiMock }));
vi.mock("../src/lib/live", () => ({ services: async () => ({ sync: true }) }));
vi.mock("react", async (load) => ({ ...(await load<object>()), useEffect: (fn: () => () => void) => void effects.push(fn()) }));

import { signInWithEmail } from "../src/lib/auth";
import { syncState, useCloudSync } from "../src/lib/sync";
import { useChats, usePortfolio, type AuthUser } from "../src/store";

const account = (n: number): AuthUser => ({ id: `email:${n}`, provider: "email", name: `User ${n}`, email: `u${n}@example.com`, avatar: null });
const holding = { id: "h1", symbol: "AAPL", shares: 1, costBasis: 100, addedAt: 1 };
const cloud = (updatedAt: number) => ({ data: { portfolio: { holdings: [holding], watchlist: [] }, chats: [], settings: {}, updatedAt } });
const puts = () => apiMock.mock.calls.filter(([, init]) => init?.method === "PUT");

let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
  });
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, location: { assign: () => {} } });
  usePortfolio.setState({ owner: null, holdings: [], watchlist: [] });
  useChats.setState({ conversations: [] });
});
afterEach(() => {
  effects.splice(0).forEach((stop) => stop?.());
  apiMock.mockReset();
  vi.unstubAllGlobals();
});

const signIn = async (user: AuthUser) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ user }), { status: 200 })));
  await signInWithEmail(user.email ?? "", "password");
};

describe("cloud sync", () => {
  it("loads the cloud copy, not an emptied one, when someone returns to a shared browser", async () => {
    await signIn(account(1));
    stored.set("equidy.sync.modified.email:1", "9000"); // an edit that never reached the cloud
    await signIn(account(2));
    await signIn(account(1));
    apiMock.mockResolvedValue(cloud(5000));

    useCloudSync(account(1));

    await vi.waitFor(() => expect(syncState()).toBe("synced"));
    expect(puts()).toEqual([]);
    expect(usePortfolio.getState().holdings).toEqual([holding]);
  });
});
