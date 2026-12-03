import { describe, expect, it } from "vitest";
import { decodeJwtPayload, looksBlocked, resolveGarminUrl, tokenExpiresAt, validateTokens } from "../../src/garmin/http";

const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "");
const jwt = (header: unknown, payload: unknown) => `${b64(header)}.${b64(payload)}.sig`;

describe("resolveGarminUrl", () => {
  it("builds API URLs and encodes the query", () => {
    expect(resolveGarminUrl("garmin.com", "/a-service/b", { x: 1, y: true, skip: undefined, z: ["a", "b"] }).href).toBe(
      "https://connectapi.garmin.com/a-service/b?x=1&y=true&z=a&z=b",
    );
    expect(resolveGarminUrl("garmin.cn", "a-service/b").href).toBe("https://connectapi.garmin.cn/a-service/b");
    expect(resolveGarminUrl("garmin.com", "https://ghs.garmin.com/ghs/ecg/v1/ecg").hostname).toBe("ghs.garmin.com");
    // A display name with dots is not traversal.
    expect(resolveGarminUrl("garmin.com", "/u/first..last").pathname).toBe("/u/first..last");
  });

  it("refuses anything that could carry the token off Garmin's domain", () => {
    for (const path of [
      "https://evil.example/x",
      "https://garmin.com.evil.example/x",
      "https://evilgarmin.com/x",
      "https://user:pw@connectapi.garmin.com/x",
      "https://connectapi.garmin.com:8443/x",
      "https://ghs.garmin.cn/x", // other region
      "http://connectapi.garmin.com/x",
      "ftp://connectapi.garmin.com/x",
      "/a/../b",
      "/a/%2e%2e/b",
      "/a/..;x=1/b",
      "/a?b=1",
      "/a#b",
      "/a\\b",
      "/a b",
      "/%zz",
    ]) {
      expect(() => resolveGarminUrl("garmin.com", path), path).toThrow();
    }
  });
});

describe("tokens", () => {
  it("reads claims from a JWT but never trusts alg none", () => {
    expect(decodeJwtPayload(jwt({ alg: "RS256" }, { exp: 100, client_id: "c" }))).toEqual({ exp: 100, client_id: "c" });
    expect(decodeJwtPayload(jwt({ alg: "none" }, { exp: 100 }))).toBeNull();
    expect(decodeJwtPayload("garbage")).toBeNull();
    expect(tokenExpiresAt(jwt({ alg: "RS256" }, { exp: 1_800_000_000 }))).toBe(1_800_000_000_000);
    expect(tokenExpiresAt(jwt({ alg: "RS256" }, { exp: "soon" }))).toBeNull();
  });

  it("validates the uploaded token bundle", () => {
    const good = { di_token: jwt({ alg: "RS256" }, { exp: 1 }), di_refresh_token: "r", di_client_id: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2" };
    expect(validateTokens({ ...good, extra: "dropped" })).toEqual(good);
    expect(validateTokens({ ...good, di_token: "not-a-jwt" })).toBeNull();
    expect(validateTokens({ ...good, di_refresh_token: "" })).toBeNull();
    expect(validateTokens({ ...good, di_client_id: "bad id:with space" })).toBeNull();
    expect(validateTokens({ ...good, di_refresh_token: "x".repeat(9000) })).toBeNull();
    expect(validateTokens(null)).toBeNull();
  });
});

describe("looksBlocked", () => {
  it("tells an edge challenge from an API answer", () => {
    const html = new Headers({ "content-type": "text/html; charset=UTF-8" });
    expect(looksBlocked(403, html, "<title>Just a moment...</title>")).toBe(true);
    expect(looksBlocked(200, new Headers({ "cf-mitigated": "challenge" }), "")).toBe(true);
    expect(looksBlocked(403, new Headers({ "content-type": "application/json" }), '{"message":"Forbidden"}')).toBe(false);
    expect(looksBlocked(403, html, "<h1>Forbidden</h1>")).toBe(false);
    expect(looksBlocked(404, html, "Just a moment")).toBe(false);
  });
});
