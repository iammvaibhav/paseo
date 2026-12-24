// Runs an open-artifacts site on this machine the way prod runs it: the site, the proxy that
// signs Vaibhav in (Caddy's job on prod), and the bridge. For development and checks.
//
//   node scripts/open-artifacts/dev-stack.mjs --source <built open-artifacts checkout> [--port 4977]
//        [--data <dir>] [--paseo-url http://127.0.0.1:<port>/mcp/fleet --paseo-token-file <file>]
//
// App: http://localhost:<port>. Artifact pages: http://<id>.content.localhost:<port>.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    source: { type: "string" },
    port: { type: "string", default: "4977" },
    data: { type: "string", default: "/tmp/open-artifacts-dev" },
    "paseo-url": { type: "string" },
    "paseo-token-file": { type: "string", default: "/dev/null" },
    "paseo-origins": { type: "string", default: "" },
  },
});
if (!values.source) throw new Error("--source is required");
const port = Number(values.port);
const sitePort = port + 1;
const bridgePort = port + 2;
const appOrigin = `http://localhost:${port}`;
const data = path.resolve(values.data);
mkdirSync(data, { recursive: true });

const secretsFile = path.join(data, "dev-secrets.json");
if (!existsSync(secretsFile)) {
  const secret = () => randomBytes(32).toString("base64url");
  const secrets = { signing: secret(), proxy: secret(), bridge: secret() };
  writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
}
const secrets = JSON.parse(readFileSync(secretsFile, "utf8"));

const run = (name, args, env, cwd) => {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.on("exit", (code) => {
    console.error(`${name} exited with ${code}`);
    process.exit(1);
  });
  return child;
};

const children = [
  run(
    "site",
    ["packages/host/src/node/main.ts", "serve"],
    {
      OA_APP_ORIGIN: appOrigin,
      OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`,
      OA_SIGNING_KEYS: secrets.signing,
      OA_PORT: String(sitePort),
      OA_DATA_DIR: path.join(data, "site"),
      OA_TRUST_PROXY: "1",
      OA_AUTH: "[]",
      OA_OWNERS: "vaibhav@localhost.test",
      OA_SIGNUP: "owners-only",
      OA_PUBLIC_ACCESS: "false",
      OA_GUESTS: "false",
      OA_SAMPLE: "off",
      OA_FRAME_ANCESTORS: values["paseo-origins"],
      OA_PAGE_CDN_ORIGINS:
        "https://cdn.jsdelivr.net,https://esm.sh,https://cdnjs.cloudflare.com,https://unpkg.com",
      OA_PLUGINS: JSON.stringify([
        {
          use: path.resolve(values.source, "examples/host-plugins/header-auth.mjs"),
          config: { secret: { env: "PROXY_SECRET" } },
        },
      ]),
      PROXY_SECRET: secrets.proxy,
      DO_NOT_TRACK: "1",
      OPEN_ARTIFACTS_STATISTICS: "off",
    },
    values.source,
  ),
];

const signedIn = {
  "x-forwarded-email": "vaibhav@localhost.test",
  "x-forwarded-user": "Vaibhav",
  "x-proxy-secret": secrets.proxy,
};

if (existsSync(path.join(import.meta.dirname, "bridge/main.ts"))) {
  children.push(
    run("bridge", [path.join(import.meta.dirname, "bridge/main.ts")], {
      BRIDGE_PORT: String(bridgePort),
      BRIDGE_DATA_DIR: path.join(data, "bridge"),
      BRIDGE_TOKEN: secrets.bridge,
      BRIDGE_ALLOWED_ORIGINS: values["paseo-origins"],
      SITE_ORIGIN: appOrigin,
      SITE_URL: `http://127.0.0.1:${sitePort}`,
      SITE_SIGN_IN_HEADERS: JSON.stringify(signedIn),
      PASEO_MCP_URL: values["paseo-url"] ?? "",
      PASEO_MCP_TOKEN_FILE: path.resolve(values["paseo-token-file"]),
    }),
  );
}

/** Caddy's part: /paseo/* goes to the bridge, everything else to the site, signed in. */
function target(req) {
  const isApp = req.headers.host === `localhost:${port}`;
  const toBridge = isApp && (req.url ?? "/").startsWith("/paseo/");
  const headers = { ...req.headers, "x-forwarded-host": req.headers.host };
  // Whatever the client sent under these names is not proof of anything.
  for (const name of Object.keys(signedIn)) delete headers[name];
  // Artifact pages have their own token in the address; only the app is signed in.
  if (isApp && !toBridge) Object.assign(headers, signedIn);
  return { port: toBridge ? bridgePort : sitePort, headers };
}

const proxy = http.createServer((req, res) => {
  const { port: to, headers } = target(req);
  const upstream = http.request(
    { host: "127.0.0.1", port: to, method: req.method, path: req.url, headers },
    (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    },
  );
  upstream.on("error", (error) => {
    if (!res.headersSent) res.writeHead(502);
    res.end(String(error.message));
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});
proxy.on("upgrade", (req, socket, head) => {
  const { port: to, headers } = target(req);
  const upstream = net.connect(to, "127.0.0.1", () => {
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  const drop = () => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", drop);
  socket.on("error", drop);
});
proxy.listen(port, "127.0.0.1", () => console.log(`open-artifacts dev stack: ${appOrigin}`));

const stop = () => {
  for (const child of children) child.kill("SIGTERM");
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
