const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const REQUEST_TIMEOUT_MS = 30_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;

/**
 * The local daemon's owner socket. Only this user can open it, so the daemon
 * asks for no password there. The path changes with the daemon, so it is read
 * for every connection.
 */
function readOwnerSocket(env = process.env) {
  const home = env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  const { ownerEndpoint } = JSON.parse(fs.readFileSync(path.join(home, "paseo.pid"), "utf8"));
  if (!ownerEndpoint) {
    throw new Error("the Paseo daemon on this host has no local socket");
  }
  return ownerEndpoint;
}

/** Sends one `doc_threads.*.request` and resolves with its response payload. */
function requestDocThreads(type, params, { ownerSocket = readOwnerSocket } = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ ...params, type, requestId: "vscode" });
    const request = http.request(
      {
        socketPath: ownerSocket(),
        path: "/api/doc-threads/rpc",
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(new Error(`the Paseo daemon answered ${response.statusCode}`));
            return;
          }
          const { payload } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (payload.error) {
            reject(new Error(payload.error));
            return;
          }
          resolve(payload);
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("the Paseo daemon did not answer")));
    request.on("error", reject);
    request.end(body);
  });
}

/**
 * Follows `doc_threads.changed` and reconnects for as long as the window lives.
 * `onConnected` also runs after every reconnect: changes in between were missed.
 */
function followDocThreads({ onConnected, onChanged, log, ownerSocket = readOwnerSocket }) {
  let request = null;
  let timer = null;
  let delay = RECONNECT_MIN_MS;
  let closed = false;
  let lastFailure = null;

  const retry = (reason) => {
    if (closed || timer) {
      return;
    }
    // A stopped or older daemon fails every attempt the same way; say it once.
    if (reason !== lastFailure) {
      log(`comments feed: ${reason}`);
      lastFailure = reason;
    }
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, delay);
    timer.unref?.();
    delay = Math.min(delay * 2, RECONNECT_MAX_MS);
  };
  const connect = () => {
    try {
      request = http.request({ socketPath: ownerSocket(), path: "/api/doc-threads/events" });
    } catch (error) {
      retry(String(error?.message ?? error));
      return;
    }
    request.on("error", (error) => retry(String(error?.message ?? error)));
    request.on("response", (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        retry(`the daemon answered ${response.statusCode}`);
        return;
      }
      delay = RECONNECT_MIN_MS;
      lastFailure = null;
      let pending = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        // Blank lines keep the connection alive.
        if (lines.some((line) => line.trim())) {
          onChanged();
        }
      });
      response.on("close", () => retry("disconnected"));
      onConnected();
    });
    request.end();
  };
  connect();
  return {
    dispose() {
      closed = true;
      clearTimeout(timer);
      request?.destroy();
    },
  };
}

module.exports = { followDocThreads, readOwnerSocket, requestDocThreads };
