#!/usr/bin/env python3
"""Drive a garmin-mcp server the way a browser plus an MCP client would. Stdlib only.

For checking a deployment against a real Garmin account from a terminal: it keeps a
browser session and an OAuth connection per <name> and calls tools over MCP.

State (cookies, OAuth tokens) lives in .live/state-<name>.json in the repository
(git-ignored, mode 600), or in $GMCP_LIVE_DIR. Treat those files like passwords.

  live.py <name> start <origin>          -> prints the pairing code
  live.py <name> claim <claim_url>       -> signs the "browser" in
  live.py <name> oauth [read|write]      -> registers a client, approves consent, stores tokens
  live.py <name> refresh                 -> uses the refresh token
  live.py <name> list [suffix]           -> tool names
  live.py <name> call <tool> [json-args] [suffix]
  live.py <name> approve <authorize-url> [read|write]   -> approve a real client's consent page, print its redirect
  live.py <name> form <path> [key=value ...]            -> post an account-page form (adds the CSRF token)
  live.py <name> get <path>              -> GET a page with the session cookie

Typical first run:
  CODE=$(scripts/live.py prod start https://your-host)
  uv run https://your-host/connect.py --code "$CODE"      # sign in to Garmin; prints a claim link
  scripts/live.py prod claim '<claim link>'
  scripts/live.py prod oauth write
  scripts/live.py prod call get_account_overview
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request

DIR = os.environ.get("GMCP_LIVE_DIR") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".live")
REDIRECT = "http://localhost:9999/cb"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


class State:
    def __init__(self, name: str):
        self.path = os.path.join(DIR, f"state-{name}.json")
        self.data = {"origin": "", "cookies": {}}
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as handle:
                self.data = json.load(handle)

    def save(self) -> None:
        os.makedirs(DIR, mode=0o700, exist_ok=True)
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(self.data, handle)


def http(state: State, method: str, path: str, *, form=None, body=None, headers=None, cookies=True):
    origin = state.data["origin"]
    url = path if path.startswith("http") else origin + path
    hdrs = {"User-Agent": "gmcp-live-test/1"}
    hdrs.update(headers or {})
    data = None
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        hdrs["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    if method == "POST":
        hdrs.setdefault("Origin", origin)
    if cookies and state.data["cookies"]:
        hdrs["Cookie"] = "; ".join(f"{k}={v}" for k, v in state.data["cookies"].items())
    request = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        response = OPENER.open(request, timeout=180)
    except urllib.error.HTTPError as error:
        response = error
    text = response.read().decode("utf-8", "replace")
    for cookie in response.headers.get_all("Set-Cookie") or []:
        pair = cookie.split(";")[0]
        name, _, value = pair.partition("=")
        if re.search(r"max-age=0", cookie, re.I) or value == "":
            state.data["cookies"].pop(name, None)
        else:
            state.data["cookies"][name] = value
    state.save()
    return response.status, response.headers, text


def cmd_start(state: State, origin: str) -> None:
    state.data = {"origin": origin.rstrip("/"), "cookies": {}}
    status, _, text = http(state, "GET", "/link?return=%2Faccount")
    match = re.search(r"--code ([A-Z0-9-]+)", text)
    if status != 200 or not match:
        sys.exit(f"no pairing code (HTTP {status}): {text[:300]}")
    print(match.group(1))


def cmd_claim(state: State, claim_url: str) -> None:
    token = urllib.parse.parse_qs(urllib.parse.urlparse(claim_url).query)["t"][0]
    status, _, text = http(state, "GET", claim_url)
    who = re.search(r"<strong>([^<]+)</strong>", text)
    print("claim page:", status, "|", who.group(1) if who else text[:200])
    status, headers, text = http(state, "POST", "/link/confirm", form={"t": token})
    print("confirm:", status, "->", headers.get("Location"), "| session cookie:", "__Host-gmcp-session" in state.data["cookies"])


def cmd_oauth(state: State, mode: str = "write") -> None:
    origin = state.data["origin"]
    status, _, text = http(
        state,
        "POST",
        "/oauth/register",
        body={
            "client_name": "Live test client",
            "redirect_uris": [REDIRECT],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
        },
        cookies=False,
    )
    if status != 201:
        sys.exit(f"register failed {status}: {text[:300]}")
    client_id = json.loads(text)["client_id"]
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    query = urllib.parse.urlencode(
        {
            "response_type": "code",
            "client_id": client_id,
            "redirect_uri": REDIRECT,
            "scope": "garmin:read garmin:write",
            "state": "st4te",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "resource": f"{origin}/mcp",
        }
    )
    status, headers, text = http(state, "GET", f"/authorize?{query}")
    if status != 200:
        sys.exit(f"authorize page {status} -> {headers.get('Location')}: {text[:200]}")
    handle = re.search(r'name="handle" value="([^"]+)"', text)
    if not handle:
        sys.exit("no consent handle on the page")
    form = {"handle": handle.group(1), "decision": "approve"}
    if mode == "write":
        form["allow_write"] = "on"
    status, headers, text = http(state, "POST", "/authorize", form=form)
    location = headers.get("Location") or ""
    code = urllib.parse.parse_qs(urllib.parse.urlparse(location).query).get("code", [""])[0]
    if status != 302 or not code:
        sys.exit(f"consent failed {status}: {text[:300]}")
    status, _, text = http(
        state,
        "POST",
        "/oauth/token",
        form={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": REDIRECT,
            "client_id": client_id,
            "code_verifier": verifier,
            "resource": f"{origin}/mcp",
        },
        cookies=False,
    )
    if status != 200:
        sys.exit(f"token failed {status}: {text[:300]}")
    tokens = json.loads(text)
    state.data[f"tokens_{mode}"] = {"client_id": client_id, **tokens}
    state.save()
    print("scope:", tokens.get("scope"), "| expires_in:", tokens.get("expires_in"), "| refresh token:", bool(tokens.get("refresh_token")))


def cmd_refresh(state: State, mode: str = "write") -> None:
    held = state.data[f"tokens_{mode}"]
    status, _, text = http(
        state,
        "POST",
        "/oauth/token",
        form={"grant_type": "refresh_token", "refresh_token": held["refresh_token"], "client_id": held["client_id"]},
        cookies=False,
    )
    if status != 200:
        sys.exit(f"refresh failed {status}: {text[:300]}")
    state.data[f"tokens_{mode}"] = {"client_id": held["client_id"], **json.loads(text)}
    state.save()
    print("refreshed; scope:", state.data[f"tokens_{mode}"].get("scope"))


RPC_ID = 0


def rpc(state: State, method: str, params: dict, suffix: str = "", mode: str = "write"):
    global RPC_ID
    RPC_ID += 1
    token = state.data[f"tokens_{mode}"]["access_token"]
    status, headers, text = http(
        state,
        "POST",
        f"/mcp{suffix}",
        body={"jsonrpc": "2.0", "id": RPC_ID, "method": method, "params": params},
        headers={"Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream"},
        cookies=False,
    )
    payload = text
    if "text/event-stream" in (headers.get("Content-Type") or ""):
        lines = [line[5:].strip() for line in text.split("\n") if line.startswith("data:")]
        payload = lines[-1] if lines else "{}"
    try:
        return status, json.loads(payload)
    except ValueError:
        return status, {"raw": text[:500]}


def call(state: State, tool: str, args: dict, suffix: str = "", mode: str = "write"):
    """Returns (ok, text). Tools not in the default listing go through call_tool."""
    status, response = rpc(state, "tools/call", {"name": tool, "arguments": args}, suffix, mode)
    if "error" in response and "not found" in json.dumps(response["error"]).lower():
        status, response = rpc(state, "tools/call", {"name": "call_tool", "arguments": {"name": tool, "arguments": args}}, suffix, mode)
    if "result" not in response:
        return False, f"HTTP {status} {json.dumps(response)[:400]}"
    result = response["result"]
    text = (result.get("content") or [{}])[0].get("text", "")
    return (not result.get("isError")), text


def main() -> None:
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    state = State(sys.argv[1])
    command, rest = sys.argv[2], sys.argv[3:]
    if command == "start":
        cmd_start(state, rest[0])
    elif command == "claim":
        cmd_claim(state, rest[0])
    elif command == "oauth":
        cmd_oauth(state, rest[0] if rest else "write")
    elif command == "refresh":
        cmd_refresh(state, rest[0] if rest else "write")
    elif command == "list":
        status, response = rpc(state, "tools/list", {}, rest[0] if rest else "")
        names = [tool["name"] for tool in response.get("result", {}).get("tools", [])]
        print(status, len(names), "tools")
        print(" ".join(names))
    elif command == "call":
        args = json.loads(rest[1]) if len(rest) > 1 else {}
        ok, text = call(state, rest[0], args, rest[2] if len(rest) > 2 else "")
        print("OK" if ok else "ERROR")
        print(text)
    elif command == "approve":
        # approve <authorize-url> [read|write]: what the user does on the consent page for a real client.
        parsed = urllib.parse.urlparse(rest[0])
        if f"{parsed.scheme}://{parsed.netloc}" != state.data["origin"]:
            sys.exit(f"authorize URL is for {parsed.netloc}, not {state.data['origin']}")
        status, headers, text = http(state, "GET", f"{parsed.path}?{parsed.query}")
        if status != 200:
            sys.exit(f"authorize page {status} -> {headers.get('Location')}: {text[:300]}")
        handle = re.search(r'name="handle" value="([^"]+)"', text)
        if not handle:
            sys.exit("no consent handle on the page")
        plain = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", re.sub(r"<style>.*?</style>", "", text, flags=re.S)))
        sys.stderr.write("consent page: " + plain[:700] + "\n")
        form = {"handle": handle.group(1), "decision": "approve"}
        if (rest[1] if len(rest) > 1 else "write") == "write":
            form["allow_write"] = "on"
        status, headers, text = http(state, "POST", "/authorize", form=form)
        if status != 302:
            sys.exit(f"consent failed {status}: {text[:300]}")
        print(headers.get("Location"))
    elif command == "form":
        # form <path> [key=value ...]: post a form from the account page with its CSRF token
        status, _, text = http(state, "GET", "/account")
        csrf = re.search(r'name="csrf" value="([^"]+)"', text)
        if not csrf:
            sys.exit(f"no csrf on /account (HTTP {status})")
        form = {"csrf": csrf.group(1)}
        for pair in rest[1:]:
            key, _, value = pair.partition("=")
            form[key] = value
        status, headers, text = http(state, "POST", rest[0], form=form)
        print(status, headers.get("Location") or "")
        body = re.sub(r"<style>.*?</style>", "", text, flags=re.S)
        body = re.sub(r"<[^>]+>", " ", body)
        print(re.sub(r"\s+", " ", body)[:1500])
    elif command == "get":
        status, headers, text = http(state, "GET", rest[0])
        print(status, headers.get("Location") or "")
        print(re.sub(r"<style>.*?</style>", "", text, flags=re.S)[:4000])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
