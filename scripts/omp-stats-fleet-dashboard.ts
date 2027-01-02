// The stock dashboard's Live indicator tracks its own SQLite connection, not
// the fleet. Keep the snapshot boundary visible outside the unmodified page.
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SyncMarker } from "./omp-stats-fleet.ts";

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fleet stats · Paseo</title>
<style>
:root{color-scheme:light dark;font:13px system-ui,sans-serif}
body{margin:0;height:100dvh;display:flex;flex-direction:column}
header{padding:12px 20px;border-bottom:1px solid #8885}
section,article{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
section strong{font-size:15px} button{font:inherit;margin-left:auto;cursor:pointer;padding:4px 12px}
article{gap:8px 26px}article:not(:empty){margin-top:8px} small{display:block;color:GrayText;font-size:12px}
.warn{color:light-dark(#984200,#ffbb72)}iframe{border:none;width:100%;flex:1}
</style></head><body>
<header><section><strong>Fleet stats</strong><span role="status" id="state">Collecting host snapshots…</span><button onclick="location.reload()">Refresh</button></section><article></article></header>
<script>
const state = document.querySelector('#state');
const time = value => value ? new Date(value).toLocaleString(undefined, {month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit'}) : 'never';
async function load() {
  const response = await fetch('/api/sync', {method:'POST', headers:{'X-Paseo-Fleet':'1'}});
  const {hosts, dashboard, error} = await response.json();
  let partial = false;
  for (const [name, host] of Object.entries(hosts)) {
    const item = document.createElement('div');
    const label = {'local-mac':'macbook',iammvaibhav:'dev',blrofc3:'work'}[name] || name;
    item.textContent = label + (host.error ? (host.syncedAt ? ' · failed, cached' : ' · unavailable') : '');
    if (host.error) { item.className = 'warn'; item.title = host.error; partial = true; }
    const info = document.createElement('small');
    info.textContent = 'Synced ' + time(host.syncedAt);
    const latest = document.createElement('small');
    latest.textContent = 'Last request ' + time(host.latestRequest);
    item.append(info,latest);
    document.querySelector('article').append(item);
  }
  if (!dashboard) throw new Error(error || 'No host refreshed. Check the fleet connection and retry.');
  state.className = partial ? 'warn' : '';
  state.textContent = (partial ? 'Partial snapshot' : 'Snapshot') + ' · Live below refers only to the local copy.';
  const frame = document.createElement('iframe');
  frame.title = 'omp stats'; frame.src = dashboard;
  document.body.append(frame);
}
load().catch(error => {state.className = 'warn'; state.textContent = 'Refresh failed: ' + error.message;});
</script></body></html>`;

// A POST is only an acknowledgement (202). Wait out any sync that started
// before the last host committed, then request and await our own recount.
export async function recount(url: string): Promise<void> {
  const signal = AbortSignal.timeout(180_000);
  async function waitForIdle() {
    for (;;) {
      const response = await fetch(`${url}/api/status`, { signal });
      if (!response.ok) throw new Error(`omp status: ${response.status}`);
      const { sync, indexingHours } = await response.json();
      if (sync.error) throw new Error(sync.error);
      if (sync.phase === "idle" && indexingHours === 0) return;
      await Bun.sleep(200);
    }
  }
  await waitForIdle();
  const response = await fetch(`${url}/api/sync`, { method: "POST", signal });
  if (!response.ok) throw new Error(`omp sync: ${response.status}`);
  await waitForIdle();
}

export async function serveFleetDashboard(
  port: number,
  profile: string,
  refresh: () => Promise<SyncMarker>,
) {
  // omp always calls the OS opener. Suppress that *child's* opener so only
  // Paseo opens a browser, never a second tab on the pre-refresh database.
  const bin = mkdtempSync(path.join(tmpdir(), "omp-fleet-browser-"));
  symlinkSync("/usr/bin/true", path.join(bin, process.platform === "darwin" ? "open" : "xdg-open"));
  process.on("exit", () => rmSync(bin, { force: true, recursive: true }));
  const child = Bun.spawn(["omp", "stats", "--host", "127.0.0.1", "-p", "0"], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OMP_PROFILE: profile },
    stdout: "pipe",
    stderr: "inherit",
  });
  child.exited.then((code) => process.exit(code));
  let output = "";
  const reader = child.stdout.getReader();
  let dashboard: string | undefined;
  while (!dashboard) {
    const { done, value } = await reader.read();
    if (done) throw new Error("omp exited before reporting its dashboard URL");
    output += new TextDecoder().decode(value);
    dashboard = output.match(/http:\/\/127\.0\.0\.1:\d+(?=\D)/)?.[0];
  }
  reader.releaseLock();
  const url = dashboard;
  async function collect() {
    const marker = await refresh();
    if (!marker.asOf) return marker;
    try {
      await recount(url);
      return { ...marker, dashboard: url };
    } catch (error) {
      return { ...marker, error: `Could not recount the snapshot: ${String(error)}` };
    }
  }
  let pending: Promise<SyncMarker & { dashboard?: string; error?: string }> | null = null;
  Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request, server) {
      if (request.headers.get("host") !== `127.0.0.1:${port}`)
        return new Response(null, { status: 403 });
      const route = new URL(request.url).pathname;
      if (route === "/health") return new Response("paseo-fleet-stats");
      if (route === "/")
        return new Response(PAGE, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Frame-Options": "DENY",
          },
        });
      if (
        route !== "/api/sync" ||
        request.method !== "POST" ||
        request.headers.get("X-Paseo-Fleet") !== "1"
      )
        return new Response(null, { status: 404 });
      server.timeout(request, 0);
      pending ??= collect().finally(() => {
        pending = null;
      });
      try {
        return Response.json(await pending);
      } catch (error) {
        return Response.json({ hosts: {}, error: String(error) }, { status: 500 });
      }
    },
  });
}
