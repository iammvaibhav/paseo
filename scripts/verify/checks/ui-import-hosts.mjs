import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { declineArtifactsPlugin } from "../lib/artifacts-plugin.mjs";

// Export leaves out loopback addresses, which mean nothing on another device. These stand in for
// addresses on a private network; the browser sends all of them to this machine.
const LAPTOP = "10.99.0.1";
const LAPTOP_OTHER_ADDRESS = "10.99.0.2";
const SERVER = "10.99.0.3";
const SLEEPING = "10.99.0.4";

export const meta = {
  name: "ui-import-hosts",
  tier: "ui",
  hosts: 2,
  browserArgs: [
    `--host-resolver-rules=${[LAPTOP, LAPTOP_OTHER_ADDRESS, SERVER, SLEEPING]
      .map((address) => `MAP ${address} 127.0.0.1`)
      .join(",")}`,
  ],
  description:
    "Several hosts added at once from a pasted list, on a fresh start and in Settings: connected, wrong password, unreachable but kept, already saved. Export hands them to a second browser.",
};

const UI_TIMEOUT_MS = 20_000;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };

const state = {
  phone: null,
  desktop: null,
  /** Everything the apps wrote to their consoles. */
  console: [],
  sleepingPort: null,
  proxy: null,
  exported: "",
};

function at(ip, host) {
  return `${ip}:${host.port}`;
}

/** A browser that never ran Paseo. The e2e flag only keeps it from finding this machine's daemons. */
async function freshApp(ctx, viewport) {
  const context = await ctx.page
    .context()
    .browser()
    .newContext({
      viewport,
      ...(viewport === PHONE ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}),
    });
  await declineArtifactsPlugin(
    context,
    ctx.stack.hosts.map((host) => host.serverId),
  );
  await context.addInitScript(() => localStorage.setItem("@paseo:e2e", "1"));
  const page = await context.newPage();
  page.on("console", (message) => state.console.push(message.text()));
  await page.goto(ctx.host("commander").httpUrl, { waitUntil: "domcontentloaded" });
  await page.getByTestId("welcome-screen").waitFor({ timeout: UI_TIMEOUT_MS });
  return page;
}

async function shot(ctx, page, name) {
  // Sheets and dialogs fade in.
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(ctx.stack.proofDir, `${name}.png`) });
}

function stored(page) {
  return page.evaluate(() => ({
    hosts: JSON.parse(localStorage.getItem("@paseo:daemon-registry") ?? "[]"),
    waiting: JSON.parse(localStorage.getItem("@paseo:waiting-hosts") ?? "[]"),
  }));
}

async function expectRow(page, host, text) {
  await page.getByTestId(`import-host-${host}`).getByText(text).waitFor({ timeout: UI_TIMEOUT_MS });
}

async function addList(page, lines) {
  await page.getByTestId("import-hosts-input").fill(lines.join("\n"));
  await page.getByTestId("import-hosts-review").click();
  await page.getByTestId("import-hosts-add").click();
}

async function openHostSettings(page) {
  await page.goto(`${new URL(page.url()).origin}/settings/hosts`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("client-hosts-card").waitFor({ timeout: UI_TIMEOUT_MS });
}

/** Lets the page of the first daemon dial the second one, as each host of a fleet is set up. */
async function allowOrigin(host, origin) {
  const file = path.join(host.home, "config.json");
  const config = JSON.parse(await fsp.readFile(file, "utf8"));
  config.daemon = { ...config.daemon, cors: { allowedOrigins: [origin] } };
  await fsp.writeFile(file, JSON.stringify(config));
  await host.client.reloadDaemonConfig();
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The runner only photographs its own page when a step fails. */
function withFailureShot(step) {
  return {
    ...step,
    async run(ctx) {
      try {
        return await step.run(ctx);
      } catch (error) {
        for (const name of ["phone", "desktop"]) {
          if (state[name]) await shot(ctx, state[name], `failure-${name}`).catch(() => undefined);
        }
        throw error;
      }
    },
  };
}

const checkSteps = [
  {
    id: "first-start",
    label: "A fresh phone adds a list: connected, wrong password, unreachable",
    async run(ctx) {
      const [laptop, server] = [ctx.host("commander"), ctx.host("peer-b")];
      await allowOrigin(server, laptop.httpUrl);
      state.sleepingPort = await reservePort();
      const page = await freshApp(ctx, PHONE);
      state.phone = page;
      await shot(ctx, page, "phone-1-welcome");
      await page.getByTestId("welcome-import-hosts").click();
      await page
        .getByTestId("import-hosts-input")
        .fill(
          [
            `tcp://${at(LAPTOP, laptop)}?password=${ctx.password}#Laptop`,
            `Server: tcp://${at(SERVER, server)}?password=made-up-wrong`,
            `tcp://${SLEEPING}:${state.sleepingPort}?password=${ctx.password}#Sleeping`,
          ].join("\n"),
        );
      await shot(ctx, page, "phone-2-text");
      await page.getByTestId("import-hosts-review").click();
      const list = await page.getByTestId("import-hosts-list").innerText();
      ctx.expect(!list.includes(ctx.password) && !list.includes("made-up-wrong"), "shows a login");
      await shot(ctx, page, "phone-3-review");

      await page.getByTestId("import-hosts-add").click();
      await expectRow(page, at(LAPTOP, laptop), "Connected");
      await expectRow(page, at(SERVER, server), /Incorrect password/);
      await expectRow(page, `${SLEEPING}:${state.sleepingPort}`, /Not reachable now, saved anyway/);
      await page.getByTestId("import-hosts-done").waitFor({ timeout: UI_TIMEOUT_MS });
      await shot(ctx, page, "phone-4-results");

      const { hosts, waiting } = await stored(page);
      ctx.expect(hosts.length === 1 && hosts[0].label === "Laptop", "wrong registered host");
      ctx.expect(hosts[0].password === ctx.password, "missing login for password reconnection");
      ctx.expect(!JSON.stringify(hosts).includes("made-up-wrong"), "saved a refused login");
      ctx.expect(waiting.length === 1, `waiting: ${waiting.length}`);
      return "1 connected, 1 refused, 1 waiting";
    },
  },
  {
    id: "correct",
    label: "Correcting the refused line adds that host",
    async run(ctx) {
      const { phone: page } = state;
      const server = ctx.host("peer-b");
      await page.getByTestId("import-hosts-correct").click();
      const input = page.getByTestId("import-hosts-input");
      const text = await input.inputValue();
      ctx.expect(!text.includes("\n") && text.includes(SERVER), "more than the refused line");
      await input.fill(text.replace("made-up-wrong", ctx.password));
      await page.getByTestId("import-hosts-review").click();
      await page.getByTestId("import-hosts-add").click();
      await expectRow(page, at(SERVER, server), "Connected");
      await page.getByTestId("import-hosts-done").click();
      const { hosts } = await stored(page);
      ctx.expect(hosts.map(({ label }) => label).join() === "Laptop,Server", "wrong hosts");
      return "Laptop, Server";
    },
  },
  {
    id: "duplicate",
    label: "In Settings, a saved host under another address is updated, not doubled",
    async run(ctx) {
      const { phone: page } = state;
      const laptop = ctx.host("commander");
      await openHostSettings(page);
      await page.getByTestId(`waiting-host-${SLEEPING}:${state.sleepingPort}`).waitFor();
      await shot(ctx, page, "phone-5-settings");
      await page.getByTestId("client-hosts-import").click();
      await addList(page, [
        `tcp://${at(LAPTOP_OTHER_ADDRESS, laptop)}?password=${ctx.password}#Work laptop`,
      ]);
      await expectRow(page, at(LAPTOP_OTHER_ADDRESS, laptop), "Connected");
      await page.getByTestId("import-hosts-done").click();
      const { hosts } = await stored(page);
      ctx.expect(hosts.length === 2, `${hosts.length} hosts`);
      ctx.expect(hosts[0].label === "Work laptop", hosts[0].label);
      ctx.expect(hosts[0].connections.length === 2, `${hosts[0].connections.length} routes`);
      return "2 hosts, the first with 2 routes";
    },
  },
  {
    id: "waiting-connects",
    label: "The kept host is recognised and saved once it answers",
    async run(ctx) {
      const { phone: page } = state;
      const server = ctx.host("peer-b");
      state.proxy = net.createServer((socket) => {
        const upstream = net.connect(server.port, "127.0.0.1");
        socket.pipe(upstream).pipe(socket);
        socket.on("error", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
      });
      await new Promise((resolve) => state.proxy.listen(state.sleepingPort, "127.0.0.1", resolve));
      await page
        .getByTestId(`waiting-host-${SLEEPING}:${state.sleepingPort}`)
        .waitFor({ state: "detached", timeout: UI_TIMEOUT_MS });
      const { hosts, waiting } = await stored(page);
      ctx.expect(waiting.length === 0, "still waiting");
      // It is the second daemon behind another address.
      ctx.expect(
        hosts.length === 2 && hosts[1].connections.length === 2,
        "wrong merged route count",
      );
      ctx.expect(hosts[1].label === "Sleeping", hosts[1].label);
      return "connected and merged";
    },
  },
  {
    id: "export",
    label: "Export lists every host with a one-time login, as text and QR code",
    async run(ctx) {
      const { phone: page } = state;
      await page.getByTestId("client-hosts-export").click();
      await shot(ctx, page, "phone-6-export-warning");
      ctx.expect((await page.getByTestId("export-hosts-list").count()) === 0, "shown unasked");
      await page.getByTestId("export-hosts-show").click();
      await page.getByTestId("export-hosts-list").waitFor({ timeout: UI_TIMEOUT_MS });
      const list = await page.getByTestId("export-hosts-list").innerText();
      ctx.expect(list.split("Invite included").length === 3, list);
      await page.getByRole("img", { name: "Connection QR code" }).waitFor();
      await shot(ctx, page, "phone-7-export");
      await page.getByTestId("export-hosts-copy").click();
      await page.getByText("Copied", { exact: true }).waitFor();
      return list.replaceAll("\n", " ");
    },
  },
  {
    id: "import-export",
    label: "Another device pastes the list in Settings and signs in to every host",
    async run(ctx) {
      const page = await freshApp(ctx, DESKTOP);
      state.desktop = page;
      await shot(ctx, page, "desktop-1-welcome");
      await openHostSettings(page);
      await page.getByTestId("client-hosts-import").click();
      const input = page.getByTestId("import-hosts-input");
      await input.click();
      await page.keyboard.press("Control+V");
      state.exported = await input.inputValue();
      ctx.expect(state.exported.split("\n").length === 2, "the pasted text is not the list");
      ctx.expect(!state.exported.includes(ctx.password), "the list holds the password");
      await page.getByTestId("import-hosts-review").click();
      await page.getByTestId("import-hosts-add").click();
      await page.getByTestId("import-hosts-done").waitFor({ timeout: UI_TIMEOUT_MS });
      const results = await page.getByTestId("import-hosts-list").innerText();
      ctx.expect(results.split("Connected").length === 3, results);
      await shot(ctx, page, "desktop-2-results");
      await page.getByTestId("import-hosts-done").click();
      const { hosts } = await stored(page);
      ctx.expect(hosts.map(({ label }) => label).join() === "Work laptop,Sleeping", "wrong names");
      await shot(ctx, page, "desktop-3-settings");
      return "both hosts connected";
    },
  },
  {
    id: "unreadable-and-used",
    label: "An unreadable line is named by number and a used invite is refused",
    async run(ctx) {
      const { desktop: page } = state;
      await openHostSettings(page);
      await page.getByTestId("client-hosts-import").click();
      const input = page.getByTestId("import-hosts-input");
      await input.fill(`${state.exported}\nnonsense`);
      await page.getByTestId("import-hosts-review").click();
      await page.getByText("No host address in line 3").waitFor();
      await shot(ctx, page, "desktop-4-unreadable");
      await input.fill(state.exported);
      await page.getByTestId("import-hosts-review").click();
      await page.getByTestId("import-hosts-add").click();
      await page.getByTestId("import-hosts-done").waitFor({ timeout: UI_TIMEOUT_MS });
      const results = await page.getByTestId("import-hosts-list").innerText();
      ctx.expect(/invite/i.test(results) && !results.includes("Connected"), results);
      const { hosts } = await stored(page);
      ctx.expect(hosts.length === 2, `${hosts.length} hosts`);
      return results.replaceAll("\n", " ");
    },
  },
  {
    id: "no-leaks",
    label: "No login reached a console or a URL",
    async run(ctx) {
      const tokens = state.exported.match(/paseo_inv_[\w-]+/g) ?? [];
      ctx.expect(tokens.length === 2, `${tokens.length} invites`);
      const seen = [...state.console, state.phone.url(), state.desktop.url()].join("\n");
      const leaked = [ctx.password, "made-up-wrong", ...tokens].some((login) =>
        seen.includes(login),
      );
      ctx.expect(!leaked, "a login was logged");
      state.proxy.close();
      await state.phone.context().close();
      await state.desktop.context().close();
      return `${state.console.length} console lines`;
    },
  },
];

export const steps = checkSteps.map(withFailureShot);
