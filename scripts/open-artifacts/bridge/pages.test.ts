import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildStandalonePage } from "../../../packages/protocol/src/page/standalone.ts";
import { withPagePadding } from "./page-padding.ts";
import { Pages, type ShownPage } from "./pages.ts";
import type { Paseo } from "./paseo.ts";
import type { Site } from "./site.ts";
import { BridgeStore } from "./store.ts";

let dir: string;
let store: BridgeStore;
let pages: Pages;
/** The site: artifact id to its index.html. */
let artifacts: Map<string, string>;
let lookup: () => void;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pages-"));
  store = new BridgeStore(dir);
  artifacts = new Map();
  lookup = () => {};
  const site = {
    listArtifacts: async () => [...artifacts.keys()].map((id) => ({ id })),
    callTool: async (_name: string, args: { url?: string; files?: Record<string, string> }) => {
      const id = args.url?.split("/").at(-1) ?? `art_${artifacts.size + 1}`;
      artifacts.set(id, args.files?.["index.html"] ?? "");
      return { url: `open-artifacts://artifact/${id}` };
    },
  } as unknown as Site;
  const paseo = {
    findAgent: async (id: string) => {
      lookup();
      return {
        id,
        title: "Planner",
        name: null,
        host: "dev",
        serverId: "srv",
        workspaceId: "wks_1",
      };
    },
  } as unknown as Paseo;
  pages = new Pages({ site, paseo, store });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true });
});

function shown(version: string, extra: Partial<ShownPage> = {}): ShownPage {
  return {
    agentId: "a1",
    name: "plan.html",
    title: "Plan",
    version,
    shownAt: `2026-12-2${version}T00:00:00Z`,
    html: `<p>version ${version}</p>`,
    ...extra,
  };
}

test("a saved page is an artifact of its agent", async () => {
  const saved = await pages.save(shown("1"));
  expect(artifacts.get(saved.artifactId)).toContain("<p>version 1</p>");
  expect(store.link(saved.artifactId)).toMatchObject({ agentId: "a1", workspaceId: "wks_1" });
  expect(await pages.saved("a1")).toEqual([saved]);
});

test("a page is saved when its agent cannot be looked up, and keeps the agent's id", async () => {
  lookup = () => {
    throw new Error("Paseo answered 502.");
  };
  const saved = await pages.save(shown("1"));
  expect(await pages.saved("a1")).toEqual([saved]);
  expect(store.waitingMakers()).toEqual(new Map([[saved.artifactId, "a1"]]));
});

test("saving again, even twice at once, makes no second artifact", async () => {
  await Promise.all([pages.save(shown("1")), pages.save(shown("1"))]);
  await pages.save(shown("1"));
  expect(artifacts.size).toBe(1);
});

test("a newer version replaces the content of the same artifact", async () => {
  const first = await pages.save(shown("1"));
  const second = await pages.save(shown("2"));
  expect(second).toMatchObject({ artifactId: first.artifactId, version: "2" });
  expect([...artifacts.values()]).toEqual([expect.stringContaining("<p>version 2</p>")]);
});

test("pages with the same name from two agents stay apart", async () => {
  await pages.save(shown("1"));
  await pages.save(shown("1", { agentId: "a2" }));
  expect(artifacts.size).toBe(2);
});

test("after he deletes the artifact, the page can be saved again", async () => {
  const first = await pages.save(shown("1"));
  artifacts.delete(first.artifactId);
  expect(await pages.saved("a1")).toEqual([]);
  await pages.save(shown("1"));
  expect(artifacts.size).toBe(1);
});

test("a page gets space around it, unless it brings its own or fills the window", () => {
  const added = (html: string) => {
    const page = buildStandalonePage(html);
    const saved = withPagePadding(page);
    expect(withPagePadding(saved)).toBe(saved);
    if (saved !== page)
      expect(saved).toMatch(/<style id="page-padding">.*<\/style><\/body><\/html>$/);
    return saved !== page;
  };
  const plain = [
    "<p>Hello</p>",
    "<style>*{padding:0}body{margin:0;color:red}body p{padding:4px}</style><p>Hello</p>",
    "<style>/* body{padding:9px} */@media print{body{padding:0}}.box{padding:8px;min-height:100vh}</style>",
    "<script>const css = '<style>body{padding:9px}</style>'</script>",
  ];
  const own = [
    "<style>body{padding:24px}</style>",
    "<style>p{color:red}html, body{margin:0;padding:0}</style>",
    "<style>@media (min-width:600px){body.wide{padding-inline:9px}}</style>",
    '<body style="padding:1rem">',
    '<body class="font-sans p-8">',
    "<style>.map{height:calc(100vh - 40px)}</style>",
    '<div style="width:100vw"></div>',
    "<style>html,body{height:100%}</style>",
  ];
  expect(plain.map(added)).toEqual(plain.map(() => true));
  expect(own.map(added)).toEqual(own.map(() => false));
});
