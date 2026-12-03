import { describe, expect, it } from "vitest";
import { hmac, hmacVerify, randomCode, randomId, seal, signToken, unseal, verifyToken } from "../../src/lib/crypto";

const SECRET = "unit-test-master-secret-0123456789abcdef";
const future = () => Math.floor(Date.now() / 1000) + 60;

describe("signed tokens", () => {
  it("round-trips and rejects tampering, the wrong purpose, the wrong key and expiry", async () => {
    const token = await signToken(SECRET, "session", { exp: future(), uid: "42" });
    expect(await verifyToken(SECRET, "session", token)).toMatchObject({ uid: "42" });

    const [body, signature] = token.split(".") as [string, string];
    const forged = `${btoa(JSON.stringify({ exp: future(), uid: "1" })).replace(/=+$/, "")}.${signature}`;
    expect(await verifyToken(SECRET, "session", forged)).toBeNull();
    expect(await verifyToken(SECRET, "download", token)).toBeNull();
    expect(await verifyToken(`${SECRET}x`, "session", token)).toBeNull();
    expect(await verifyToken(SECRET, "session", `${body}.`)).toBeNull();
    expect(await verifyToken(SECRET, "session", "a.b.c")).toBeNull();
    expect(await verifyToken(SECRET, "session", null)).toBeNull();

    const expired = await signToken(SECRET, "session", { exp: Math.floor(Date.now() / 1000) - 1, uid: "42" });
    expect(await verifyToken(SECRET, "session", expired)).toBeNull();
  });

  it("derives a different key per purpose", async () => {
    expect(await hmac(SECRET, "a", "data")).not.toBe(await hmac(SECRET, "b", "data"));
    expect(await hmacVerify(SECRET, "a", "data", await hmac(SECRET, "a", "data"))).toBe(true);
    expect(await hmacVerify(SECRET, "a", "data", "!!not base64!!")).toBe(false);
  });
});

describe("sealed values", () => {
  it("decrypts only for the owner they were sealed for", async () => {
    const sealed = await seal(SECRET, "garmin-tokens", '{"t":"secret"}', "user-1");
    expect(sealed).not.toContain("secret");
    expect(await unseal(SECRET, "garmin-tokens", sealed, "user-1")).toBe('{"t":"secret"}');
    expect(await unseal(SECRET, "garmin-tokens", sealed, "user-2")).toBeNull();
    expect(await unseal(SECRET, "other", sealed, "user-1")).toBeNull();
    expect(await unseal(`${SECRET}x`, "garmin-tokens", sealed, "user-1")).toBeNull();
    expect(await unseal(SECRET, "garmin-tokens", "v1.AAAA.BBBB", "user-1")).toBeNull();
    // Fresh nonce every time.
    expect(await seal(SECRET, "garmin-tokens", "x", "u")).not.toBe(await seal(SECRET, "garmin-tokens", "x", "u"));
  });
});

describe("random values", () => {
  it("makes pairing codes from the unambiguous alphabet", () => {
    const codes = new Set(Array.from({ length: 200 }, () => randomCode(24)));
    expect(codes.size).toBe(200);
    for (const code of codes) expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{24}$/);
    expect(randomId()).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });
});
