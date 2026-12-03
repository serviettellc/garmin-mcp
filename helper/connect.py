#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = ["garminconnect>=0.3.21,<0.4"]
# ///
"""Link your Garmin account to a Garmin MCP server.

What this does, in order:

  1. Asks for your Garmin email, password and (if you use it) verification code.
  2. Signs in to Garmin directly from this machine, using the open-source
     python-garminconnect library. Garmin only accepts sign-ins from personal
     devices, which is why this runs here and not on the server.
  3. Sends the resulting access tokens, plus the one-time pairing code from the
     web page, to the server over HTTPS.

What it does not do: your email and password are sent only to Garmin, never to
the server, and nothing is written to disk.

Usage:
    uv run https://<server>/connect.py --code XXXX-XXXX-XXXX-XXXX-XXXX-XXXX
    python3 connect.py --server https://<server> --code XXXX-...   (after `pip install garminconnect`)
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import sys
import urllib.error
import urllib.request
import webbrowser

# Filled in by the server when it serves this file; override with --server.
DEFAULT_SERVER = "__SERVER__"


def fail(message: str, code: int = 1) -> "None":
    print(f"\nError: {message}", file=sys.stderr)
    raise SystemExit(code)


def checked_server(value: str) -> str:
    server = value.strip().rstrip("/")
    if server.startswith("https://"):
        return server
    # Plain http is only acceptable for a server on this same machine (local development).
    if re.match(r"^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$", server):
        return server
    fail("--server must be an https:// address. Tokens are never sent over plain http.")
    return server


def main() -> None:
    parser = argparse.ArgumentParser(description="Link your Garmin account to a Garmin MCP server.")
    parser.add_argument("--code", required=True, help="pairing code shown on the server's link page")
    parser.add_argument("--server", default=DEFAULT_SERVER, help="server address; only needed for a copy of this script that did not come from the server")
    parser.add_argument("--email", help="Garmin account email (asked for if omitted)")
    parser.add_argument("--cn", action="store_true", help="use Garmin's China region (garmin.cn)")
    args = parser.parse_args()

    if args.server.startswith("__"):
        fail("No server address. Pass --server https://<your server>.")
    server = checked_server(args.server)
    # A copy served by a server only ever talks to that server. Otherwise a command
    # someone pasted to you could fetch this script from the real site and still send
    # your Garmin tokens somewhere else.
    if not DEFAULT_SERVER.startswith("__") and server != checked_server(DEFAULT_SERVER):
        fail(f"This copy of the helper belongs to {DEFAULT_SERVER} and will not send tokens anywhere else.")
    code = re.sub(r"[^A-Za-z0-9]", "", args.code).upper()
    if len(code) < 16:
        fail("That pairing code looks incomplete. Copy the whole command from the link page.")

    try:
        from garminconnect import (
            Garmin,
            GarminConnectAuthenticationError,
            GarminConnectConnectionError,
            GarminConnectTooManyRequestsError,
        )
    except ImportError:
        fail("The 'garminconnect' package is missing. Run this with `uv run`, or `pip install garminconnect` first.")
        return

    print(f"Linking a Garmin account to {server}")
    print("Your email and password go to Garmin only. The server receives access tokens, not your password.\n")

    # The pairing code decides WHICH browser gets access. If someone else handed you this
    # command, the code is theirs, and finishing would give them your Garmin account.
    print("Only continue if you opened the link page yourself, in your own browser, and copied")
    print("this command from it. If someone sent you this command, stop: it would give THEM")
    print("access to your Garmin account.\n")
    if input("Did you copy this command from the page yourself? [y/N] ").strip().lower() not in ("y", "yes"):
        fail("Stopped. Nothing was sent anywhere.")

    email = args.email or input("Garmin email: ").strip()
    password = getpass.getpass("Garmin password (hidden): ")
    if not email or not password:
        fail("Email and password are both required.")

    # Never reuse or write a local token store: the server must be the only holder of
    # these tokens, because Garmin's refresh tokens rotate and a second copy would break.
    os.environ.pop("GARMINTOKENS", None)

    garmin = Garmin(
        email=email,
        password=password,
        is_cn=args.cn,
        prompt_mfa=lambda: input("Verification code from Garmin (email or authenticator): ").strip(),
    )

    print("\nSigning in to Garmin. This can take up to a minute…")
    try:
        garmin.login()
    except GarminConnectTooManyRequestsError:
        fail("Garmin is rate-limiting sign-ins from this network. Wait 30 minutes before trying again; retrying sooner makes it worse.")
    except GarminConnectAuthenticationError as error:
        fail(f"Garmin rejected the sign-in: {error}")
    except GarminConnectConnectionError as error:
        fail(f"Could not reach Garmin: {error}")
    finally:
        password = ""

    tokens = json.loads(garmin.client.dumps())
    if not tokens.get("di_token") or not tokens.get("di_refresh_token"):
        fail("Signed in, but Garmin did not issue app tokens. Update the helper (`uv cache clean garminconnect`) and try again.")

    body = json.dumps(
        {"code": code, "tokens": tokens, "domain": "garmin.cn" if args.cn else "garmin.com"}
    ).encode("utf-8")
    request = urllib.request.Request(
        f"{server}/api/link/complete",
        data=body,
        method="POST",
        headers={"Content-Type": "application/json", "User-Agent": "garmin-mcp-connect/1"},
    )
    print(f"Signed in as {garmin.get_full_name() or garmin.display_name}. Sending tokens to {server}…")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read().decode("utf-8")).get("message", "")
        except Exception:
            detail = ""
        fail(f"The server refused the link (HTTP {error.code}). {detail}".strip())
        return
    except urllib.error.URLError as error:
        fail(f"Could not reach {server}: {error.reason}")
        return

    name = result.get("full_name") or result.get("display_name") or "your Garmin account"
    claim_url = result.get("claim_url") or ""
    if not claim_url.startswith(server + "/"):
        fail("The server did not return a link to finish with. Update the server and try again.")
    print(f"\n{name} is linked. One step left: confirm it in your browser.")
    print("Opening the confirmation page. If no window opens, open this link yourself:\n")
    print(f"  {claim_url}\n")
    print("This link signs a browser in to your Garmin data. Do not send it to anyone.")
    try:
        webbrowser.open(claim_url)
    except Exception:
        pass


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nCancelled.", file=sys.stderr)
        raise SystemExit(130)
