import { expect, it } from "vitest";
import { trackRightCommand } from "./right-command";

it("recognizes only a solo right Command release, even when macOS drops the C keyup", () => {
  const command = trackRightCommand();
  const right = {
    code: "MetaRight",
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    metaKey: false,
  };
  command.down(right);
  command.down({ ...right, code: "KeyC" });
  command.down({ ...right, repeat: true });
  expect(command.up(right)).toBe(false);
  command.down(right);
  command.cancel(); // Click or blur.
  expect(command.up(right)).toBe(false);
  command.down(right);
  expect(command.up(right)).toBe(true);
  expect(command.up(right)).toBe(false);
});
