import { describe, expect, it } from "vitest";
import { encodeWeightFit } from "../../src/lib/fit";

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// Expected bytes come from python-garminconnect's FitEncoderWeight for the same input.
const TS = 1_796_139_000_000;
const CREATED = 1_796_140_800_000;

describe("encodeWeightFit", () => {
  it("matches the reference encoder for a full reading", () => {
    const fit = encodeWeightFit(
      {
        timestampMs: TS,
        weight: 70.25,
        percentFat: 18.4,
        percentHydration: 55.1,
        visceralFatMass: 1.2,
        boneMass: 3.1,
        muscleMass: 33.7,
        basalMet: 1650,
        activeMet: 2400,
        physiqueRating: 5,
        metabolicAge: 31,
        visceralFatRating: 7,
        bmi: 22.3,
      },
      CREATED,
    );
    expect(hex(fit)).toBe(
      "0c106c00c60000002e46495440000000000603048c040486010284020284050284000100000000000000a37145ffffffffffff0941000031000200028401010201ffffff42000017000cfd048603048c0704860804860202840402840502840a02840001020101020601020b010202f89b714500000000ffffffffffffffffffffffffffffffffffffffff4300001e000dfd04860002840102840202840302840402840502840702840902840801020a01020b01020d028403f89b7145711b2f078615780036012a0dc8198025051f07df00f04c",
    );
  });

  it("writes the invalid marker for fields that were not measured", () => {
    expect(hex(encodeWeightFit({ timestampMs: TS, weight: 81 }, CREATED))).toBe(
      "0c106c00c60000002e46495440000000000603048c040486010284020284050284000100000000000000a37145ffffffffffff0941000031000200028401010201ffffff42000017000cfd048603048c0704860804860202840402840502840a02840001020101020601020b010202f89b714500000000ffffffffffffffffffffffffffffffffffffffff4300001e000dfd04860002840102840202840302840402840502840702840902840801020a01020b01020d028403f89b7145a41fffffffffffffffffffffffffffffffffffffff27ab",
    );
  });
});
