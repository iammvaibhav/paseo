import { beforeEach, describe, expect, it, test, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}));

import {
  createBrowserId,
  createWorkspaceBrowser,
  getBrowserRecord,
  useBrowserStore,
} from "./index";

const VALID_ID = "11111111-1111-4111-8111-111111111111";

describe("browser-store records", () => {
  beforeEach(() => {
    useBrowserStore.setState({
      browsersById: {},
      navigationRequestByBrowserId: {},
    });
  });

  it("creates a record with an explicit browserId", () => {
    const id = useBrowserStore.getState().createBrowser({
      browserId: VALID_ID,
      initialUrl: "http://blrofc3:8765",
      chrome: "embedded",
    });
    expect(id).toBe(VALID_ID);
    const record = useBrowserStore.getState().browsersById[VALID_ID];
    expect(record?.chrome).toBe("embedded");
  });

  it("generates ids that satisfy the browser-id schema", () => {
    // parse() inside createBrowser throws on an invalid id, so a round-trip proves validity.
    expect(() =>
      useBrowserStore.getState().createBrowser({ browserId: createBrowserId() }),
    ).not.toThrow();
  });
});

test("the first browser tab can switch profiles when opened during storage hydration", async () => {
  const restoring = useBrowserStore.persist.rehydrate();
  const { browserId } = createWorkspaceBrowser();
  await restoring;

  useBrowserStore.getState().updateBrowser(browserId, { profileSlug: "work" });
  expect(getBrowserRecord(browserId)?.profileSlug).toBe("work");
});
