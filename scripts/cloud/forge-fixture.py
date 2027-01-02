#!/usr/bin/env python3
"""Read-only fake CLI for scripts/cloud/test-forge.sh, including a slow request."""
from pathlib import Path
from datetime import datetime, timedelta, timezone
import json
import os
import sys
import time

args = sys.argv[1:]
root = Path(__file__).resolve().parent.parent
with (root / "log").open("a") as log:
    print(" ".join(args), file=log)
assert args[0] == "api"
assert os.getcwd() == "/"
assert os.environ.get("GH_PROMPT_DISABLED") == "1"
assert os.environ.get("GLAB_SEND_TELEMETRY") == "false"
host = args[args.index("--hostname") + 1]
if host == "no-login.example":
    sys.exit("glab: 401 Unauthorized (HTTP 401) PRIVATE_never_display")
now = datetime.now(timezone.utc)
def date(hours):
    return (now - timedelta(hours=hours)).isoformat(timespec="seconds")

def send(data):
    print(json.dumps(data, ensure_ascii=False))
    sys.exit(0)

if host == "github.com":
    assert "graphql" in args and not any("mutation" in arg for arg in args)
    row = dict(number=185, title="Preserve focus after a workspace switch", state="OPEN",
               author={"login": "alex"}, updatedAt=date(2), labels={"nodes": [{"name": "ui"}]},
               assignees={"nodes": []}, totalCommentsCount=1,
               comments={"totalCount": 1, "pageInfo": {"hasPreviousPage": False}, "nodes": [
                   {"author": {"login": "sam"}, "createdAt": date(1), "body": "Confirmed on macOS and Linux."}
               ]},
               reviews={"pageInfo": {"hasPreviousPage": False}, "nodes": []},
               reviewThreads={"pageInfo": {"hasPreviousPage": False}, "nodes": []},
               headRefName="switch-focus",
               baseRefName="main", mergeable="MERGEABLE", isDraft=False, reviewDecision="APPROVED",
               mergeStateStatus="CLEAN", additions=16, deletions=4, changedFiles=2)
    rows = dict(nodes=[row], pageInfo={"hasNextPage": False, "endCursor": None})
    send({"data": {"repository": {"pullRequests": rows, "issues": rows,
                                  "pullRequest": dict(row, body="GitHub body"), "issue": dict(row, body="GitHub issue")}}})

assert host == "gitlab.com"
if "graphql" in args:
    assert "project=orbit/labs/terminal" in args
    iid = next(arg.split("=")[1] for arg in args if arg.startswith("iid="))
    field = "issue" if iid == "64" else "mergeRequest"
    assert any(field + "(iid:$iid)" in arg for arg in args)
    notes = [
        dict(author={"username": "kai"}, createdAt=date(3), body="The focus now returns to the previous pane. Please check the narrow window too.", system=False),
        dict(author={"username": "bot"}, createdAt=date(2), body="PRIVATE_system_note", system=True),
        dict(author={"username": "luna"}, createdAt=date(1), body="Verified on the 520 × 320 layout. **Ready to review.**", system=False),
    ]
    if field == "mergeRequest":
        notes[0].update(resolvable=True, resolved=True, position={"filePath": "src/view.ts", "newLine": 42, "oldLine": None})
    send({"data": {"project": {field: {"iid": iid, "notes": {"nodes": notes, "pageInfo": {"hasPreviousPage": False}}}}}})

assert args[args.index("--method") + 1] == "GET"
path = next(arg for arg in args if arg.startswith("projects/"))
assert path.startswith("projects/orbit%2Flabs%2Fterminal/")
issue = "/issues" in path
if path.endswith("/raw_diffs"):
    if (root / "remote").is_file():
        time.sleep(2)
    print("diff --git a/src/view.ts b/src/view.ts\nindex abc1234..def1234 100644\n--- a/src/view.ts\n+++ b/src/view.ts\n@@ -1,3 +1,4 @@\n function restore() {\n-  focus();\n+  resize();\n+  focusPrevious();\n }")
    sys.exit(0)

def issue_item(number, title, assigned):
    return dict(iid=number, title=title, state="opened", updated_at=date(6), user_notes_count=2,
                labels=["keyboard" if assigned else "bug"], author={"username": "mira"},
                assignees=[{"username": "kai"}] if assigned else [],
                description="## Steps to reproduce\n\n1. Focus the search input.\n2. Resize the window.\n3. Press Escape.\n\n![offline](https://assets.invalid/tracker.png)")

def review(number, title, status, author, branch):
    return dict(iid=number, title=title, state="opened", updated_at=date(4 + 185 - number), user_notes_count=2,
                detailed_merge_status=status, head_pipeline={"status": "success"}, changes_count="2", author={"username": author}, labels=["workspace", "macOS"],
                assignees=[{"username": "kai"}], source_branch=branch, target_branch="main",
                description="Keep the keyboard focus on the active pane when the sidebar changes size.\n\n## What changed\n\n- Restore the previous pane after a resize.\n- Preserve the **search query** when the drawer closes.\n- Keep `Escape` scoped to the active view.\n\n## Verification\n\nTested in both light and dark appearances, including the minimum window size.")

items = [
    issue_item(64, "Keyboard focus leaves search when resizing the window", True),
    issue_item(62, "Sidebar scroll position is lost on reconnect", False),
] if issue else [
    review(185, "Restore keyboard focus when the sidebar changes size", "mergeable", "mira", "workspace/restore-focus"),
    review(183, "Keep local and remote workspace histories separate", "conflict", "kai", "sessions/history"),
    review(179, "Display the active branch in compact tabs", "requested_changes", "luna", "feature/workspace/keep-the-currently-active-git-branch-visible-when-the-terminal-header-is-too-narrow-to-fit-every-tab"),
    review(176, "Add a command for switching review queues", "not_approved", "alex", "commands/queue"),
    review(172, "Improve scrolling in long Markdown documents", "not_approved", "mira", "markdown/scroll"),
]
if (root / "remote").is_file():
    items[0]["title"] = "Remote only: restore terminal focus"
if "state=merged" in args:
    send([dict(items[0], iid=188, state="merged")])
if path.split("/")[-1].isdigit():
    row = next(item for item in items if str(item["iid"]) == path.split("/")[-1])
    if row["iid"] == 183:
        time.sleep(0.65)
    send(row)
if "state=closed" in args:
    send([])
send(items)
