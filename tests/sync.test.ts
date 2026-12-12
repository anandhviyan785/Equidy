import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { apiMock, effects } = vi.hoisted(() => ({ apiMock: vi.fn(), effects: [] as (() => void)[] }));
vi.mock("../src/lib/api", () => ({ api: apiMock }));
vi.mock("../src/lib/ai", () => ({ aiStatus: async () => ({ online, ai: true, services: online ? { sync: true } : undefined }) }));
vi.mock("react", async (load) => ({ ...(await load<object>()), useEffect: (fn: () => () => void) => void effects.push(fn()) }));

import { assertCompleteDocument, assertSameOwner, parseSaveBase } from "../server/userdata";
import { signInWithClerk, signInWithEmail, signOut } from "../src/lib/auth";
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

describe("saving over newer data", () => {
  const revisioned = (updatedAt: number, revision: number) => ({ data: { ...cloud(updatedAt).data, revision } });

  it("sends the revision it loaded, then the one each save returns", async () => {
    let revision = 7;
    apiMock.mockImplementation(async (_path, init) => (init ? { ok: true, revision: ++revision } : revisioned(5000, 7)));
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    usePortfolio.setState({ watchlist: ["A"] });
    await vi.advanceTimersByTimeAsync(2500);
    usePortfolio.setState({ watchlist: ["B"] });
    await vi.advanceTimersByTimeAsync(2500);

    expect(puts().map((p) => p[1].body.baseRevision)).toEqual([7, 8]);
    vi.useRealTimers();
  });

  it("stops saving and warns when another device saved first", async () => {
    const refused = Object.assign(new Error("Your data was changed on another device or tab."), { status: 412 });
    apiMock.mockImplementation(async (_path, init) => {
      if (init) throw refused;
      return revisioned(5000, 7);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    usePortfolio.setState({ watchlist: ["A"] });
    await vi.advanceTimersByTimeAsync(2500);
    usePortfolio.setState({ watchlist: ["B"] });
    await vi.advanceTimersByTimeAsync(20_000);

    expect(puts()).toHaveLength(1);
    expect(syncError()).toContain("another device");
    expect(stored.has("equidy.sync.modified.email:1")).toBe(false);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("takes the cloud copy on load when it moved past the one this browser was editing", async () => {
    stored.set("equidy.sync.modified.email:1", "9000");
    stored.set("equidy.sync.revision.email:1", "3");
    apiMock.mockResolvedValue(revisioned(5000, 4));

    useCloudSync(account(1));

    await vi.waitFor(() => expect(syncError()).toContain("were replaced"));
    expect(usePortfolio.getState().holdings).toEqual([holding]);
    expect(puts()).toEqual([]);
  });

  it("accepts a revision and writer only when well formed", () => {
    expect(parseSaveBase({ baseRevision: 2, writer: "abc" })).toEqual({ revision: 2, writer: "abc" });
    expect(parseSaveBase({})).toBeNull();
    expect(parseSaveBase({ baseRevision: -1 })).toBeNull();
    expect(parseSaveBase({ baseRevision: "2" })).toBeNull();
  });
});

describe("signing out", () => {
  const start = async () => {
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);
    usePortfolio.setState({ watchlist: ["A"] }); // still inside the save delay
  };
  const stubLogout = () => {
    const logout = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", logout);
    return logout;
  };

  it("saves a pending edit before ending the session", async () => {
    apiMock.mockImplementation(async (_path, init) => (init ? { ok: true, revision: 1 } : cloud(5000)));
    await start();
    const logout = stubLogout();

    expect(await signOut()).toBe(true);

    expect(puts()).toHaveLength(1);
    expect(apiMock.mock.invocationCallOrder.at(-1)).toBeLessThan(logout.mock.invocationCallOrder[0]);
    vi.useRealTimers();
  });

  it("asks before signing out when the edit can't be saved", async () => {
    apiMock.mockImplementation(async (_path, init) => {
      if (init) throw new Error("offline");
      return cloud(5000);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, confirm });
    await start();
    const logout = stubLogout();

    expect(await signOut()).toBe(false);

    expect(confirm).toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
});

describe("when the first load fails", () => {
  const failOnce = () => {
    let failed = false;
    apiMock.mockImplementation(async (_path, init) => {
      if (init) return { ok: true, revision: 1 };
      if (!failed) {
        failed = true;
        throw new Error("500");
      }
      return cloud(5000);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("tries again and applies the cloud copy", async () => {
    failOnce();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(syncError()).toContain("Couldn't load");

    await vi.advanceTimersByTimeAsync(3000);

    expect(syncState()).toBe("synced");
    expect(usePortfolio.getState().holdings).toEqual([holding]);
  });

  it("does not treat an automatic retitle as an edit", async () => {
    useChats.setState({ conversations: [{ id: "c1", title: "Old", messages: [{ id: "m1", role: "user", content: "hi", createdAt: 1 }], createdAt: 1, updatedAt: 1 }] });
    failOnce();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);
    useChats.getState().setAutoTitle("c1", "Casual Chat");

    await vi.advanceTimersByTimeAsync(3000);

    expect(syncState()).toBe("synced");
    expect(usePortfolio.getState().holdings).toEqual([holding]);
  });

  it("asks for a reload instead of discarding an edit made meanwhile", async () => {
    failOnce();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);
    usePortfolio.setState({ watchlist: ["A"] });

    await vi.advanceTimersByTimeAsync(3000);

    expect(syncError()).toContain("Reload the page");
    expect(usePortfolio.getState().watchlist).toEqual(["A"]);
    expect(puts()).toEqual([]);
  });
});

describe("incomplete saves", () => {
  it("are refused rather than read as an empty document", () => {
    expect(() => assertCompleteDocument({})).toThrow(/nothing was changed/);
    expect(() => assertCompleteDocument({ portfolio: {} })).toThrow(/nothing was changed/);
    expect(() => assertCompleteDocument({ portfolio: { holdings: [], watchlist: [] }, chats: [], settings: {} })).not.toThrow();
  });
});

describe("a save whose response was lost", () => {
  it("does not count as another device on the next load", async () => {
    stored.set("equidy.sync.modified.email:1", "9000");
    stored.set("equidy.sync.revision.email:1", "5");
    stored.set("equidy.sync.writer.email:1", "mine");
    apiMock.mockImplementation(async (_path, init) => (init ? { ok: true, revision: 7 } : { data: { ...cloud(8000).data, revision: 6, writer: "mine" } }));
    usePortfolio.setState({ watchlist: ["LOCAL"] });

    useCloudSync(account(1));

    await vi.waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0][1].body).toMatchObject({ baseRevision: 6, portfolio: { watchlist: ["LOCAL"] } });
  });
});

describe("an unchanged profile", () => {
  it("is not an edit, a changed setting is", async () => {
    apiMock.mockImplementation(async (_path, init) => (init ? { ok: true, revision: 1 } : cloud(5000)));
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    useSettings.getState().set({ profile: { ...useSettings.getState().profile } });
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts()).toHaveLength(0);

    useSettings.getState().set({ riskFree: useSettings.getState().riskFree + 1 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts()).toHaveLength(1);
    vi.useRealTimers();
  });
});

describe("an edit that never reached the cloud", () => {
  const revisioned = (updatedAt: number, revision: number) => ({ data: { ...cloud(updatedAt).data, revision } });

  it("is reported when a later save from another device replaces it", async () => {
    apiMock.mockImplementation(async (_path, init) => {
      if (init) throw new Error("offline");
      return revisioned(5000, 3);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);
    usePortfolio.setState({ watchlist: ["UNSENT"] });
    await vi.advanceTimersByTimeAsync(2500);
    effects.splice(0).forEach((stop) => stop?.()); // the tab closes

    apiMock.mockResolvedValue(revisioned(Date.now() + 1000, 4)); // another device saved afterwards
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    expect(syncError()).toContain("were replaced");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is not reported after a save that succeeded", async () => {
    apiMock.mockImplementation(async (_path, init) => (init ? { ok: true, revision: 4 } : revisioned(5000, 3)));
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);
    usePortfolio.setState({ watchlist: ["SENT"] });
    await vi.advanceTimersByTimeAsync(2500);
    effects.splice(0).forEach((stop) => stop?.());

    apiMock.mockResolvedValue(revisioned(Date.now() + 1000, 5));
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);

    expect(syncState()).toBe("synced");
    vi.useRealTimers();
  });
});

describe("a save answered without a revision", () => {
  it("does not count as saved", async () => {
    apiMock.mockImplementation(async (_path, init) => (init ? {} : cloud(5000))); // e.g. a proxy page
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    useCloudSync(account(1));
    await vi.advanceTimersByTimeAsync(0);
    usePortfolio.setState({ watchlist: ["A"] });
    await vi.advanceTimersByTimeAsync(2500);

    expect(syncState()).toBe("error");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
});
