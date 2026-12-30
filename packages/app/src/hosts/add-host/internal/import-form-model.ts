import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { createStore, type StoreApi } from "zustand/vanilla";
import { parseHostList, type ListedHost } from "@/hosts/host-list";
import type { PairingOutcome } from "@/runtime/host-runtime";

export type HostImportResult =
  | { status: "connecting" }
  | { status: "connected" }
  /** `kept` is saved to connect once it answers. A relay host is not: it needs a confirmation. */
  | { status: "unreachable"; kept: boolean }
  | { status: "rejected"; rejection: DaemonHelloRejection }
  | { status: "notAdded" };

export interface HostImportRow {
  host: ListedHost;
  result: HostImportResult | null;
}

export type HostImportProblem = { kind: "noHosts" } | { kind: "unreadable"; lines: number[] };

/** `edit` holds the text; every later step shows only names and addresses. */
export type HostImportState =
  | { step: "edit"; text: string; problem: HostImportProblem | null }
  | { step: "review" | "adding" | "done"; rows: HostImportRow[] };

export interface HostImportForm {
  state: StoreApi<HostImportState>;
  setText(text: string): void;
  /** Shows what the text names, or why it cannot be read. */
  review(text?: string): void;
  /** Adds the hosts one after the other. One that fails does not stop the rest. */
  add(): Promise<void>;
  /** Ends the host under way and leaves out the ones after it. */
  stop(): void;
  /** Back to the text. After adding, only what still needs a correction is left in it. */
  edit(): void;
}

export interface HostImportDeps {
  connect(
    host: ListedHost,
    options: { scanned: boolean; signal: AbortSignal },
  ): Promise<PairingOutcome>;
  attempt<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Whether a saved host has this address already. */
  isSaved(host: ListedHost): boolean;
  waiting: { add(host: ListedHost): Promise<void>; remove(address: string): Promise<void> };
}

export function openHostImport(
  seed: { scannedText?: string },
  deps: HostImportDeps,
): HostImportForm {
  const state = createStore<HostImportState>(() => ({ step: "edit", text: "", problem: null }));
  let scanned = false;
  let stopping: AbortController | null = null;

  function review(text?: string): void {
    const current = state.getState();
    const source = text ?? (current.step === "edit" ? current.text : "");
    const { hosts, unreadableLines } = parseHostList(source);
    let problem: HostImportProblem | null = null;
    if (unreadableLines.length > 0) problem = { kind: "unreadable", lines: unreadableLines };
    else if (hosts.length === 0) problem = { kind: "noHosts" };
    state.setState(
      problem
        ? { step: "edit", text: source, problem }
        : { step: "review", rows: hosts.map((host) => ({ host, result: null })) },
      true,
    );
  }

  function setResult(host: ListedHost, result: HostImportResult): void {
    const current = state.getState();
    if (current.step === "edit") return;
    state.setState({
      ...current,
      rows: current.rows.map((row) => (row.host === host ? { host, result } : row)),
    });
  }

  async function addHost(host: ListedHost, signal: AbortSignal): Promise<HostImportResult> {
    const outcome = await deps.connect(host, { scanned, signal });
    switch (outcome.status) {
      case "connected":
        await deps.waiting.remove(host.address);
        return { status: "connected" };
      case "cancelled":
        return { status: "notAdded" };
      case "password_required":
      case "refused":
        return { status: "rejected", rejection: outcome.rejection };
      case "failed": {
        if (deps.isSaved(host)) return { status: "unreachable", kept: true };
        if (host.target.kind === "relay") return { status: "unreachable", kept: false };
        await deps.waiting.add(host);
        return { status: "unreachable", kept: true };
      }
    }
  }

  if (seed.scannedText !== undefined) {
    scanned = true;
    review(seed.scannedText);
  }

  return {
    state,
    setText(text) {
      scanned = false;
      state.setState({ step: "edit", text, problem: null }, true);
    },
    review,
    async add() {
      const current = state.getState();
      if (current.step !== "review") return;
      const { rows } = current;
      state.setState({ step: "adding", rows }, true);
      const stop = new AbortController();
      stopping = stop;
      await deps.attempt(async (sessionSignal) => {
        const end = () => stop.abort();
        sessionSignal.addEventListener("abort", end, { once: true });
        if (sessionSignal.aborted) end();
        for (const { host } of rows) {
          if (stop.signal.aborted) {
            setResult(host, { status: "notAdded" });
            continue;
          }
          setResult(host, { status: "connecting" });
          setResult(host, await addHost(host, stop.signal));
        }
        sessionSignal.removeEventListener("abort", end);
      });
      const added = state.getState();
      if (added.step === "adding") state.setState({ ...added, step: "done" }, true);
    },
    stop: () => stopping?.abort(),
    edit() {
      const current = state.getState();
      if (current.step === "edit" || current.step === "adding") return;
      const open = current.rows.filter(({ result }) => needsCorrection(result));
      const text = open.map(({ host }) => host.line).join("\n");
      state.setState({ step: "edit", text, problem: null }, true);
    },
  };
}

export function needsCorrection(result: HostImportResult | null): boolean {
  if (result === null) return true;
  if (result.status === "unreachable") return !result.kept;
  return result.status === "rejected" || result.status === "notAdded";
}
