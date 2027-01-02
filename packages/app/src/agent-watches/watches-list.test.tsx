/** @vitest-environment jsdom */
import React from "react";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { WatchesList } from "./watches-list";

const { stop, sessions } = vi.hoisted(() => {
  const directory = (title: string, nextAt: string | null, label: string) => ({
    hasHydratedAgents: true,
    agents: new Map([
      [
        "agent",
        {
          id: "agent",
          title,
          watches: {
            items: [
              { id: "watch", agentId: "agent", label, nextAt, kind: nextAt ? "time" : "mail" },
            ],
          },
        },
      ],
    ]),
  });
  return {
    stop: vi.fn<(...args: string[]) => Promise<boolean>>().mockResolvedValue(true),
    sessions: {
      one: directory("Inbox", null, "Waiting for mail"),
      two: directory("Backup", "2030-01-01T07:00:00Z", "Later"),
      three: directory("Build", "2030-01-01T08:00:00+03:00", "Earlier"),
      four: directory("Offline", null, "Cached mail"),
    },
  };
});
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: { sessions: typeof sessions }) => unknown) =>
    select({ sessions }),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => Object.keys(sessions).map((serverId) => ({ serverId, label: serverId })),
  useHostRuntimeConnectionStatuses: () =>
    new Map(Object.keys(sessions).map((id) => [id, id === "four" ? "offline" : "online"])),
  useHostsOnFirstConnection: () => new Set(),
  getHostRuntimeStore: () => ({
    acquireDirectoryDemand: () => () => {},
    getClient: (id: string) => ({ cancelAgentWatch: (...args: string[]) => stop(id, ...args) }),
  }),
}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({ show: vi.fn() }) }));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: async () => true }));

it("orders instants across hosts, keeps waiting watches last, and stops on the owning host only", async () => {
  const view = render(
    <I18nextProvider i18n={i18n}>
      <WatchesList />
    </I18nextProvider>,
  );
  const text = view.container.textContent!;
  expect(text).toMatch(/Build · threeEarlier.*Backup · twoLater.*Inbox · oneWaiting for mail/s);
  expect(text).toContain("four · Offline");
  expect(text).not.toContain("Cached mail");
  fireEvent.click(view.getByLabelText("Stop Later"));
  await waitFor(() => expect(stop).toHaveBeenCalledWith("two", "agent", "watch"));
  for (const query of ["  baCKup ", "two", "later"]) {
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <WatchesList query={query} />
      </I18nextProvider>,
    );
    expect(view.getByLabelText("Stop Later")).toBeTruthy();
    expect(view.queryByLabelText("Stop Earlier")).toBeNull();
    expect(view.getByText(/four · Offline/)).toBeTruthy();
  }
});
