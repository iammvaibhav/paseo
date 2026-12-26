#!/usr/bin/env python3
"""Puts the artifacts tools into Bifrost, for ToolHive only. Run on prod, in ~/open-artifacts:

    aside-vault exec xT7FrMlZjpfpPUh8 --account iammvaibhav@gmail.com \
      --env BU=username --env BP=password -- python3 bifrost.py check|add|grant|remove

check   changes nothing: shows what `add` would send, and that the bridge answers
add     backs up Bifrost's database, adds the server for ToolHive's key, lists the tools found
grant   repeats only the last step of `add`: ToolHive's key gets the tools
remove  takes the server out again

ToolHive lists a new server's tools only after `systemctl --user restart toolhive-vmcp`. That cut
every agent off from ToolHive for 8 seconds on 2026-12-25; a call made meanwhile answers 502.
"""
import base64
import json
import os
import pathlib
import sqlite3
import sys
import time
import urllib.request

NAME = "open_artifacts"
BRIDGE = "http://127.0.0.1:3014/paseo/mcp"
BIFROST = "http://127.0.0.1:8080"
HOME = pathlib.Path.home()


def request(method, url, body=None, authorization=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {"Authorization": authorization, "Content-Type": "application/json"}
    call = urllib.request.Request(url, method=method, data=data, headers=headers)
    with urllib.request.urlopen(call, timeout=120) as response:
        return json.loads(response.read() or b"{}")


def bifrost(method, path, body=None):
    login = base64.b64encode(f"{os.environ['BU']}:{os.environ['BP']}".encode()).decode()
    return request(method, BIFROST + path, body, f"Basic {login}")


def bridge_authorization():
    for line in (HOME / "open-artifacts/.env").read_text().splitlines():
        if line.startswith("BRIDGE_TOKEN="):
            return "Bearer " + line.split("=", 1)[1]
    raise SystemExit("BRIDGE_TOKEN is not in .env")


def existing():
    answer = bifrost("GET", "/api/mcp/clients")
    clients = answer.get("clients") or answer
    return next((c for c in clients if c["config"]["name"] == NAME), None)


def definition():
    keys = bifrost("GET", "/api/governance/virtual-keys")["virtual_keys"]
    toolhive = next(key["id"] for key in keys if key["name"] == "toolhive")
    return {
        "name": NAME,
        "connection_type": "http",
        "connection_string": {"value": BRIDGE, "type": "plain_text"},
        "auth_type": "headers",
        "headers": {"Authorization": {"value": bridge_authorization(), "type": "plain_text"}},
        "tools_to_execute": ["*"],
        "is_ping_available": True,
        "allow_by_default": False,
        "allow_on_all_virtual_keys": False,
        "vk_configs": [{"virtual_key_id": toolhive, "tools_to_execute": ["*"]}],
    }


def check():
    body = definition()
    listed = request(
        "POST",
        BRIDGE,
        {"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        body["headers"]["Authorization"]["value"],
    )
    body["headers"]["Authorization"]["value"] = "Bearer <hidden>"
    print("would add:", json.dumps(body, indent=1))
    print("the bridge offers:", [tool["name"] for tool in listed["result"]["tools"]])
    print("already in Bifrost:", existing() is not None)


def add():
    if existing():
        raise SystemExit(f"{NAME} is already in Bifrost")
    copy = HOME / f".bifrost/backups/config.db.before-{NAME}-{int(time.time())}"
    with sqlite3.connect(HOME / ".bifrost/config.db") as db, sqlite3.connect(copy) as to:
        db.backup(to)
    copy.chmod(0o600)
    print("backup:", copy)
    bifrost("POST", "/api/mcp/client", definition())
    grant()


def grant():
    """Bifrost ignores `vk_configs` when it creates a server and takes them on an update."""
    body = definition()
    bifrost("PUT", f"/api/mcp/client/{existing()['config']['client_id']}", body)
    time.sleep(3)
    added = existing()
    print("state:", added.get("state"), "tools:", [tool["name"] for tool in added.get("tools") or []])
    keys = {row["virtual_key_id"] for row in added.get("vk_configs") or []}
    if keys != {row["virtual_key_id"] for row in body["vk_configs"]}:
        raise SystemExit("ToolHive's key did not get the tools")
    print("granted to ToolHive's key only")


def remove():
    found = existing()
    if not found:
        raise SystemExit(f"{NAME} is not in Bifrost")
    bifrost("DELETE", f"/api/mcp/client/{found['config']['client_id']}")
    print("removed:", existing() is None)


{"check": check, "add": add, "grant": grant, "remove": remove}[sys.argv[1]]()
