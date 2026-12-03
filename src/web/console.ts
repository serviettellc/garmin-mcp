import { serviceName, type AuthProps, type Env } from "../env";
import { executeTool } from "../mcp/server";
import { TOOLS_BY_NAME } from "../mcp/tools";
import { ALLOW_LABEL, catalogueJson, CONSOLE_STYLE, consoleBody } from "./console-page";
import { CONSOLE_SCRIPT } from "./console-script";
import { html, json, page, redirect } from "./html";
import { csrfToken, isSameOrigin, readSession, verifyCsrf } from "./session";

/**
 * The tool console: a signed-in user picks any tool, fills in its arguments and
 * runs it against their own Garmin account, without an MCP client in between.
 *
 * Runs go through `executeTool`, the same entry point as `call_tool`, so the
 * write and confirm rules are the ones an app meets. What an app gets from its
 * OAuth grant, the console gets from a checkbox the user ticks on each visit.
 */

/** The page's script sends the CSRF token here; a cross-site page cannot set it. */
const CSRF_HEADER = "X-CSRF-Token";

/** GET /console */
export async function consolePage(request: Request, env: Env): Promise<Response> {
  const service = serviceName(env);
  const session = await readSession(request, env);
  if (!session) return redirect("/link?return=%2Fconsole");

  const [status, csrf] = await Promise.all([env.GARMIN_ACCOUNT.getByName(session.uid).status(), csrfToken(env, session)]);
  if (status.state !== "ok" || !status.profile) {
    return page({
      service,
      title: "Tool console",
      eyebrow: "/console",
      nav: true,
      body: html`<h1>Tool console</h1>
        <p class="notice warn">
          ${status.state === "needs_relink"
            ? "Garmin no longer accepts the stored sign-in, so no tool can run. Link your account again."
            : "No Garmin account is linked, so there is nothing to run the tools against."}
        </p>
        <div class="stack"><a class="button primary block" href="/link?return=%2Fconsole">Link Garmin account</a></div>`,
    });
  }

  const { fullName, displayName } = status.profile;
  return page({
    service,
    title: "Tool console",
    eyebrow: "/console",
    nav: true,
    wide: true,
    style: CONSOLE_STYLE,
    body: consoleBody(csrf, fullName || displayName),
    script: CONSOLE_SCRIPT,
  });
}

/** What the page shows when a request is turned away or a tool was not run. */
const refuse = (text: string, status = 200) => json({ ok: false, text, ms: 0 }, status);

/** GET /console/tools.json */
export async function consoleTools(request: Request, env: Env): Promise<Response> {
  if (!(await readSession(request, env))) return refuse("You are signed out. Reload the page and sign in again.", 403);
  return new Response(catalogueJson(), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * POST /console/run : `{ tool, arguments, allow_write }` in, `{ ok, text, ms }` out.
 *
 * The session cookie alone is not enough: the request must come from our own
 * origin and carry the CSRF token in a header, which only this page's script
 * can read and send. Anything else is refused before a tool is looked up.
 */
export async function consoleRun(request: Request, env: Env, origin: string): Promise<Response> {
  if (!isSameOrigin(request)) return refuse("This request came from another site.", 403);
  const session = await readSession(request, env);
  if (!session) return refuse("You are signed out. Reload the page and sign in again.", 403);
  if (!(await verifyCsrf(env, session, request.headers.get(CSRF_HEADER)))) {
    return refuse("This page is out of date. Reload it and try again.", 403);
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return refuse("The request body must be a JSON object.", 400);
  }
  if (typeof body.tool !== "string") return refuse('The request needs a "tool" name.', 400);

  // executeTool refuses this too, but in words written for an app; say what to do on this page.
  const canWrite = body.allow_write === true;
  const tool = TOOLS_BY_NAME.get(body.tool);
  if (tool && tool.access !== "read" && !canWrite) {
    return refuse(`${tool.name} changes Garmin data and was not run. Tick "${ALLOW_LABEL}" and run it again.`);
  }

  const status = await env.GARMIN_ACCOUNT.getByName(session.uid).status();
  if (!status.profile) return refuse(`No Garmin account is linked. Open ${origin}/account and link it again.`);
  const props: AuthProps = {
    userId: session.uid,
    profileId: status.profile.profileId,
    displayName: status.profile.displayName,
    fullName: status.profile.fullName,
  };

  const started = Date.now();
  const result = await executeTool(env, props, origin, body.tool, body.arguments, { canWrite });
  const text = result.content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
  return json({ ok: result.isError !== true, text, ms: Date.now() - started });
}
