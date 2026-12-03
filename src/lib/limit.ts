import type { Env } from "../env";

/**
 * Per-address budget for the anonymous endpoints that write state or make this
 * service call Garmin. Without the binding (or if it fails) requests pass: a
 * limiter outage must not take sign-in down with it.
 */
export async function withinLimit(env: Env, request: Request, bucket: string): Promise<boolean> {
  if (!env.LINK_LIMITER) return true;
  const address = request.headers.get("CF-Connecting-IP") ?? "unknown";
  try {
    return (await env.LINK_LIMITER.limit({ key: `${bucket}:${address}` })).success;
  } catch {
    return true;
  }
}
