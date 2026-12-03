import { entitlement, paywallMessage } from "../billing";
import { McpServer, type CallToolResult, type McpRequestContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { later, recordToolCall } from "../db/tracking";
import { requireMasterSecret, SCOPE_WRITE, serviceName, type AuthProps, type Env } from "../env";
import { GarminClient, GarminError } from "../garmin/client";
import { signToken } from "../lib/crypto";
import { isValidTimeZone, resolveMoment, todayIn } from "../lib/time";
import { TOOLSETS, ToolInputError, type AnyTool, type DownloadSpec, type ToolContext, type Toolset } from "./define";
import { renderResult } from "./shape";
import { ALL_TOOLS, TOOLS_BY_NAME } from "./tools";

export const SERVER_VERSION = "0.1.0";
export const DOWNLOAD_TTL_SECONDS = 15 * 60;
const TZ_CACHE_SECONDS = 24 * 60 * 60;

export interface DownloadTokenPayload {
  exp: number;
  /** Issue time in milliseconds; links issued before the user last revoked access are void. */
  iat: number;
  uid: string;
  path: string;
  query?: DownloadSpec["query"];
  filename: string;
  accept?: string;
}

/**
 * Which tools a connection lists. Chosen by the client through the MCP URL:
 *   /mcp                         the core set, plus find_tools / call_tool to reach the rest
 *   /mcp?toolsets=all            every tool
 *   /mcp?toolsets=health,body    every tool of the named sets
 *   &readonly=1                  hide everything that changes data, whatever was granted
 */
export interface Selection {
  mode: "core" | "all" | "sets";
  sets: Set<Toolset>;
  readonly: boolean;
}

export function parseSelection(url: URL): Selection {
  const readonly = ["1", "true", "yes"].includes((url.searchParams.get("readonly") ?? "").toLowerCase());
  const raw = (url.searchParams.get("toolsets") ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (raw.length === 0 || raw.includes("core")) return { mode: "core", sets: new Set(), readonly };
  if (raw.includes("all")) return { mode: "all", sets: new Set(), readonly };
  const sets = new Set(raw.filter((name): name is Toolset => (TOOLSETS as readonly string[]).includes(name)));
  return sets.size > 0 ? { mode: "sets", sets, readonly } : { mode: "core", sets, readonly };
}

/** Build the per-request MCP server for the signed-in user. */
export function buildMcpServer(request: McpRequestContext, env: Env): McpServer {
  const props = request.authInfo?.extra?.props as AuthProps | undefined;
  if (!props?.userId) throw new Error("MCP request reached the server without an authenticated user");

  const url = new URL(request.requestInfo?.url ?? "https://invalid/mcp");
  const selection = parseSelection(url);
  const canWrite = (request.authInfo?.scopes ?? []).includes(SCOPE_WRITE) && !selection.readonly;

  // What this connection may call at all, and what it lists up front.
  const available = ALL_TOOLS.filter((tool) => tool.access === "read" || canWrite);
  const listed = available.filter((tool) =>
    selection.mode === "all" ? true : selection.mode === "sets" ? selection.sets.has(tool.toolset) : tool.core,
  );
  const origin = url.origin;

  const server = new McpServer(
    { name: "garmin", title: serviceName(env), version: SERVER_VERSION },
    { instructions: instructions(props, canWrite, listed.length, available.length, origin) },
  );

  const contextFor = (tool: AnyTool) => createToolContext(env, props, origin, tool.name, tool.access === "read");

  for (const tool of listed) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema,
        annotations: {
          readOnlyHint: tool.access === "read",
          destructiveHint: tool.access === "delete",
          idempotentHint: tool.access === "read",
          openWorldHint: true,
        },
      },
      (args) => runTool(tool, args, contextFor(tool), origin),
    );
  }

  if (listed.length < available.length) {
    server.registerTool(
      "find_tools",
      {
        title: "Find more Garmin tools",
        description:
          "Search the full Garmin tool catalogue. Only the most common tools are listed up front; this finds the rest (detailed activity data, gear, devices, courses, badges, golf, and more). Returns each match's name, description and argument schema; run one with call_tool.",
        inputSchema: z.strictObject({
          query: z.string().max(200).default("").describe("Words to look for in tool names and descriptions. Empty lists everything in the toolset."),
          toolset: z.enum(TOOLSETS).optional().describe("Restrict the search to one area"),
          limit: z.number().int().min(1).max(50).default(15).describe("Maximum matches to return"),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) => text(JSON.stringify(findTools(available, args.query, args.toolset, args.limit))),
    );
    server.registerTool(
      "call_tool",
      {
        title: "Run a Garmin tool by name",
        description:
          "Run any tool returned by find_tools. `arguments` must match that tool's schema. Tools that change or delete data behave exactly as if called directly, including the confirm requirement on deletions.",
        inputSchema: z.strictObject({
          name: z.string().describe("Tool name from find_tools"),
          arguments: z.record(z.string(), z.unknown()).default({}).describe("Arguments for that tool"),
        }),
        annotations: { readOnlyHint: !canWrite, destructiveHint: canWrite, openWorldHint: true },
      },
      async (args) => executeTool(env, props, origin, args.name, args.arguments, { canWrite }),
    );
  }

  return server;
}

/**
 * Run one tool by name for a signed-in user, from unvalidated arguments. Shared by
 * `call_tool` and the web console, so both apply the same write and confirm rules.
 */
export async function executeTool(
  env: Env,
  props: AuthProps,
  origin: string,
  name: string,
  rawArguments: unknown,
  options: { canWrite: boolean },
): Promise<CallToolResult> {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) return failure(`Unknown tool "${name}". Use find_tools to look up the exact name.`);
  if (tool.access !== "read" && !options.canWrite) {
    return failure(
      `"${tool.name}" changes Garmin data, and this connection is read-only. The user can grant write access by reconnecting this server and allowing changes.`,
    );
  }
  const parsed = tool.schema.safeParse(rawArguments ?? {});
  if (!parsed.success) return failure(`Invalid arguments for ${tool.name}: ${formatZodError(parsed.error)}`);
  return runTool(tool, parsed.data, createToolContext(env, props, origin, tool.name, tool.access === "read"), origin);
}

/** Every tool run, from any entry point, passes through here. */
async function runTool(tool: AnyTool, args: Record<string, unknown>, ctx: ToolContext, origin: string): Promise<CallToolResult> {
  if (!(await entitlement(ctx.env, ctx.user.userId)).ok) return failure(paywallMessage(ctx.env, origin));
  if (tool.access === "delete" && args.confirm !== true) {
    return failure(
      `${tool.name} permanently deletes data and was not run. Tell the user exactly what will be deleted, and call again with confirm: true only once they agree.`,
    );
  }
  let ok = true;
  try {
    const { confirm: _confirm, ...rest } = args;
    const result = await tool.run(tool.access === "delete" ? rest : args, ctx);
    return text(renderResult(result === undefined || result === null ? emptyResult(tool) : result, tool.maxChars));
  } catch (error) {
    ok = false;
    if (error instanceof ToolInputError) return failure(error.message);
    if (error instanceof z.ZodError) return failure(`Invalid arguments: ${formatZodError(error)}`);
    if (error instanceof GarminError) return failure(describeGarminError(error, origin));
    console.error(`tool ${tool.name} failed`, error instanceof Error ? error.message : String(error));
    return failure("The tool failed unexpectedly. Try again; if it keeps failing, the Garmin API may have changed.");
  } finally {
    // The operator's usage count. Written after the response, never awaited here.
    later(recordToolCall(ctx.env, ctx.user.userId, { write: tool.access !== "read", ok }));
  }
}

/** Garmin answers 204 both for "done" and for "nothing recorded"; say which one it was. */
function emptyResult(tool: AnyTool): Record<string, unknown> {
  return tool.access === "read"
    ? { no_data: true, message: "Garmin has nothing recorded for this request." }
    : { ok: true };
}

function describeGarminError(error: GarminError, origin: string): string {
  const retry = error.retryAfterSeconds ? ` Retry in about ${error.retryAfterSeconds} seconds.` : "";
  switch (error.code) {
    case "not_linked":
    case "needs_relink":
      return `The Garmin connection has expired or was removed. Ask the user to open ${origin}/account and link their Garmin account again; nothing else will work until they do.`;
    case "rate_limited":
      return `${error.message}${retry}`;
    case "upstream_blocked":
      return `Garmin is temporarily refusing requests from this service. This affects every request, so do not retry right away.${retry}`;
    case "not_found":
      return `${error.message}. Garmin has no such item, or no data for that date.`;
    default:
      return error.message;
  }
}

export function createToolContext(env: Env, props: AuthProps, origin: string, toolName?: string, readOnly = false): ToolContext {
  const account = env.GARMIN_ACCOUNT.getByName(props.userId);
  const garmin = new GarminClient(account, toolName, readOnly);
  let zone: Promise<string> | undefined;

  const timeZone = () =>
    (zone ??= (async () => {
      const key = `gmcp:tz:${props.userId}`;
      const cached = await env.OAUTH_KV.get(key);
      if (isValidTimeZone(cached)) return cached;
      let found = "UTC";
      try {
        const info = await garmin.get<{ timeZone?: unknown }>(
          "/userprofile-service/userprofile/personal-information/{displayName}",
        );
        if (isValidTimeZone(info?.timeZone)) found = info.timeZone;
      } catch {
        // Fall back to UTC; do not cache a guess.
        return found;
      }
      await env.OAUTH_KV.put(key, found, { expirationTtl: TZ_CACHE_SECONDS });
      return found;
    })());

  return {
    garmin,
    env,
    user: { userId: props.userId, profileId: props.profileId, displayName: props.displayName, fullName: props.fullName },
    timeZone,
    today: async () => todayIn(await timeZone()),
    moment: async (timestamp) => {
      const moment = resolveMoment(timestamp, await timeZone());
      if (!moment) throw new ToolInputError(`"${timestamp}" is not an ISO 8601 timestamp (expected e.g. 2026-12-01T07:30:00).`);
      return moment;
    },
    downloadLink: async (spec) => {
      const payload: DownloadTokenPayload = {
        exp: Math.floor(Date.now() / 1000) + DOWNLOAD_TTL_SECONDS,
        iat: Date.now(),
        uid: props.userId,
        path: spec.path,
        query: spec.query,
        filename: spec.filename,
        accept: spec.accept,
      };
      const token = await signToken(requireMasterSecret(env), "download", payload);
      return {
        download_url: `${origin}/dl/${token}`,
        filename: spec.filename,
        expires_in_seconds: DOWNLOAD_TTL_SECONDS,
        note: "Give this link to the user to download the file. It works without signing in and expires in 15 minutes.",
      };
    },
  };
}

function findTools(available: AnyTool[], query: string, toolset: Toolset | undefined, limit: number) {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const scored = available
    .filter((tool) => !toolset || tool.toolset === toolset)
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const haystack = `${name} ${tool.title} ${tool.description} ${tool.toolset}`.toLowerCase();
      let score = 0;
      for (const word of words) {
        if (name.includes(word)) score += 3;
        else if (haystack.includes(word)) score += 1;
      }
      return { tool, score };
    })
    .filter((entry) => words.length === 0 || entry.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

  return {
    total_matches: scored.length,
    tools: scored.slice(0, limit).map(({ tool }) => ({
      name: tool.name,
      toolset: tool.toolset,
      access: tool.access,
      description: tool.description,
      arguments: z.toJSONSchema(tool.schema, { io: "input" }),
    })),
    toolsets: TOOLSETS,
  };
}

function instructions(props: AuthProps, canWrite: boolean, listed: number, available: number, origin: string): string {
  const who = props.fullName ? `${props.fullName} (${props.displayName})` : props.displayName;
  return [
    `Garmin Connect data for ${who}.`,
    "Dates are YYYY-MM-DD in the user's own time zone; tools that take a single date default to the user's today.",
    "Distances are metres, durations seconds, speeds metres per second and weights grams unless a field name says otherwise.",
    canWrite
      ? "This connection may change Garmin data. Deleting anything requires confirm: true, which you must only send after the user has agreed to that specific deletion."
      : "This connection is read-only. Tools that change Garmin data are not available; the user can reconnect and allow changes to enable them.",
    listed < available
      ? `${listed} common tools are listed. ${available - listed} more are available: use find_tools to search them and call_tool to run one.`
      : "",
    `The user manages this connection at ${origin}/account.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(arguments)"}: ${issue.message}`)
    .join("; ");
}

function text(value: string): CallToolResult {
  return { content: [{ type: "text", text: value }] };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
