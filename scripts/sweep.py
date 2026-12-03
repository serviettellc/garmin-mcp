#!/usr/bin/env python3
"""Call every read-only tool once against a live account and record what came back.

  sweep.py <state-name> <out.json> [--only a,b,c] [--seed key=value ...]

Needs a connection made with live.py first. Arguments are filled in from the schemas:
dates default to the last week, ids are looked up from the account, and tools that
need an id the account does not have are reported as skipped. Nothing is changed.
"""

from __future__ import annotations

import datetime as dt
import json
import re
import sys
import time

import os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import live  # noqa: E402

SUFFIX = "?toolsets=all"
# Read-only as far as Garmin data goes, but they start something (an export job) or take free-form input.
SKIP = {"request_report", "query_garmin_graphql", "find_tools", "call_tool"}


def main() -> None:
    name, out_path = sys.argv[1], sys.argv[2]
    only = None
    seeds: dict[str, object] = {}
    args = sys.argv[3:]
    while args:
        flag = args.pop(0)
        if flag == "--only":
            only = set(args.pop(0).split(","))
        elif flag == "--seed":
            key, _, value = args.pop(0).partition("=")
            seeds[key] = int(value) if value.isdigit() else value

    state = live.State(name)
    status, listing = live.rpc(state, "tools/list", {}, SUFFIX)
    tools = [t for t in listing["result"]["tools"] if (t.get("annotations") or {}).get("readOnlyHint") and t["name"] not in SKIP]
    if only:
        tools = [t for t in tools if t["name"] in only]

    today = dt.date.today()
    yesterday = today - dt.timedelta(days=1)
    base = {
        "start_date": (today - dt.timedelta(days=7)).isoformat(),
        "end_date": yesterday.isoformat(),
        "date": yesterday.isoformat(),
        "year": yesterday.year,
        "month": yesterday.month,
        "query": "run",
        "keywords": "run",
    }

    def seed(tool: str, args: dict, pattern: str, key: str) -> None:
        if key in seeds:
            return
        ok, text = live.call(state, tool, args, SUFFIX)
        match = re.search(pattern, text)
        if ok and match:
            value = match.group(1)
            seeds[key] = int(value) if value.isdigit() else value
        print(f"seed {key}: {'found' if key in seeds else 'none'} ({'ok' if ok else text[:120]})", flush=True)

    if True:
        seed("get_activities", {"limit": 3}, r'"activityId":\s*(\d+)', "activity_id")
        seed("get_devices", {}, r'"deviceId":\s*(\d+)', "device_id")
        seed("get_gear", {}, r'"uuid":\s*"([0-9a-f]{32})"', "gear_uuid")
        seed("get_workouts", {"limit": 3}, r'"workoutId":\s*(\d+)', "workout_id")
        seed("get_courses", {}, r'"courseId":\s*(\d+)', "course_id")

    results = []
    blocked = 0
    for index, tool in enumerate(tools):
        schema = tool["inputSchema"]
        props = schema.get("properties") or {}
        call_args: dict[str, object] = {}
        missing = []
        for param in schema.get("required") or []:
            spec = props.get(param) or {}
            if param in seeds:
                call_args[param] = seeds[param]
            elif param in base:
                call_args[param] = base[param]
            elif spec.get("enum"):
                call_args[param] = spec["enum"][0]
            elif "default" in spec:
                continue
            else:
                missing.append(param)
        if missing:
            results.append({"tool": tool["name"], "status": "skipped", "detail": "needs " + ", ".join(missing)})
            continue
        started = time.time()
        try:
            ok, text = live.call(state, tool["name"], call_args, SUFFIX)
        except Exception as error:  # noqa: BLE001
            ok, text = False, f"client error: {error}"
        elapsed = round(time.time() - started, 2)
        results.append(
            {"tool": tool["name"], "status": "ok" if ok else "error", "args": call_args, "seconds": elapsed, "chars": len(text), "detail": text[:700]}
        )
        print(f"[{index + 1}/{len(tools)}] {tool['name']}: {'ok' if ok else 'ERROR'} {elapsed}s {len(text)}c", flush=True)
        if not ok and re.search(r"rate.?limit|too many|blocked|temporarily", text, re.I):
            blocked += 1
            if blocked >= 3:
                print("stopping: Garmin is limiting or blocking", flush=True)
                break
            time.sleep(20)
        else:
            blocked = 0
        time.sleep(0.35)
        json.dump({"seeds": seeds, "results": results}, open(out_path, "w"))

    json.dump({"seeds": seeds, "results": results}, open(out_path, "w"))
    counts: dict[str, int] = {}
    for row in results:
        counts[row["status"]] = counts.get(row["status"], 0) + 1
    print("DONE", counts, flush=True)


if __name__ == "__main__":
    main()
