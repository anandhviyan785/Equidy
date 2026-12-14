import { describe, expect, it } from "vitest";
import { monthlyReturns } from "../src/lib/finance";

const bar = (month: number, day: number, close: number) => ({ t: new Date(2026, month, day, 12).getTime(), close });

describe("monthly returns", () => {
  it("includes the latest day in the current month", () => {
    const out = monthlyReturns([bar(9, 30, 100), bar(10, 2, 100), bar(10, 3, 110)]);
    expect(out.at(-1)!.r).toBeCloseTo(0.1);
  });

  it("shows a month that has only its first trading day", () => {
    const out = monthlyReturns([bar(9, 29, 100), bar(9, 30, 120), bar(10, 2, 132)]);
    expect(out.map((m) => Number(m.r.toFixed(4)))).toEqual([0.2, 0.1]);
  });

  it("leaves out the partly covered first month when fewer months are asked for", () => {
    const out = monthlyReturns([bar(8, 15, 100), bar(8, 30, 105), bar(9, 30, 126), bar(10, 2, 126)], 2);
    expect(out.map((m) => Number(m.r.toFixed(4)))).toEqual([0.2, 0]);
  });

  it("keeps a month's last close in that month east of UTC", () => {
    const close = (month: number, day: number, value: number) => ({ t: Date.UTC(2026, month, day, 21), close: value });
    const out = monthlyReturns([close(10, 27, 100), close(10, 30, 110), close(11, 1, 110)]);
    expect(out.map((m) => Number(m.r.toFixed(4)))).toEqual([0.1, 0]);
  });

  it("returns nothing without two prices to compare", () => {
    expect(monthlyReturns([])).toEqual([]);
    expect(monthlyReturns([bar(9, 30, 100)])).toEqual([]);
  });
});
