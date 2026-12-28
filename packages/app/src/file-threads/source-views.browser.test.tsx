import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useMemo, useState } from "react";
import type { Root } from "react-dom/client";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createRegistriesRoot } from "@/core-actions/testing";
import { FileSourceView } from "@/file-panels/source/readonly/view.native";
import { ToastProvider } from "@/contexts/toast-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { EditorComments, EditorCommentsModel } from "./editor/index.web";
import type { LineRange } from "./lines";
import type { FileComments } from "./use-file-comments";
import type { FileThreads } from "./use-file-threads";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  container.style.cssText = "display:flex;width:390px;height:600px";
  document.body.append(container);
  root = createRegistriesRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const ANSWERED: DocThread = {
  id: "dth_1",
  agentId: "agent-1",
  agentTitle: "Pricing agent",
  path: "a.txt",
  anchor: { quote: "two", startLine: 2, endLine: 2 },
  placement: { startLine: 2, endLine: 2, outdated: false },
  messages: [
    { author: "user", body: "Why two?", ts: "2026-12-24T00:00:00.000Z" },
    { author: "agent", body: "It comes after one.", ts: "2026-12-24T00:01:00.000Z" },
  ],
  status: "open",
  delivery: { state: "idle" },
  createdAt: "2026-12-24T00:00:00.000Z",
  updatedAt: "2026-12-24T00:01:00.000Z",
};
const LOCATION = { path: "a.txt" };
const THEME = {} as React.ComponentProps<typeof FileSourceView>["theme"];

describe("the native source view", () => {
  it("opens a line's thread, or a new one that goes to the agent", async () => {
    const create = vi.fn(async () => ANSWERED);
    const model: FileThreads = {
      serverId: "host-1",
      threads: [ANSWERED],
      recipients: [{ agentId: "agent-1", title: "Pricing agent", provider: "omp", running: false }],
      create,
      reply: async () => true,
      setClosed: async () => true,
      summarize: async () => null,
      sendSummary: async () => true,
      sendAgain: async () => true,
      markRead: () => {},
    };
    function Screen() {
      const [composing, compose] = useState<LineRange | null>(null);
      const comments = useMemo<FileComments>(
        () => ({
          model,
          visible: [ANSWERED],
          composing,
          compose,
          composeOrContinue: compose,
          cancelCompose: () => compose(null),
          target: null,
          show: () => {},
        }),
        [composing],
      );
      return (
        <FileSourceView
          content={"one\ntwo\nthree"}
          filename="a.txt"
          location={LOCATION}
          navigationRevision={0}
          presentation="plain"
          theme={THEME}
          comments={comments}
        />
      );
    }
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ViewportProvider>
            <PortalProvider>
              <ToastProvider>
                <Screen />
              </ToastProvider>
            </PortalProvider>
          </ViewportProvider>
        </QueryClientProvider>,
      ),
    );
    await page.getByTestId("file-source-line-2").click();
    await expect.element(page.getByText("It comes after one.")).toBeVisible();
    await page
      .getByTestId("file-comment-sheet")
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect.element(page.getByText("It comes after one.")).not.toBeInTheDocument();

    await page.getByTestId("file-source-line-3").click();
    await page.getByTestId("thread-input").fill("And three?");
    await page.getByTestId("thread-send").click();
    expect(create).toHaveBeenCalledWith({
      agentId: "agent-1",
      range: { startLine: 3, endLine: 3 },
      body: "And three?",
      toFork: false,
    });
    await expect.element(page.getByTestId("file-comment-sheet")).not.toBeInTheDocument();
  });
});

describe("comments in the editor", () => {
  function openEditor(doc: string) {
    const model = new EditorCommentsModel();
    const view = new EditorView({
      parent: container,
      state: EditorState.create({ doc, extensions: [model.extension] }),
    });
    model.setEnabled(view, true);
    const lineAbove = () => model.nodeFor("a").previousElementSibling?.textContent;
    return { model, view, lineAbove };
  }

  it("keeps a comment under its line while the text above it changes", () => {
    const { model, view, lineAbove } = openEditor("one\ntwo\nthree");
    model.show(view, [{ key: "a", line: 2 }]);
    expect(lineAbove()).toBe("two");
    view.dispatch({ changes: { from: 0, insert: "zero\n" } });
    expect(lineAbove()).toBe("two");
    // The file was read again: the line number is what is left to go by.
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x\ny\nz\nw" } });
    expect(lineAbove()).toBe("z");
    view.destroy();
  });

  it("comments on the selected lines, or on the pressed line outside them", async () => {
    const { model, view } = openEditor("one\ntwo\nthree\nfour");
    const added: LineRange[] = [];
    model.onAdd = (range) => added.push(range);
    // "two" and "three", ending at the start of "four".
    view.dispatch({ selection: { anchor: 4, head: 14 } });
    for (const text of ["two", "four"]) {
      await page.getByText(text, { exact: true }).hover();
      await page.getByTestId("file-thread-add").click();
    }
    expect(added).toEqual([
      {
        startLine: 2,
        endLine: 3,
        selected: { text: "two\nthree\n", before: "one\n", after: "four" },
      },
      { startLine: 4, endLine: 4 },
    ]);
    view.destroy();
  });

  it("offers a thread on a selection, and folds one to its question", async () => {
    // React empties its container on its first render, which would take the editor out of it.
    act(() => root.render(null));
    const { model, view } = openEditor("one\ntwo\nthree\nfour");
    view.dom.style.flex = "1";
    const compose = vi.fn();
    const editor: React.ComponentProps<typeof EditorComments>["editor"] = { current: view };
    const comments: FileComments = {
      model: {
        serverId: "host-1",
        threads: [ANSWERED],
        recipients: [],
        create: async () => null,
        reply: async () => true,
        setClosed: async () => true,
        summarize: async () => null,
        sendSummary: async () => true,
        sendAgain: async () => true,
        markRead: () => {},
      },
      visible: [ANSWERED],
      composing: null,
      compose,
      composeOrContinue: compose,
      cancelCompose: () => {},
      target: null,
      show: () => {},
    };
    const Comments = () => React.createElement(EditorComments, { model, editor, comments });
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ViewportProvider>
            <PortalProvider>
              <ToastProvider>
                <Comments />
              </ToastProvider>
            </PortalProvider>
          </ViewportProvider>
        </QueryClientProvider>,
      ),
    );
    await page.getByTestId("thread-minimise").click();
    await expect.element(page.getByText("Why two?")).toBeVisible();
    await expect.element(page.getByText("· Answered")).toBeVisible();
    await expect.element(page.getByText("It comes after one.")).not.toBeInTheDocument();
    await page.getByTestId("file-thread-folded-dth_1").click();
    await expect.element(page.getByText("It comes after one.")).toBeVisible();

    view.focus();
    view.dispatch({ selection: { anchor: 8, head: 13 } });
    await page.getByTestId("file-thread-start").click();
    expect(compose).toHaveBeenCalledWith({
      startLine: 3,
      endLine: 3,
      selected: { text: "three", before: "one\ntwo\n", after: "\nfour" },
    });
    act(() => root.render(null));
    view.destroy();
  });
});
