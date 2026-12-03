import { insufficientScope, OAuthAuthorizationServer, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { SCOPE_READ, SCOPE_WRITE, SCOPES, serviceName, type AuthProps, type Env } from "./env";
import { buildMcpServer } from "./mcp/server";

const DAY_SECONDS = 24 * 60 * 60;

export interface OAuthStack {
  origin: string;
  /** Issues tokens: discovery, client registration, the token endpoint. `/authorize` is ours. */
  authorizationServer: OAuthAuthorizationServer<Env>;
  /** The MCP endpoint: accepts only tokens issued for `${origin}/mcp`. */
  resourceServer: OAuthResourceServer<Env, AuthProps>;
}

const stacks = new Map<string, OAuthStack>();

// One handler for every origin: it builds a fresh MCP server per request from
// the verified token, so nothing here is specific to a hostname.
const mcpHandler = createMcpHandler((request) => buildMcpServer(request, workerEnv as unknown as Env), {
  route: "/mcp",
  // The endpoint is public and authenticated by bearer token only, with no
  // cookies, so a browser on another origin gains nothing by calling it.
  // Allowing all origins lets browser-based MCP clients connect.
  allowedOriginHostnames: "*",
});

/**
 * Both OAuth roles for one public origin, in this Worker. Built on first use so
 * the service works on whichever hostname it is deployed to (workers.dev or a
 * custom domain) without configuration. Tokens are bound to their origin's
 * `/mcp`, so a token issued on one hostname is useless on another.
 */
export function oauthStack(origin: string): OAuthStack {
  let stack = stacks.get(origin);
  if (stack) return stack;

  const resource = `${origin}/mcp`;
  const authorizationServer = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [resource],
    scopesSupported: [...SCOPES],
    clientIdMetadataDocumentEnabled: true,
    // Dynamic registration is deprecated in favour of metadata documents, but many MCP clients still need it.
    clientRegistrationEndpoint: "/oauth/register",
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: 400 * DAY_SECONDS,
    // A client that keeps using its grant keeps it; one idle for 400 days signs in again.
    refreshTokenIdleTTL: 400 * DAY_SECONDS,
    // Registered apps never expire on their own: the library's default (90 days) would cut off an app
    // that is in daily use. Registration is rate-limited per address.
    clientRegistrationTTL: undefined,
  });

  const resourceServer = new OAuthResourceServer<Env, AuthProps>({
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      resource_name: serviceName(workerEnv as unknown as Env),
    },
    // What clients ask for on first connect. Managing Garmin is the purpose of
    // this server, so write is requested up front; the consent page lets the
    // user decline it, and the handler below only insists on read.
    requiredScopes: [SCOPE_READ, SCOPE_WRITE],
    validateToken: (env) => (res, token) => authorizationServer.validateToken<AuthProps>(res, token, env),
    handler: {
      fetch(request, env, ctx) {
        if (!ctx.auth.scope.includes(SCOPE_READ)) return insufficientScope(ctx.auth, [SCOPE_READ]);
        return mcpHandler(request, env, ctx);
      },
    },
  });

  stack = { origin, authorizationServer, resourceServer };
  stacks.set(origin, stack);
  return stack;
}

/** The name an app gave itself, or its client id when it gave none or cannot be looked up. */
export async function clientName(stack: OAuthStack, env: Env, clientId: string): Promise<string> {
  try {
    return (await stack.authorizationServer.getOAuthApi(env).lookupClient(clientId))?.clientName || clientId;
  } catch {
    return clientId;
  }
}
