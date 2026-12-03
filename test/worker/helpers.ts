import { vi } from "vitest";

/** A structurally valid, unsigned-but-not-"none" JWT like Garmin's access tokens. */
export function fakeJwt(expiresInSeconds: number, extra: Record<string, unknown> = {}): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const payload = {
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
    client_id: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
    jti: crypto.randomUUID(),
    ...extra,
  };
  return `${encode({ alg: "RS256", typ: "JWT" })}.${encode(payload)}.c2lnbmF0dXJl`;
}

export function fakeTokens(expiresInSeconds = 24 * 3600, refresh = "refresh-1") {
  return {
    di_token: fakeJwt(expiresInSeconds),
    di_refresh_token: refresh,
    di_client_id: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
  };
}

export const PROFILE = { profileId: 4242, displayName: "abc-123-guid", fullName: "Test Runner" };

export interface Recorded {
  url: URL;
  method: string;
  headers: Headers;
  body: string;
}

type Handler = (request: Recorded) => Response | undefined | Promise<Response | undefined>;

/**
 * Stand-in for Garmin. Every outbound fetch from the Worker and its Durable
 * Objects lands here; anything a test did not plan for fails loudly instead of
 * reaching the network.
 */
export function mockGarmin() {
  const calls: Recorded[] = [];
  const handlers: Handler[] = [];

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const recorded: Recorded = {
      url: new URL(request.url),
      method: request.method,
      headers: request.headers,
      // Decode by hand: Request.text() warns on form and multipart bodies.
      body: request.body ? new TextDecoder().decode(await request.arrayBuffer()) : "",
    };
    calls.push(recorded);
    for (const handler of handlers) {
      const response = await handler(recorded);
      if (response) return response;
    }
    return new Response(JSON.stringify({ message: `unexpected ${recorded.method} ${recorded.url}` }), {
      status: 599,
      headers: { "content-type": "application/json" },
    });
  });

  const api = {
    calls,
    /** Requests to the API host, in order, as "METHOD /path?query". */
    apiCalls: () =>
      calls
        .filter((call) => call.url.hostname.startsWith("connectapi."))
        .map((call) => `${call.method} ${call.url.pathname}${call.url.search}`),
    refreshCalls: () => calls.filter((call) => call.url.hostname.startsWith("diauth.")),
    on(handler: Handler) {
      handlers.unshift(handler);
      return api;
    },
    /** Answer GET/POST/... on an API path (exact match) with JSON. */
    json(path: string, body: unknown, status = 200) {
      return api.on((call) =>
        call.url.hostname.startsWith("connectapi.") && call.url.pathname === path
          ? status === 204
            ? new Response(null, { status })
            : Response.json(body as object, { status })
          : undefined,
      );
    },
    profile(profile = PROFILE) {
      return api.json("/userprofile-service/socialProfile", profile);
    },
    /** Token endpoint: each refresh returns a fresh access token and the next refresh token. */
    refresh(status = 200) {
      let n = 1;
      return api.on((call) => {
        if (!call.url.hostname.startsWith("diauth.")) return undefined;
        if (status !== 200) return Response.json({ error: "invalid_grant" }, { status });
        n += 1;
        return Response.json({
          access_token: fakeJwt(25 * 3600),
          refresh_token: `refresh-${n}`,
          expires_in: 89_604,
          refresh_token_expires_in: 2_591_999,
        });
      });
    },
    restore: () => spy.mockRestore(),
  };
  return api;
}
