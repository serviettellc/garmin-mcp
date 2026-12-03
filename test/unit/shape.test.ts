import { describe, expect, it } from "vitest";
import { renderResult } from "../../src/mcp/shape";

describe("renderResult", () => {
  it("drops nulls and otherwise leaves small results alone", () => {
    expect(JSON.parse(renderResult({ a: 1, b: null, c: { d: null, e: [1, null, 2] }, f: "" }))).toEqual({
      a: 1,
      c: { e: [1, null, 2] },
      f: "",
    });
    expect(renderResult(null)).toBe("null");
    expect(renderResult([1, 2, 3])).toBe("[1,2,3]");
  });

  it("samples oversized series evenly and says what it cut", () => {
    const series = Array.from({ length: 5000 }, (_, i) => [1_700_000_000_000 + i * 60_000, 50 + (i % 40)]);
    const text = renderResult({ restingHeartRate: 52, heartRateValues: series, small: [1, 2, 3] }, 20_000);
    expect(text.length).toBeLessThanOrEqual(20_000);

    const parsed = JSON.parse(text);
    expect(parsed.restingHeartRate).toBe(52);
    expect(parsed.small).toEqual([1, 2, 3]); // short lists are untouched
    expect(parsed.heartRateValues.length).toBeLessThan(5000);
    expect(parsed.heartRateValues[0]).toEqual(series[0]); // keeps both ends
    expect(parsed.heartRateValues.at(-1)).toEqual(series.at(-1));
    expect(parsed._truncated.sampled[0]).toMatch(/^\$\.heartRateValues: kept \d+ of 5000$/);
  });

  it("reports one note for a list of similar items rather than one per item", () => {
    const days = Array.from({ length: 40 }, (_, d) => ({ day: d, samples: Array.from({ length: 800 }, (_, i) => i) }));
    const parsed = JSON.parse(renderResult(days, 30_000));
    expect(parsed.result.length).toBeGreaterThan(0);
    expect(parsed._truncated.sampled.length).toBeLessThanOrEqual(2);
  });

  it("falls back to a clearly marked cut when nothing can be sampled", () => {
    const text = renderResult({ blob: "x".repeat(50_000) }, 5_000);
    expect(text.length).toBeLessThanOrEqual(5_000);
    expect(JSON.parse(text)._truncated).toContain("cut off");
  });
});
