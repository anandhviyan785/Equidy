import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.fn();
vi.mock("../src/lib/api", () => ({ api: (...args: unknown[]) => apiMock(...args) }));
vi.mock("../src/lib/live", () => ({ services: async () => ({ sync: true }) }));

import { startSync, syncError } from "../src/lib/sync";
import { mergeById, mergeList } from "../src/lib/syncMerge";
import { useChats, usePortfolio, useSettings, type Conversation } from "../src/store";

const store = new Map<string, string>();
const user = { id: "email:1", provider: "email" as const, name: "Ada", email: "ada@example.com", avatar: null };
const chat = (id: string): Conversation => ({ id, title: id, messages: [], createdAt: 1, updatedAt: 1 });
const cloud = (chats: Conversation[], updatedAt: number) => ({ data: { portfolio: { holdings: [], watchlist: [] }, chats, settings: {}, updatedAt } });
const puts = () => apiMock.mock.calls.filter((c) => c[1]?.method === "PUT").map((c) => c[1].body);
const ids = () => useChats.getState().conversations.map((c) => c.id);

beforeEach(() => {
  vi.useFakeTimers();
  store.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal("window", new EventTarget());
  usePortfolio.setState({ owner: user.id, holdings: [], watchlist: [] });
  useChats.setState({ conversations: [chat("old")] });
});
afterEach(() => {
  apiMock.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("cloud sync", () => {
  it("keeps edits made after a failed first load and uploads them once the load succeeds", async () => {
    store.set(`equidy.sync.modified.${user.id}`, "1000");
    apiMock.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(cloud([chat("old")], 1000)).mockResolvedValue({ ok: true });
    const stop = startSync(user);
    await vi.advanceTimersByTimeAsync(0);
    useChats.setState({ conversations: [chat("new"), ...useChats.getState().conversations] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(puts()).toEqual([]); // never upload before the cloud copy has been read

    await vi.advanceTimersByTimeAsync(10_000);
    expect(ids()).toEqual(["new", "old"]);
    expect(puts().at(-1).chats.map((c: Conversation) => c.id)).toEqual(["new", "old"]);
    stop();
  });

  it("merges instead of overwriting when the cloud moved on while this device was editing", async () => {
    store.set(`equidy.sync.modified.${user.id}`, "1000");
    let answer: (v: unknown) => void = () => {};
    apiMock.mockImplementationOnce(() => new Promise((r) => (answer = r))).mockResolvedValue({ ok: true });
    const stop = startSync(user);
    useChats.setState({ conversations: [chat("mine"), ...useChats.getState().conversations] });
    answer(cloud([chat("theirs"), chat("old")], 2000));
    await vi.advanceTimersByTimeAsync(0);
    expect(ids()).toEqual(["mine", "theirs", "old"]);
    expect(puts()).toHaveLength(1);
    stop();
  });

  it("takes the cloud copy when nothing changed here", async () => {
    store.set(`equidy.sync.modified.${user.id}`, "1000");
    apiMock.mockResolvedValueOnce(cloud([chat("theirs")], 2000));
    const stop = startSync(user);
    await vi.advanceTimersByTimeAsync(0);
    useSettings.getState().set({ profile: { ...useSettings.getState().profile } }); // identical re-save
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ids()).toEqual(["theirs"]);
    expect(puts()).toEqual([]);
    stop();
  });

  it("does not upload a reset made for another account", async () => {
    apiMock.mockResolvedValueOnce(cloud([chat("old")], 2000));
    const stop = startSync(user);
    await vi.advanceTimersByTimeAsync(0);
    usePortfolio.getState().claim("email:2");
    useChats.getState().clearAll();
    stop();
    expect(puts()).toEqual([]);
  });
});

describe("sync errors", () => {
  it("exposes the server's reason until a later save succeeds", async () => {
    const tooBig = Object.assign(new Error("Your saved data is too large to sync."), { status: 413 });
    apiMock.mockResolvedValueOnce(cloud([chat("old")], 2000)).mockRejectedValueOnce(tooBig).mockResolvedValue({ ok: true });
    const stop = startSync(user);
    await vi.advanceTimersByTimeAsync(0);
    useChats.setState({ conversations: [chat("new")] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(syncError()).toContain("too large");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(syncError()).toBe("");
    stop();
  });
});

describe("merge helpers", () => {
  it("keeps deletions from either side and additions from both", () => {
    const a = { id: "a" }, b = { id: "b" }, c = { id: "c" };
    expect(mergeById([a, b], [b, c], [a, b])).toEqual([c, b]);
    expect(mergeList(["A", "B"], ["B", "C"], ["A", "B", "D"])).toEqual(["B", "D", "C"]);
  });
});
