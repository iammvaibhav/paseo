import { describe, expect, test } from "vitest";

import { OmpHarness } from "./test-utils/omp-harness.js";

const OTHER = "Other (type your own)";
const DONE = "✔ Done selecting";

const COLOR_FORM = `<form>
  <fieldset>
    <legend>Which color?</legend>
    <label><input type="radio" name="color" value="red" checked> Red</label>
    <label><input type="radio" name="color" value="blue"> Blue</label>
  </fieldset>
</form>`;

const FRUIT_FORM = `<form>
  <p>Which fruits?</p>
  <label><input type="checkbox" name="fruits" value="apple" checked> Apple</label>
  <label><input type="checkbox" name="fruits" value="banana"> Banana</label>
  <label><input type="checkbox" name="fruits" value="cherry"> Cherry</label>
</form>`;

const FRUIT_ROWS = ["Apple", "Banana", "Cherry", OTHER, DONE];

function startAsk(omp: OmpHarness, html: string): void {
  omp.emit({ type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask", args: { html } });
}

function select(omp: OmpHarness, id: string, title: string, options: string[]): void {
  omp.emit({ type: "extension_ui_request", id, method: "select", title, options });
}

function input(omp: OmpHarness, id: string, title: string, placeholder?: string): void {
  omp.emit({ type: "extension_ui_request", id, method: "input", title, placeholder });
}

function editor(omp: OmpHarness, id: string, title: string, prefill: string): void {
  omp.emit({ type: "extension_ui_request", id, method: "editor", title, prefill });
}

async function answer(omp: OmpHarness, id: string, response: string): Promise<void> {
  await omp.respondToPermission(id, {
    behavior: "allow",
    updatedInput: { answers: { Response: response } },
  });
}

function question(omp: OmpHarness) {
  return omp.pendingPermissions()[0]?.input?.questions?.[0];
}

describe("OMP ask RPC UI", () => {
  test("asks a radio group as one question and marks the preselected option", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, COLOR_FORM);
    select(omp, "select-1", "Which color?", ["Red", "Blue", OTHER]);

    expect(omp.pendingPermissions()).toHaveLength(1);
    expect(omp.pendingPermissions()[0]).toMatchObject({ kind: "question", title: "Which color?" });
    expect(question(omp)).toEqual({
      question: "Which color?",
      header: "Response",
      options: [{ label: "Red (Recommended)" }, { label: "Blue" }],
      multiSelect: false,
      allowOther: true,
    });

    await answer(omp, "select-1", "Red (Recommended)");
    expect(omp.extensionUiResponses()).toEqual([{ id: "select-1", response: { value: "Red" } }]);
  });

  test("sends a typed answer through OMP's Other row and its input", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, COLOR_FORM);
    select(omp, "select-1", "Which color?", ["Red", "Blue", OTHER]);
    await answer(omp, "select-1", "Violet");
    input(omp, "input-1", "Which color?");

    expect(omp.pendingPermissions()).toHaveLength(0);
    expect(omp.extensionUiResponses()).toEqual([
      { id: "select-1", response: { value: OTHER } },
      { id: "input-1", response: { value: "Violet" } },
    ]);
  });

  test("replays a checkbox answer as toggles from the preselected boxes", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, FRUIT_FORM);
    select(omp, "select-1", "(1 selected) Which fruits?", FRUIT_ROWS);

    expect(question(omp)).toEqual({
      question: "Which fruits?",
      header: "Response",
      options: [{ label: "Apple (Recommended)" }, { label: "Banana" }, { label: "Cherry" }],
      multiSelect: true,
      allowOther: true,
      allowEmpty: true,
    });

    await answer(omp, "select-1", "Banana, Cherry");
    select(omp, "select-2", "Which fruits?", FRUIT_ROWS);
    select(omp, "select-3", "(1 selected) Which fruits?", FRUIT_ROWS);
    select(omp, "select-4", "(2 selected) Which fruits?", FRUIT_ROWS);

    expect(omp.pendingPermissions()).toHaveLength(0);
    expect(omp.extensionUiResponses()).toEqual([
      { id: "select-1", response: { value: "Apple" } },
      { id: "select-2", response: { value: "Banana" } },
      { id: "select-3", response: { value: "Cherry" } },
      { id: "select-4", response: { value: DONE } },
    ]);
  });

  test("adds a typed answer to a checkbox group before finishing", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, FRUIT_FORM);
    select(omp, "select-1", "(1 selected) Which fruits?", FRUIT_ROWS);
    await answer(omp, "select-1", "Apple (Recommended), Durian");
    input(omp, "input-1", "Which fruits?");
    select(omp, "select-2", "(2 selected) Which fruits?", FRUIT_ROWS);

    expect(omp.pendingPermissions()).toHaveLength(0);
    expect(omp.extensionUiResponses()).toEqual([
      { id: "select-1", response: { value: OTHER } },
      { id: "input-1", response: { value: "Durian" } },
      { id: "select-2", response: { value: DONE } },
    ]);
  });

  test("submits an optional checkbox group with nothing checked", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, FRUIT_FORM);
    select(omp, "select-1", "(1 selected) Which fruits?", FRUIT_ROWS);
    await omp.respondToPermission("select-1", { behavior: "allow", updatedInput: { answers: {} } });
    select(omp, "select-2", "Which fruits?", FRUIT_ROWS);

    expect(omp.extensionUiResponses()).toEqual([
      { id: "select-1", response: { value: "Apple" } },
      { id: "select-2", response: { value: DONE } },
    ]);
  });

  test("requires an answer for a required checkbox group", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(
      omp,
      `<form><p>Which fruits?</p>
        <label><input type="checkbox" name="fruits" value="apple" required> Apple</label>
        <label><input type="checkbox" name="fruits" value="banana"> Banana</label>
      </form>`,
    );
    // OMP offers no Done row until a required group has an answer.
    select(omp, "select-1", "Which fruits?", ["Apple", "Banana", OTHER]);

    expect(question(omp)).toMatchObject({ multiSelect: true });
    expect(question(omp)).not.toHaveProperty("allowEmpty");

    await answer(omp, "select-1", "Banana");
    select(omp, "select-2", "(1 selected) Which fruits?", ["Apple", "Banana", OTHER, DONE]);
    expect(omp.extensionUiResponses()).toEqual([
      { id: "select-1", response: { value: "Banana" } },
      { id: "select-2", response: { value: DONE } },
    ]);
  });

  test("shows a lone optional checkbox as Yes or No", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(
      omp,
      `<form><label><input type="checkbox" name="notify" checked> Notify me</label></form>`,
    );
    select(omp, "select-1", "(1 selected) Notify me", ["Notify me", DONE]);

    expect(question(omp)).toEqual({
      question: "Notify me",
      header: "Response",
      options: [{ label: "Yes (Recommended)" }, { label: "No" }],
      multiSelect: false,
    });

    await answer(omp, "select-1", "No");
    select(omp, "select-2", "Notify me", ["Notify me", DONE]);
    expect(omp.extensionUiResponses()).toEqual([
      { id: "select-1", response: { value: "Notify me" } },
      { id: "select-2", response: { value: DONE } },
    ]);
  });

  test("asks the fields of one form in order", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(
      omp,
      `<form>
        <fieldset><legend>Which color?</legend>
          <label><input type="radio" name="color" value="red"> Red</label>
          <label><input type="radio" name="color" value="blue"> Blue</label>
        </fieldset>
        <input type="hidden" name="ticket" value="42">
        <label>Region <select name="region"><option>EU</option><option selected>US</option></select></label>
        <fieldset><legend>Which fruits?</legend>
          <label><input type="checkbox" name="fruits" value="apple"> Apple</label>
          <label><input type="checkbox" name="fruits" value="banana"> Banana</label>
        </fieldset>
      </form>`,
    );
    select(omp, "select-1", "Which color?", ["Red", "Blue", OTHER]);
    expect(question(omp)).toMatchObject({ multiSelect: false, allowOther: true });
    await answer(omp, "select-1", "Blue");

    select(omp, "select-2", "Region", ["EU", "US"]);
    expect(question(omp)).toEqual({
      question: "Region",
      header: "Response",
      options: [{ label: "EU" }, { label: "US (Recommended)" }],
      multiSelect: false,
    });
    await answer(omp, "select-2", "EU");

    select(omp, "select-3", "Which fruits?", ["Apple", "Banana", OTHER, DONE]);
    expect(question(omp)).toMatchObject({
      question: "Which fruits?",
      multiSelect: true,
      options: [{ label: "Apple" }, { label: "Banana" }],
    });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "select-1", response: { value: "Blue" } },
      { id: "select-2", response: { value: "EU" } },
    ]);
  });

  test("asks text fields with the form's defaults and requirements", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(
      omp,
      `<form>
        <label>Lifetime (days) <input type="number" name="ttl" value="30" min="1"></label>
        <label>Notes <textarea name="notes"></textarea></label>
        <label>Owner <input type="text" name="owner" placeholder="team name" required></label>
      </form>`,
    );

    editor(omp, "editor-1", "Lifetime (days)", "30");
    expect(question(omp)).toMatchObject({
      question: "Lifetime (days)",
      options: [],
      placeholder: "30",
      allowEmpty: true,
      dismissLabel: "Keep default",
    });
    await answer(omp, "editor-1", "");

    // OMP rejected an edited value: the field is asked again with the error
    // and the rejected text, which is no longer a default to keep.
    editor(omp, "editor-2", "Lifetime (days) (Must be at least 1)", "0");
    expect(question(omp)).toMatchObject({ question: "Lifetime (days) (Must be at least 1)" });
    expect(question(omp)).not.toHaveProperty("placeholder");
    await answer(omp, "editor-2", "7");

    editor(omp, "editor-3", "Notes", "");
    expect(question(omp)).toMatchObject({
      question: "Notes",
      allowEmpty: true,
      dismissLabel: "Skip",
    });
    await answer(omp, "editor-3", "");

    input(omp, "input-1", "Owner", "team name");
    expect(question(omp)).toMatchObject({ question: "Owner", placeholder: "team name" });
    expect(question(omp)).not.toHaveProperty("allowEmpty");
    await answer(omp, "input-1", "platform");

    expect(omp.extensionUiResponses()).toEqual([
      { id: "editor-1", response: { value: "30" } },
      { id: "editor-2", response: { value: "7" } },
      { id: "editor-3", response: { value: "" } },
      { id: "input-1", response: { value: "platform" } },
    ]);
  });

  test("recognizes the form from the assistant message before the tool starts", async () => {
    const omp = new OmpHarness();
    await omp.start();
    omp.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "ask-1", name: "ask", arguments: { html: FRUIT_FORM } }],
      },
    });
    select(omp, "select-1", "(1 selected) Which fruits?", FRUIT_ROWS);
    expect(question(omp)).toMatchObject({ multiSelect: true, allowOther: true });

    // The tool start announces the same call after its first request.
    startAsk(omp, FRUIT_FORM);
    await answer(omp, "select-1", "Apple (Recommended)");
    expect(omp.extensionUiResponses()).toEqual([{ id: "select-1", response: { value: DONE } }]);
  });

  test("maps plain prompts when a request does not fit the form", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, COLOR_FORM);
    select(omp, "select-1", "Which color?", ["Red", "Green", "Blue", OTHER]);

    expect(omp.pendingPermissions()[0]).toMatchObject({ name: "OMP select" });
    expect(question(omp)).toMatchObject({
      multiSelect: false,
      options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }, { label: OTHER }],
    });
    await answer(omp, "select-1", "Green");
    expect(omp.extensionUiResponses()).toEqual([{ id: "select-1", response: { value: "Green" } }]);
  });

  test("cancels an ask without leaving replay state behind", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, FRUIT_FORM);
    select(omp, "select-1", "(1 selected) Which fruits?", FRUIT_ROWS);
    await omp.respondToPermission("select-1", { behavior: "deny" });
    omp.emit({
      type: "tool_execution_end",
      toolCallId: "ask-1",
      toolName: "ask",
      result: "Ask tool was cancelled by the user",
      isError: true,
    });
    select(omp, "select-after-cancel", "Another question", ["One", "Two"]);

    expect(omp.extensionUiResponses()).toEqual([{ id: "select-1", response: { cancelled: true } }]);
    expect(omp.pendingPermissions()).toHaveLength(1);
    expect(omp.pendingPermissions()[0]).toMatchObject({
      id: "select-after-cancel",
      name: "OMP select",
    });
  });

  test("keeps tool approvals and free-form input independent of a finished ask", async () => {
    const omp = new OmpHarness();
    await omp.start();
    startAsk(omp, COLOR_FORM);
    select(omp, "select-1", "Which color?", ["Red", "Blue", OTHER]);
    await answer(omp, "select-1", "Blue");
    omp.emit({
      type: "tool_execution_end",
      toolCallId: "ask-1",
      toolName: "ask",
      result: "Blue",
      isError: false,
    });

    omp.requestToolApproval({ id: "approval", tool: "bash", detail: "echo hi" });
    expect(omp.pendingPermissions()[0]).toMatchObject({ id: "approval", kind: "tool" });
    await omp.respondToPermission("approval", { behavior: "allow" });
    expect(omp.extensionUiResponses()).toContainEqual({
      id: "approval",
      response: { value: "Approve" },
    });

    input(omp, "input", "Type a value");
    expect(omp.pendingPermissions()[0]).toMatchObject({ id: "input", kind: "question" });
    await answer(omp, "input", "typed value");
    expect(omp.extensionUiResponses()).toContainEqual({
      id: "input",
      response: { value: "typed value" },
    });
  });
});

const SCROLL_FORM = `<form>
  <p>Scrolling up holds in every case I tried.</p>
  <fieldset>
    <legend>How do you scroll?</legend>
    <label><input type="radio" name="input" value="trackpad" checked> Trackpad</label>
    <label><input type="radio" name="input" value="mouse"> Mouse wheel</label>
  </fieldset>
  <fieldset>
    <legend>Which agents?</legend>
    <label><input type="checkbox" name="agents" value="omp" checked> omp</label>
    <label><input type="checkbox" name="agents" value="claude"> Claude</label>
    <label><input type="checkbox" name="agents" value="codex"> Codex</label>
  </fieldset>
  <label>Theme <select name="theme"><option value="d">Dark</option><option value="l">Light</option></select></label>
  <label><input type="checkbox" name="notify" value="yes" checked> Notify me</label>
  <label>Lifetime (days) <input type="number" name="ttl" value="30"></label>
  <label>Notes <textarea name="notes" placeholder="Anything else"></textarea></label>
  <input type="hidden" name="token" value="abc">
</form>`;

const DECK_FORM = `<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one"><p>N+1 queries in /orders</p></card>
    <card name="stale_badge"><p>Badge lags after logout</p></card>
  </booldeck>
</form>`;

describe("OMP ask form request", () => {
  test("answers OMP with each field's value, typed answers and the form's defaults", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", SCROLL_FORM);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: {
        answers: {
          input: "Magic Mouse",
          agents: "Claude, Codex, Gemini",
          notify: "No",
          notes: "over a code block",
        },
      },
    });

    expect(omp.pendingPermissions()).toHaveLength(0);
    expect(omp.extensionUiResponses()).toEqual([
      {
        id: "form-1",
        response: {
          data: {
            input: "Magic Mouse",
            agents: ["claude", "codex", "Gemini"],
            theme: "d",
            ttl: "30",
            notes: "over a code block",
          },
        },
      },
    ]);
  });

  test("maps picked options back to their values", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", SCROLL_FORM);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: {
        answers: { input: "Mouse wheel", theme: "Light", notify: "Yes", ttl: "7" },
      },
    });

    expect(omp.extensionUiResponses()[0]?.response).toEqual({
      data: { input: "mouse", agents: ["omp"], theme: "l", notify: "yes", ttl: "7", notes: "" },
    });
  });

  test("asks each booldeck card as a yes/no question and answers with booleans", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", DECK_FORM);

    expect(questions(omp)).toMatchObject([
      {
        question: "Which findings should I fix?\n\nN+1 queries in /orders",
        header: "n_plus_one",
      },
      { question: "Badge lags after logout", header: "stale_badge" },
    ]);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { n_plus_one: "Fix", stale_badge: "Ignore" } },
    });
    expect(omp.extensionUiResponses()[0]?.response).toEqual({
      data: { n_plus_one: true, stale_badge: false },
    });
  });
});

function form(omp: OmpHarness, id: string, html: string | undefined): void {
  omp.emit({
    type: "extension_ui_request",
    id,
    method: "form",
    ...(html === undefined ? {} : { html }),
  });
}

function questions(omp: OmpHarness): unknown {
  return omp.pendingPermissions()[0]?.input?.questions;
}

describe("OMP 19.1 HTML form ask", () => {
  // Captured from `omp --mode rpc-ui --no-session` 19.1.0 and 19.2.1 (issue #10471).
  const YES_NO =
    '<form><label><input type="radio" name="ok" value="yes" checked> Yes</label><label><input type="radio" name="ok" value="no"> No</label></form>';
  const COLOR =
    '<form><fieldset><legend>Which color do you prefer?</legend><label><input type="radio" name="color" value="Red" checked> Red</label><label><input type="radio" name="color" value="Blue"> Blue</label></fieldset></form>';

  test("shows a radio form as a question card and returns the chosen value", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", YES_NO);

    expect(omp.pendingPermissions()).toMatchObject([
      { id: "form-1", kind: "question", metadata: { extensionUiMethod: "form" } },
    ]);
    expect(questions(omp)).toEqual([
      {
        question: "ok",
        header: "ok",
        options: [{ label: "Yes", description: "Default" }, { label: "No" }],
        multiSelect: false,
        allowOther: true,
        allowEmpty: true,
      },
    ]);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { ok: "No" } },
    });
    expect(omp.pendingPermissions()).toEqual([]);
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { ok: "no" } } },
    ]);
  });

  test("submits the preselected default when the question is left unanswered", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", COLOR);

    expect(questions(omp)).toMatchObject([
      { question: "Which color do you prefer?", header: "color" },
    ]);
    await omp.respondToPermission("form-1", { behavior: "allow", updatedInput: { answers: {} } });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { color: "Red" } } },
    ]);
  });

  test("passes a typed Other answer as the radio value", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", COLOR);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { color: "Green" } },
    });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { color: "Green" } } },
    ]);
  });

  test("maps a multi-control form to one question per named control", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(
      omp,
      "form-1",
      `<form>
        <h2>Setup</h2>
        <p>Pick a store and the tools to install.</p>
        <label><input type="radio" name="store" value="sqlite" checked>SQLite</label>
        <label><input type="radio" name="store" value="pg">Postgres</label>
        <label><input type="radio" name="store" value="other">Other (describe)</label>
        <p>Which tools?</p>
        <label><input type="checkbox" name="tools" value="x,y">X, Y</label>
        <label><input type="checkbox" name="tools" value="z" checked>Z</label>
        <label><input type="checkbox" name="tools" value="w" disabled>W</label>
        <label>Days <input type="number" name="days" min="1"></label>
        <label for="note">Note</label><textarea id="note" name="note" placeholder="Anything else?">keep logs</textarea>
        <label>Region <select name="region"><option value="eu">Europe</option><option value="us" selected>US</option><option value="ap" disabled>Asia</option></select></label>
        <label><input type="checkbox" name="agree" value="yes"> I accept the terms</label>
        <input type="hidden" name="token" value="abc">
        <input type="text" placeholder="unnamed">
        <input type="file" name="upload">
        <button type="submit">Send</button>
      </form>`,
    );

    expect(questions(omp)).toEqual([
      {
        question: "Setup\n\nPick a store and the tools to install.",
        header: "store",
        options: [
          { label: "SQLite", description: "Default" },
          { label: "Postgres" },
          { label: "Other (describe)" },
        ],
        multiSelect: false,
        allowOther: false,
        allowEmpty: true,
      },
      {
        question: "Which tools?",
        header: "tools",
        options: [{ label: "X,Y" }, { label: "Z", description: "Default" }],
        multiSelect: true,
        allowOther: true,
        allowEmpty: true,
      },
      {
        question: "Days",
        header: "days",
        options: [],
        multiSelect: false,
        allowOther: false,
        allowEmpty: true,
      },
      {
        question: "Note",
        header: "note",
        options: [{ label: "keep logs", description: "Default" }],
        multiSelect: false,
        allowOther: true,
        allowEmpty: true,
        placeholder: "Anything else?",
      },
      {
        question: "Region",
        header: "region",
        options: [{ label: "Europe" }, { label: "US", description: "Default" }],
        multiSelect: false,
        allowOther: false,
        allowEmpty: true,
      },
      {
        question: "I accept the terms",
        header: "agree",
        options: [{ label: "Yes" }, { label: "No" }],
        multiSelect: false,
        allowOther: false,
        allowEmpty: false,
      },
    ]);

    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: {
        answers: {
          store: "Postgres",
          tools: "X,Y, Z, hammer",
          days: "7",
          note: "",
          region: "Europe",
          agree: "No",
        },
      },
    });
    expect(omp.extensionUiResponses()).toEqual([
      {
        id: "form-1",
        response: {
          data: {
            store: "pg",
            tools: ["x,y", "z", "hammer"],
            days: "7",
            note: "keep logs",
            region: "eu",
          },
        },
      },
    ]);
  });

  test("returns cancelled when the user dismisses the form", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", YES_NO);
    await omp.respondToPermission("form-1", { behavior: "deny" });
    expect(omp.extensionUiResponses()).toEqual([{ id: "form-1", response: { cancelled: true } }]);
  });

  test("closes the card without a reply when OMP cancels the form", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", YES_NO);
    omp.emit({
      type: "extension_ui_request",
      id: "cancel-1",
      method: "cancel",
      targetId: "form-1",
    });

    expect(omp.pendingPermissions()).toEqual([]);
    expect(omp.eventTypes()).toContain("permission_resolved");
    await expect(omp.respondToPermission("form-1", { behavior: "deny" })).rejects.toThrow();
    expect(omp.extensionUiResponses()).toEqual([]);
  });

  test("keeps Dismiss a cancel when a text field is prefilled", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", '<form><label>Branch <input name="branch" value="main"></label></form>');

    // The card submits on Dismiss only when every question is optional free text;
    // the prefilled value is an option, so Dismiss stays a cancel.
    expect(questions(omp)).toEqual([
      {
        question: "Branch",
        header: "branch",
        options: [{ label: "main", description: "Default" }],
        multiSelect: false,
        allowOther: true,
        allowEmpty: true,
      },
    ]);
    await omp.respondToPermission("form-1", { behavior: "allow", updatedInput: { answers: {} } });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { branch: "main" } } },
    ]);
  });

  test("lets optional text fields stay blank and names Dismiss Skip when that submits", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(
      omp,
      "form-1",
      '<form><label>Why? <input name="why"></label><label>Notes <textarea name="notes"></textarea></label></form>',
    );

    expect(questions(omp)).toMatchObject([
      { header: "why", options: [], allowEmpty: true, dismissLabel: "Skip" },
      { header: "notes", options: [], allowEmpty: true, dismissLabel: "Skip" },
    ]);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { why: "", notes: "" } },
    });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { why: "", notes: "" } } },
    ]);
  });

  test("requires an answer for a required text field", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(
      omp,
      "form-1",
      '<form><label>Name <input name="name" required></label><label>Why? <input name="why"></label></form>',
    );

    expect(questions(omp)).toMatchObject([
      { header: "name", allowEmpty: false },
      { header: "why", allowEmpty: true },
    ]);
    expect(questions(omp)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ dismissLabel: expect.anything() })]),
    );
  });

  test("keeps multi-select answers distinct when a label joins other labels", async () => {
    const omp = new OmpHarness();
    await omp.start();
    const html =
      '<form><label><input type="checkbox" name="r" value="us">US</label><label><input type="checkbox" name="r" value="ca">Canada</label><label><input type="checkbox" name="r" value="both">US, Canada</label></form>';
    form(omp, "form-1", html);
    form(omp, "form-2", html);

    expect(questions(omp)).toMatchObject([
      { options: [{ label: "US" }, { label: "Canada" }, { label: "US,Canada" }] },
    ]);
    // The card joins checked labels with ", ".
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { r: "US, Canada" } },
    });
    await omp.respondToPermission("form-2", {
      behavior: "allow",
      updatedInput: { answers: { r: "US,Canada" } },
    });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { r: ["us", "ca"] } } },
      { id: "form-2", response: { data: { r: ["both"] } } },
    ]);
  });

  test("offers None so an optional multi-select without a text input can submit no choices", async () => {
    const omp = new OmpHarness();
    await omp.start();
    const html =
      '<form><label>Tools <select name="tools" multiple><option value="d">Docker</option><option value="k">Kubernetes</option></select></label><label>Must <select name="must" multiple required><option value="a">A</option><option value="b">B</option></select></label></form>';
    form(omp, "form-1", html);
    form(omp, "form-2", html);

    expect(questions(omp)).toMatchObject([
      {
        header: "tools",
        options: [{ label: "Docker" }, { label: "Kubernetes" }, { label: "None" }],
        allowOther: false,
      },
      { header: "must", options: [{ label: "A" }, { label: "B" }] },
    ]);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { tools: "None", must: "A" } },
    });
    await omp.respondToPermission("form-2", {
      behavior: "allow",
      updatedInput: { answers: { tools: "Docker, None", must: "B" } },
    });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { tools: [], must: ["a"] } } },
      { id: "form-2", response: { data: { tools: ["d"], must: ["b"] } } },
    ]);
  });

  test("reads an option's text value the way OMP does when it wraps across lines", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(
      omp,
      "form-1",
      '<form><label>Region <select name="region"><option>Europe</option><option>North\n  America</option></select></label></form>',
    );

    expect(questions(omp)).toMatchObject([
      { options: [{ label: "Europe", description: "Default" }, { label: "North America" }] },
    ]);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { region: "North America" } },
    });
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-1", response: { data: { region: "North America" } } },
    ]);
  });

  test("shows a form without controls as readable text with a Continue answer", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(
      omp,
      "form-1",
      "<form><p>Deploy <b>finished</b>.</p><ul><li>web</li><li>api</li></ul></form>",
    );

    expect(questions(omp)).toEqual([
      {
        question: "Deploy finished.\n\n- web\n- api",
        header: "Response",
        options: [{ label: "Continue" }],
        multiSelect: false,
        allowOther: false,
        allowEmpty: false,
      },
    ]);
    await omp.respondToPermission("form-1", {
      behavior: "allow",
      updatedInput: { answers: { Response: "Continue" } },
    });
    expect(omp.extensionUiResponses()).toEqual([{ id: "form-1", response: { data: {} } }]);
  });

  test("keeps malformed HTML readable instead of dropping the form", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(
      omp,
      "form-1",
      "<form><p>Pick one<label><input type=radio name=pick value=a>A<label><input type=radio name=pick value=b>B",
    );

    expect(questions(omp)).toMatchObject([
      { question: "Pick one", header: "pick", options: [{ label: "A" }, { label: "B" }] },
    ]);
  });

  test("answers an HTML request it cannot render as unavailable instead of leaving OMP waiting", async () => {
    const omp = new OmpHarness();
    await omp.start();
    omp.emit({
      type: "extension_ui_request",
      id: "form-future",
      method: "form_v2",
      html: '<form><input name="pick" value="a"></form>',
    });

    expect(omp.pendingPermissions()).toEqual([]);
    expect(omp.extensionUiResponses()).toEqual([
      { id: "form-future", response: { cancelled: true } },
    ]);
  });

  test("cancels a form request without HTML instead of leaving OMP waiting", async () => {
    const omp = new OmpHarness();
    await omp.start();
    form(omp, "form-1", undefined);

    expect(omp.pendingPermissions()).toEqual([]);
    expect(omp.extensionUiResponses()).toEqual([{ id: "form-1", response: { cancelled: true } }]);
  });
});
