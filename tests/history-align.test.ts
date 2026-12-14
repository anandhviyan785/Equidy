import { describe, expect, it } from "vitest";
import { history, returns, setLiveHistory, simulatedNote } from "../src/lib/market";

// 2026-11-02 is a Monday.
const day = (d: number) => Date.UTC(2026, 10, d, 21);
const bars = (days: number[]) => days.map((d) => ({ t: day(d), close: 100 + d }));
const dates = (symbol: string) => history(symbol, 100, 0.2, 0.08, 1, 20).slice(-5).map((b) => new Date(b.t).getUTCDate());

describe("real price histories", () => {
  it("are lined up by date when one series is a day behind", () => {
    setLiveHistory("AAA", bars([2, 3, 4, 5, 6]));
    setLiveHistory("BBB", bars([2, 3, 4, 5]));

    expect(dates("AAA")).toEqual([2, 3, 4, 5, 6]);
    expect(dates("BBB")).toEqual([2, 3, 4, 5, 6]);
    // The missing day carries the last close forward instead of shifting every earlier day.
    const b = history("BBB", 100, 0.2, 0.08, 1, 20);
    expect(returns(b).at(-1)).toBe(0);
    expect(b.at(-2)!.close).toBe(105);
  });

  it("realigns series already read when a newer one arrives", () => {
    setLiveHistory("CCC", bars([2, 3, 4, 5, 6]));
    expect(history("CCC", 100, 0.2, 0.08, 1, 20).at(-1)!.t).toBe(day(6));

    setLiveHistory("DDD", bars([5, 6, 9]));

    expect(history("CCC", 100, 0.2, 0.08, 1, 20).at(-1)!.t).toBe(day(9));
  });
});

describe("simulated history note", () => {
  it("appears only when the chart reaches further back than the real data", () => {
    setLiveHistory("EEE", bars([2, 3, 4, 5, 6]));

    expect(simulatedNote(["EEE"], 4)).toBeNull();
    expect(simulatedNote(["EEE"], 63)).toContain("last 5 trading days");
    expect(simulatedNote(["EEE", "NOPE"], 4)).toContain("simulated");
    expect(simulatedNote([], 63)).toBeNull();
  });
});
