import type { Env } from "../env";

/**
 * Sessions and download links are stateless signed tokens, so they cannot be
 * deleted one by one. Instead each user has a "void before" time per kind:
 * anything issued earlier is refused. Stored in KV, which can take up to a
 * minute to reach every location.
 */
export type RevocableKind = "sessions" | "downloads";

const key = (userId: string, kind: RevocableKind) => `gmcp:void:${kind}:${userId}`;

export async function voidBefore(env: Env, userId: string, kind: RevocableKind): Promise<number> {
  return Number(await env.OAUTH_KV.get(key(userId, kind))) || 0;
}

/** Refuse everything of this kind issued to the user up to now. */
export async function voidAll(env: Env, userId: string, kind: RevocableKind): Promise<void> {
  // +1: something issued in this same millisecond is void too.
  await env.OAUTH_KV.put(key(userId, kind), String(Date.now() + 1));
}
