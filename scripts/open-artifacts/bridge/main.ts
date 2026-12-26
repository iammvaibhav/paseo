import { readFileSync } from "node:fs";
import { linkWaiting } from "./maker.ts";
import { Pages } from "./pages.ts";
import { PaseoFleet } from "./paseo.ts";
import { Questions } from "./questions.ts";
import { Relay } from "./relay.ts";
import { createBridgeServer } from "./server.ts";
import { Site } from "./site.ts";
import { SiteLink } from "./site-link.ts";
import { sseData } from "./sse.ts";
import { BridgeStore } from "./store.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const origin = required("SITE_ORIGIN");
const token = required("BRIDGE_TOKEN");
if (token.length < 32) throw new Error("BRIDGE_TOKEN must be at least 32 characters");

const store = new BridgeStore(required("BRIDGE_DATA_DIR"));
const site = new Site({
  url: required("SITE_URL"),
  origin,
  signInHeaders: JSON.parse(required("SITE_SIGN_IN_HEADERS")) as Record<string, string>,
  tokens: store,
});
const link = new SiteLink(site);
const paseo = new PaseoFleet({
  url: required("PASEO_MCP_URL"),
  token: readFileSync(required("PASEO_MCP_TOKEN_FILE"), "utf8").trim(),
});
const questions = new Questions({ site, link, paseo, store, origin });
const relay = new Relay({
  site,
  link,
  paseo,
  store,
  onReply: (threadId) => questions.noteReply(threadId),
});
const server = createBridgeServer({
  site,
  paseo,
  store,
  relay,
  pages: new Pages({ site, paseo, store }),
  origin,
  token,
  allowedOrigins: (process.env.BRIDGE_ALLOWED_ORIGINS ?? "").split(",").filter(Boolean),
});

const LINK_AGAIN_MS = 5 * 60_000;
const stopping = new AbortController();

/** Passes the site's change events on to open apps. */
async function announceChanges(): Promise<void> {
  while (!stopping.signal.aborted) {
    try {
      const response = await site.events(stopping.signal);
      if (!response.ok || !response.body) throw new Error(`events answered ${response.status}`);
      server.announce();
      for await (const _event of sseData(response.body)) server.announce();
    } catch (error) {
      if (stopping.signal.aborted) return;
      console.error(`site events: ${String(error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
}

async function linkAgain(): Promise<void> {
  while (!stopping.signal.aborted) {
    if (await linkWaiting({ paseo, store })) server.announce();
    await new Promise((resolve) => setTimeout(resolve, LINK_AGAIN_MS));
  }
}

const port = Number(process.env.BRIDGE_PORT ?? "4901");
server.http.listen(port, process.env.BRIDGE_BIND ?? "127.0.0.1", () =>
  console.log(`bridge for ${origin} on port ${port}`),
);
void announceChanges();
void linkAgain();
void link.follow((event) => {
  questions.handle(event).catch((error) => console.error(`event ${event.id}: ${String(error)}`));
}, stopping.signal);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopping.abort();
    server.http.closeAllConnections();
    server.http.close(() => process.exit(0));
  });
}
