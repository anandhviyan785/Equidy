import { afterEach, describe, expect, it, vi } from "vitest";
import { useChats, useStorageHealth } from "../src/store";

const stored = new Map<string, string>();
let full = false;
const stub = () =>
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full) throw new DOMException("full", "QuotaExceededError");
      stored.set(k, v);
    },
    removeItem: (k: string) => void stored.delete(k),
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a full browser store", () => {
  it("is reported instead of losing data silently, and clears once a save works", () => {
    stub();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    full = true;
    useChats.getState().create("Too big");
    expect(useStorageHealth.getState().full).toBe(true);

    full = false;
    useChats.getState().create("Fits");
    expect(useStorageHealth.getState().full).toBe(false);
  });
});
