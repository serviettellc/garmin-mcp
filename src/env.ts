import type { GarminAccount } from "./garmin/account";

export interface Env {
  /** OAuth grants/tokens/clients, plus short-lived pairing state under `gmcp:`. */
  OAUTH_KV: KVNamespace;
  /** One object per linked Garmin user; sole holder of that user's Garmin tokens. */
  GARMIN_ACCOUNT: DurableObjectNamespace<GarminAccount>;
  /** 32+ random characters. Every signing and encryption key derives from it. */
  MASTER_SECRET: string;
  SERVICE_NAME?: string;
  /** Pin one canonical origin. Empty: serve the hostname the request arrived on. */
  PUBLIC_URL?: string;
  ENABLE_TICKET_LINK?: string;
  /** Comma-separated. When set, linking a Garmin account that is new to this service needs one. */
  INVITE_CODES?: string;
  /** Account id (as shown on /account) whose Garmin link the daily canary reads. */
  CANARY_USER_ID?: string;
  /** Per-address limit on the anonymous endpoints that write state or call Garmin. */
  LINK_LIMITER?: RateLimit;
  /** The operator's user list (see src/db). Without it nothing is tracked and the service works the same. */
  DB?: D1Database;
  /** Comma-separated account ids (as shown on /account) that may open /admin. */
  ADMIN_USER_IDS?: string;
  /** Billing (see src/billing.ts). Off unless the key and price are both set. */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID?: string;
  /** Optional customer-portal configuration id; Stripe's default is used otherwise. */
  STRIPE_PORTAL_CONFIG?: string;
  /** Free days per account before a subscription is needed. Default 3. */
  TRIAL_DAYS?: string;
  /** Comma-separated account ids that never pay (the operator). */
  BILLING_EXEMPT_USER_IDS?: string;
  /** "true": a private server. The first Garmin account to link is the only one it accepts. */
  SINGLE_USER?: string;
}

export const SCOPE_READ = "garmin:read";
export const SCOPE_WRITE = "garmin:write";
export const SCOPE_OFFLINE = "offline_access";
export const SCOPES = [SCOPE_READ, SCOPE_WRITE, SCOPE_OFFLINE] as const;

/** What the OAuth grant carries to every MCP request. Never contains Garmin tokens. */
export interface AuthProps extends Record<string, unknown> {
  /** This service's account id (`accountKey`); also the name of the user's GarminAccount object. */
  userId: string;
  /** Garmin `userProfilePk`. */
  profileId: number;
  displayName: string;
  fullName: string;
}

export function serviceName(env: Env): string {
  return env.SERVICE_NAME?.trim() || "Garmin MCP";
}

export class ConfigError extends Error {}

export function requireMasterSecret(env: Env): string {
  const secret = env.MASTER_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new ConfigError("MASTER_SECRET is missing or shorter than 32 characters");
  }
  return secret;
}
