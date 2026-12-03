import { z } from "zod";
import { tool, ToolInputError, type AnyTool } from "../define";

/**
 * Escape hatches for Garmin Connect endpoints that have no dedicated tool.
 * The caller chooses the target, so none of them can be shown to be harmless:
 * all of them need a connection that may change data, and deletion still needs
 * confirmation. The GraphQL reader is the exception, because it can refuse
 * every mutation.
 */

const pathField = z
  .string()
  .min(2)
  .max(600)
  .regex(/^\/[A-Za-z0-9._~\-/{}:,@+=]*$/, "Must be a path starting with / and no query string")
  .describe(
    "Garmin Connect API path, e.g. /wellness-service/wellness/dailySleepData/{displayName}. {displayName} and {profileId} are filled in for the signed-in user. Put query parameters in `query`, not here.",
  );

const queryField = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe("Query string parameters");

// Endpoints that mint, exchange or reveal credentials. Their responses must never reach a model.
const CREDENTIAL_PATH = /oauth|sso|token|password|credential|signin|sign-in|login/i;

/**
 * The path is checked in exactly the form Garmin will see. Percent-escapes, empty
 * segments and dot segments are refused outright, because each of them would let
 * a path read one way here and another way once the URL is normalised.
 */
function checkPath(path: string): string {
  if (path.includes("%") || path.includes("//") || path.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new ToolInputError("Write the path plainly: no percent-escapes, no empty segments and no . or .. segments.");
  }
  if (CREDENTIAL_PATH.test(path)) {
    throw new ToolInputError("That path belongs to Garmin's sign-in and token services, which are not available through this tool.");
  }
  return path;
}

export const advancedTools: AnyTool[] = [
  tool({
    name: "garmin_api_get",
    title: "Raw Garmin API read",
    description:
      "GET any Garmin Connect API path and return its JSON. Use only when no dedicated tool covers what you need; prefer find_tools first. Needs a connection that is allowed to change data, because a few Garmin GET endpoints have side effects and an arbitrary path cannot be proven harmless.",
    toolset: "advanced",
    // Not "read": this is the one reader whose target is chosen by the caller.
    access: "write",
    input: { path: pathField, query: queryField },
    async run(a, { garmin }) {
      // Logged like a change: nobody has checked what this path does.
      return garmin.get(checkPath(a.path), a.query, { audit: true });
    },
  }),

  tool({
    name: "garmin_api_write",
    title: "Raw Garmin API change",
    description:
      "POST or PUT to any Garmin Connect API path with a JSON body. This changes the user's Garmin data. Use only when no dedicated tool covers the change, and only with a payload you know the endpoint accepts.",
    toolset: "advanced",
    access: "write",
    input: {
      method: z.enum(["POST", "PUT"]).describe("HTTP method"),
      path: pathField,
      query: queryField,
      body: z.unknown().optional().describe("JSON body to send"),
    },
    async run(a, { garmin }) {
      const path = checkPath(a.path);
      return a.method === "POST" ? garmin.post(path, a.body, { query: a.query }) : garmin.put(path, a.body, { query: a.query });
    },
  }),

  tool({
    name: "garmin_api_delete",
    title: "Raw Garmin API delete",
    description:
      "Send DELETE to any Garmin Connect API path. This permanently removes data. Use only when no dedicated delete tool exists.",
    toolset: "advanced",
    access: "delete",
    input: { path: pathField, query: queryField },
    async run(a, { garmin }) {
      const result = await garmin.delete(checkPath(a.path), { query: a.query });
      return result ?? { ok: true, message: `Deleted ${a.path}.` };
    },
  }),

  tool({
    name: "query_garmin_graphql",
    title: "Garmin GraphQL query",
    description:
      "Run a read-only GraphQL query against Garmin Connect's GraphQL gateway. For advanced use when you already know the query; mutations are refused.",
    toolset: "advanced",
    access: "read",
    input: {
      query: z.string().min(2).max(20_000).describe("GraphQL query text"),
      variables: z.record(z.string(), z.unknown()).optional().describe("GraphQL variables"),
    },
    async run(a, { garmin }) {
      // GraphQL cannot start a mutation without this keyword, so refusing the word
      // anywhere (even inside a string or comment) is crude but complete.
      if (/\b(mutation|subscription)\b/i.test(a.query)) {
        throw new ToolInputError("Only GraphQL queries are allowed here, and the text may not contain the words mutation or subscription. Use a dedicated tool to change data.");
      }
      return garmin.post(
        "/graphql-gateway/graphql",
        { query: a.query, ...(a.variables ? { variables: a.variables } : {}) },
        { safeRead: true },
      );
    },
  }),
];
