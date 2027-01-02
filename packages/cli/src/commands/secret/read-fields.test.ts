import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { readSecretFields } from "./read-fields.js";

const CANARY = "canary-3f9a";

function piped(...chunks: (string | Uint8Array)[]) {
  return Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
}

/** The whole error an agent would see. */
async function refusal(specs: string[], stdin: Readable): Promise<string> {
  try {
    await readSecretFields(specs, stdin);
  } catch (error) {
    return JSON.stringify(error);
  }
  throw new Error("expected a refusal");
}

describe("readSecretFields", () => {
  test("reads one field from stdin and others from files, untouched", async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), "secret-")), "user");
    await writeFile(file, "octocat\n");

    // A character split across chunks must survive.
    const euro = Buffer.from("€");
    const stdin = piped(CANARY, euro.subarray(0, 1), euro.subarray(1), "\n");
    expect(await readSecretFields([`Username=@${file}`, "Password=-"], stdin)).toEqual([
      { label: "Username", value: "octocat\n" },
      { label: "Password", value: `${CANARY}€\n` },
    ]);
  });

  test("refuses a value typed as an argument without repeating it", async () => {
    const message = await refusal([`Password=${CANARY}`], piped("x"));
    expect(message).toContain("Password must come from stdin or a file");
    expect(message).not.toContain(CANARY);
  });

  test("refuses binary and oversized input without repeating it", async () => {
    const binary = await refusal([], piped(CANARY, new Uint8Array([0xff, 0xfe])));
    expect(binary).toContain("binary");
    expect(binary).not.toContain(CANARY);

    const large = await refusal([], piped(CANARY.repeat(7000)));
    expect(large).toContain("larger than 64 KB");
    expect(large).not.toContain(CANARY);
  });

  test("two fields cannot share stdin", async () => {
    expect(await refusal(["A=-", "B=-"], piped("x"))).toContain("Only one field can read stdin");
  });
});
