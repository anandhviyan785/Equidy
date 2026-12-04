import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { apiMock, effects } = vi.hoisted(() => ({ apiMock: vi.fn(), effects: [] as (() => void)[] }));
vi.mock("../src/lib/api", () => ({ api: apiMock }));
vi.mock("../src/lib/ai", () => ({ aiStatus: async () => ({ online, ai: true, services: online ? { sync: true } : undefined }) }));
vi.mock("react", async (load) => ({ ...(await load<object>()), useEffect: (fn: () => () => void) => void effects.push(fn()) }));

import { assertSameOwner } from "../server/userdata";
import { signInWithClerk, signInWithEmail } from "../src/lib/auth";
import { syncError, syncState, useCloudSync } from "../src/lib/sync";
import { useChats, usePortfolio, useSettings, type AuthUser } from "../src/store";

const account = (n: number): AuthUser => ({ id: `email:${n}`, provider: "email", name: `User ${n}`, email: `u${n}@example.com`, avatar: null });
const holding = { id: "h1", symbol: "AAPL", shares: 1, costBasis: 100, addedAt: 1 };
const cloud = (updatedAt: number) => ({ data: { portfolio: { holdings: [holding], watchlist: [] }, chats: [], settings: {}, updatedAt } });
const puts = () => apiMock.mock.calls.filter(([, init]) => init?.method === "PUT");

let stored: Map<string, string>;
let online = true;
beforeEach(() => {
  stored = new Map();
  online = true;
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

describe("moving to a new sign-in", () => {
  const clerk = (email: string): AuthUser => ({ id: "clerk:9", provider: "clerk", name: "New", email, avatar: null });

  it("matches the sign-in email, not an edited profile email", async () => {
    await signIn(account(1));
    usePortfolio.setState({ holdings: [holding] });
    useSettings.getState().set({ profile: { name: "User 1", email: "partner@example.com" } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ user: clerk("partner@example.com") }), { status: 200 })));
    await signInWithClerk("token");
    expect(usePortfolio.getState().holdings).toEqual([]);

    await signIn(account(1));
    usePortfolio.setState({ holdings: [holding] });
    useSettings.getState().set({ profile: { name: "User 1", email: "work@example.com" } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ user: clerk("u1@example.com") }), { status: 200 })));
    await signInWithClerk("token");
    expect(usePortfolio.getState().holdings).toEqual([holding]);
  });
});

describe("cloud sync", () => {
  it("names the account it is saving, so the server can reject a stale tab", async () => {
    apiMock.mockResolvedValue({ data: null });

    useCloudSync(account(1));

    await vi.waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0][1].body.owner).toBe("email:1");
  });

  it("sends one save at a time and ignores results once stopped", async () => {
    let fail: (e: Error) => void = () => {};
    apiMock.mockImplementation(async (_path, init) => (init ? new Promise((_ok, no) => (fail = no)) : cloud(5000)));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    usePortfolio.setState({ watchlist: ["A"] });
    await vi.advanceTimersByTimeAsync(2500);
    usePortfolio.setState({ watchlist: ["B"] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts()).toHaveLength(1);

    effects.splice(0).forEach((stop) => stop?.());
    fail(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(puts()).toHaveLength(2);
    expect(puts()[1][1].body.portfolio.watchlist).toEqual(["B"]);
    fail(new Error("late again"));
    await vi.advanceTimersByTimeAsync(0);
    expect(syncError()).toBe("");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries a save that failed for lack of a connection, but not a rejected one", async () => {
    let status = 0;
    apiMock.mockImplementation(async (_path, init) => {
      if (!init) return cloud(5000);
      throw Object.assign(new Error("nope"), { status });
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    usePortfolio.setState({ watchlist: ["A"] });
    await vi.advanceTimersByTimeAsync(2500 + 5000);
    expect(puts()).toHaveLength(2);

    status = 409;
    usePortfolio.setState({ watchlist: ["B"] });
    await vi.advanceTimersByTimeAsync(2500 + 200_000);
    expect(puts()).toHaveLength(3);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("saves edits made while the first upload is still in flight", async () => {
    let finish: () => void = () => {};
    apiMock.mockImplementation(async (_path, init) => (init ? new Promise<void>((ok) => (finish = ok)) : { data: null }));
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    usePortfolio.setState({ watchlist: ["A"] });
    await vi.advanceTimersByTimeAsync(2500);
    finish();
    await vi.advanceTimersByTimeAsync(0);

    expect(puts()).toHaveLength(2);
    expect(puts()[1][1].body.portfolio.watchlist).toEqual(["A"]);
    vi.useRealTimers();
  });

  it("warns while the cloud copy is slow to arrive, then clears the warning", async () => {
    let arrive: (v: unknown) => void = () => {};
    apiMock.mockImplementation(() => new Promise((ok) => (arrive = ok)));
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(1500);
    expect(syncError()).toContain("Still loading");

    arrive(cloud(5000));
    await vi.advanceTimersByTimeAsync(0);
    expect(syncError()).toBe("");
    vi.useRealTimers();
  });

  it("warns instead of staying silent when the server can't be checked", async () => {
    online = false;

    useCloudSync(account(1));

    await vi.waitFor(() => expect(syncError()).toContain("won't reach your account"));
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("refuses a save meant for another account", () => {
    expect(() => assertSameOwner({ owner: "email:1" }, "email:2")).toThrow(/different account/);
    expect(() => assertSameOwner({ owner: "email:2" }, "email:2")).not.toThrow();
    expect(() => assertSameOwner({}, "email:2")).not.toThrow();
  });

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
