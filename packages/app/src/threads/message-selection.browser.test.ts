import { afterEach, describe, expect, it } from "vitest";
import { selectedMessage } from "./message-selection.web";

const root = document.createElement("div");
root.innerHTML = `
  <div data-message-id="a"><div data-message-text="true"><p id="a1">The lamp is lit.</p><p id="a2">The key is hidden.</p></div><span id="footer">Worked for 2s</span></div>
  <div data-message-id="b"><div data-message-text="true"><p id="b1">The door is open.</p></div></div>
  <div data-thread-margin=""><p id="box">An answer</p></div>`;
document.body.append(root);

function select(from: string, start: number, to: string, end: number) {
  const node = (id: string) => document.getElementById(id)!.firstChild!;
  getSelection()!.setBaseAndExtent(node(from), start, node(to), end);
  const selected = selectedMessage(root);
  return selected && { id: selected.itemId, text: selected.range.toString() };
}

describe("selectedMessage", () => {
  afterEach(() => getSelection()!.removeAllRanges());

  it("takes the text of one message", () => {
    expect(select("a1", 4, "a1", 8)).toEqual({ id: "a", text: "lamp" });
  });
  it("leaves out what is around the message", () => {
    expect(select("a2", 4, "footer", 6)).toEqual({ id: "a", text: "key is hidden." });
    // A triple click on the last paragraph ends at the start of the next message.
    expect(select("a2", 0, "b1", 0)).toEqual({ id: "a", text: "The key is hidden." });
    expect(select("footer", 3, "b1", 8)).toEqual({ id: "b", text: "The door" });
  });
  it("takes no text of several messages, of none, or of a thread", () => {
    expect(select("a2", 4, "b1", 5)).toBeNull();
    expect(select("footer", 0, "footer", 6)).toBeNull();
    expect(select("b1", 4, "box", 3)).toBeNull();
  });
});
