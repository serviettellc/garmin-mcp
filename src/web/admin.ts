import { adminData, type AdminData, type AdminEvent, type AdminUser } from "../db/tracking";
import { serviceName, type Env } from "../env";
import { formatTime, html, page, type Raw } from "./html";
import { readSession } from "./session";

/** Whether this account id is one the operator listed in ADMIN_USER_IDS. */
export function isAdmin(env: Env, userId: string): boolean {
  return (env.ADMIN_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(userId);
}

const STYLE = `
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:0;margin:0 0 14px;border-left:1px solid var(--line);border-top:1px solid var(--line)}
.stat{border-right:1px solid var(--line);border-bottom:1px solid var(--line);background:var(--panel);padding:18px 20px}
.stat b{display:block;font-size:2.2rem;font-weight:500;letter-spacing:-.04em;line-height:1.1}
.stat span{font:400 .75rem/1.4 var(--mono);color:var(--muted)}
.scroll{overflow-x:auto;margin:0 0 14px}
.scroll table{margin:0;white-space:nowrap}
.scroll td.long{max-width:15rem;overflow:hidden;text-overflow:ellipsis}
.num{text-align:right;font-variant-numeric:tabular-nums}
`;

const number = (value: number) => value.toLocaleString("en-US");
// The page says once that times are UTC; repeating it in every cell only widens the tables.
const time = (ms: number | null) => formatTime(ms).replace(" UTC", "");

const STATUS: Record<string, string> = { active: "Active", needs_relink: "Needs re-link" };

const EVENT: Record<string, string> = {
  linked: "Linked",
  relinked: "Linked again",
  app_connected: "App connected",
  app_revoked: "App removed",
  needs_relink: "Needs re-link",
  disconnected: "Disconnected and deleted",
};

/**
 * GET /admin : the operator's read-only view of who uses the service.
 *
 * Resolves to null for anyone who is not a signed-in admin. The router then
 * carries on as if this route did not exist, so the answer is the same 404 an
 * unknown path gets and nothing reveals that there is a page here.
 */
export async function adminPage(request: Request, env: Env): Promise<Response | null> {
  const session = await readSession(request, env);
  if (!session || !isAdmin(env, session.uid)) return null;

  let data: AdminData | null = null;
  let problem = "";
  try {
    data = await adminData(env, Number(new URL(request.url).searchParams.get("page") ?? "1"));
    if (!data) problem = "No database is configured (the DB binding is missing), so nothing is being recorded.";
  } catch (error) {
    console.error("admin: database read failed", error instanceof Error ? error.message : String(error));
    problem = `The database could not be read. Have the migrations been applied? (${error instanceof Error ? error.message : String(error)})`;
  }

  return page({
    service: serviceName(env),
    title: "Admin",
    eyebrow: "/admin",
    nav: true,
    wide: true,
    style: STYLE,
    body: html`<h1>Admin</h1>
      ${data ? report(data) : html`<p class="notice">${problem}</p>`}`,
  });
}

function report(data: AdminData): Raw {
  const { totals } = data;
  return html`<div class="stats">
      ${stat(totals.users, "Users")} ${stat(totals.activeUsers, "Active, last 7 days")}
      ${stat(totals.needsRelink, "Need to link again")} ${stat(totals.callsToday, "Tool calls today")}
      ${stat(totals.callsWeek, "Tool calls, last 7 days")} ${stat(totals.writesWeek, "Write calls, last 7 days")}
    </div>

    <h2>Users</h2>
    ${data.users.length === 0
      ? html`<p class="muted">${data.page > 1 ? "No users on this page." : "Nobody has linked a Garmin account yet."}</p>`
      : html`<div class="scroll">
          <table>
            <tr>
              <th>Name</th>
              <th>Account id</th>
              <th>Status</th>
              <th>Linked</th>
              <th>Last seen</th>
              <th class="num">Calls, 7 days</th>
              <th class="num">Calls, all time</th>
            </tr>
            ${data.users.map(userRow)}
          </table>
        </div>`}
    ${data.pages > 1 || data.page > 1 ? paging(data.page, data.pages) : ""}

    <h2>Recent events</h2>
    ${data.events.length === 0
      ? html`<p class="muted">Nothing has happened yet.</p>`
      : html`<div class="scroll">
          <table>
            <tr>
              <th>When</th>
              <th>User</th>
              <th>Event</th>
              <th>Detail</th>
            </tr>
            ${data.events.map(eventRow)}
          </table>
        </div>`}`;
}

function paging(current: number, last: number): Raw {
  const newer = current > 1 ? html`<a href="/admin?page=${current - 1}">Newer</a> · ` : "";
  const older = current < last ? html` · <a href="/admin?page=${current + 1}">Older</a>` : "";
  return html`<p class="small muted">${newer}Page ${current} of ${last}${older}</p>`;
}

function stat(value: number, label: string): Raw {
  return html`<div class="stat"><b>${number(value)}</b><span>${label}</span></div>`;
}

// Long cells are cut short so the columns after them stay in reach on a phone; the full text is in the tooltip.
function userRow(user: AdminUser): Raw {
  const name = user.fullName || user.displayName;
  return html`<tr>
    <td class="long" title="${name}">${name}</td>
    <td>${user.userId}</td>
    <td>${STATUS[user.status] ?? user.status}</td>
    <td>${time(user.linkedAt)}</td>
    <td>${time(user.lastSeenAt)}</td>
    <td class="num">${number(user.callsWeek)}</td>
    <td class="num">${number(user.callsTotal)}</td>
  </tr>`;
}

function eventRow(event: AdminEvent): Raw {
  const who = event.userId ? (event.name ? `${event.name} (${event.userId})` : event.userId) : "—";
  const detail = describeDetail(event.detail);
  return html`<tr>
    <td>${time(event.createdAt)}</td>
    <td class="long" title="${who}">${who}</td>
    <td>${EVENT[event.type] ?? event.type}</td>
    <td class="long" title="${detail}">${detail}</td>
  </tr>`;
}

/** Event details are small JSON objects; anything else is shown as stored. */
function describeDetail(detail: string): string {
  if (!detail) return "";
  try {
    const parsed: unknown = JSON.parse(detail);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return detail;
    const { client, write, ...rest } = parsed as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof client === "string") parts.push(client);
    if (typeof write === "boolean") parts.push(write ? "read and change" : "read only");
    for (const [key, value] of Object.entries(rest)) parts.push(`${key}: ${String(value)}`);
    return parts.join(" · ");
  } catch {
    return detail;
  }
}
