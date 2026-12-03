import { describe, expect, it } from "vitest";
import { isValidTimeZone, resolveMoment, todayIn } from "../../src/lib/time";

describe("resolveMoment", () => {
  it("reads a bare timestamp as wall-clock time in the user's zone", () => {
    expect(resolveMoment("2026-12-01T07:30:00", "America/Los_Angeles")).toEqual({
      local: "2026-12-01T07:30:00.000",
      gmt: "2026-12-01T15:30:00.000",
      date: "2026-12-01",
      epochMs: Date.UTC(2026, 11, 1, 15, 30),
    });
    // Summer time: UTC-7.
    expect(resolveMoment("2026-07-04 06:00", "America/Los_Angeles")?.gmt).toBe("2026-07-04T13:00:00.000");
    // East of UTC, crossing midnight backwards.
    expect(resolveMoment("2026-12-01T00:15:00", "Asia/Tokyo")?.gmt).toBe("2026-11-30T15:15:00.000");
    expect(resolveMoment("2026-12-01", "Europe/Madrid")?.gmt).toBe("2026-11-30T23:00:00.000");
  });

  it("keeps an explicit offset's wall clock", () => {
    expect(resolveMoment("2026-12-01T07:30:00+02:00", "America/Los_Angeles")).toMatchObject({
      local: "2026-12-01T07:30:00.000",
      gmt: "2026-12-01T05:30:00.000",
    });
    expect(resolveMoment("2026-12-01T07:30:00.250Z", "Asia/Tokyo")).toMatchObject({
      local: "2026-12-01T07:30:00.250",
      gmt: "2026-12-01T07:30:00.250",
    });
    expect(resolveMoment("2026-12-01T07:30:00-0330", "UTC")?.gmt).toBe("2026-12-01T11:00:00.000");
  });

  it("uses now, in the user's zone, when nothing is given", () => {
    const now = Date.UTC(2026, 11, 2, 3, 0, 0);
    expect(resolveMoment(undefined, "America/Los_Angeles", now)).toEqual({
      local: "2026-12-01T19:00:00.000",
      gmt: "2026-12-02T03:00:00.000",
      date: "2026-12-01",
      epochMs: now,
    });
  });

  it("rejects text that is not a timestamp", () => {
    for (const bad of ["yesterday", "2026-13-01T00:00:00", "2026-02-30", "12/01/2026", "2026-12-01T25:00:00"]) {
      expect(resolveMoment(bad, "UTC"), bad).toBeNull();
    }
  });
});

describe("todayIn", () => {
  it("is the calendar date where the user is", () => {
    const now = Date.UTC(2026, 11, 2, 3, 0, 0);
    expect(todayIn("America/Los_Angeles", now)).toBe("2026-12-01");
    expect(todayIn("Asia/Tokyo", now)).toBe("2026-12-02");
    expect(todayIn("UTC", now)).toBe("2026-12-02");
  });
});

describe("isValidTimeZone", () => {
  it("accepts IANA names only", () => {
    expect(isValidTimeZone("Europe/Berlin")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone(null)).toBe(false);
  });
});
