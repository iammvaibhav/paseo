import { describe, expect, it } from "vitest";
import {
  browserEditorOriginFromUrl,
  buildBrowserEditorUrl,
  buildBridgeRestorePath,
  collectBrowserEditorOrigins,
} from "./browser-editor-url";

describe("buildBrowserEditorUrl", () => {
  it("appends folder as a query param", () => {
    expect(
      buildBrowserEditorUrl({
        baseUrl: "http://blrofc3:8765",
        folderPath: "/home/vaibhav/paseo",
      }),
    ).toBe("http://blrofc3:8765/?folder=%2Fhome%2Fvaibhav%2Fpaseo");
  });

  it("preserves an existing path on the base URL", () => {
    expect(
      buildBrowserEditorUrl({
        baseUrl: "http://127.0.0.1:8765/stable/",
        folderPath: "/tmp/ws",
      }),
    ).toBe("http://127.0.0.1:8765/stable/?folder=%2Ftmp%2Fws");
  });

  it("returns null for empty inputs", () => {
    expect(buildBrowserEditorUrl({ baseUrl: "", folderPath: "/tmp" })).toBeNull();
    expect(buildBrowserEditorUrl({ baseUrl: "http://x", folderPath: "" })).toBeNull();
  });
});

describe("buildBridgeRestorePath", () => {
  it("targets the broker restore route", () => {
    expect(buildBridgeRestorePath()).toBe("/proxy/8766/broker/restore");
  });
});

describe("browserEditorOriginFromUrl", () => {
  it("returns scheme+host+port", () => {
    expect(browserEditorOriginFromUrl("http://iammvaibhav:8765/")).toBe("http://iammvaibhav:8765");
  });

  it("adds http when scheme is missing", () => {
    expect(browserEditorOriginFromUrl("blrofc3:8765")).toBe("http://blrofc3:8765");
  });
});

describe("collectBrowserEditorOrigins", () => {
  it("dedupes and sorts", () => {
    expect(
      collectBrowserEditorOrigins([
        "http://iammvaibhav:8765",
        "http://blrofc3:8765/",
        "http://iammvaibhav:8765/",
        null,
        "",
      ]),
    ).toEqual(["http://blrofc3:8765", "http://iammvaibhav:8765"]);
  });
});
