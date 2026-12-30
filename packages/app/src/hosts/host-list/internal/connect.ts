import type { HostRuntimeStore, PairingOutcome } from "@/runtime/host-runtime";
import type { ListedHost } from "./format";

export type HostListRuntime = Pick<HostRuntimeStore, "beginLinkPairing" | "renameHost">;

/**
 * Signs in to a listed host and saves it. The host says who it is, so one that is saved already is
 * updated rather than added again.
 */
export async function connectListedHost(
  runtime: HostListRuntime,
  { target, name }: ListedHost,
  options: {
    /** The list was scanned, so a login it brings asks before replacing a saved one. */
    scanned?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<PairingOutcome> {
  const { scanned = false, signal } = options;
  const pairing = runtime.beginLinkPairing();
  const pair = (): Promise<PairingOutcome> => {
    if (target.kind === "relay") {
      return scanned
        ? pairing.submitExternal(target.link, signal)
        : pairing.submit(target.link, undefined, signal);
    }
    return pairing.submitDirect(target, target.password, signal);
  };
  const outcome = await pair();
  if (outcome.status === "connected" && name && outcome.profile.label !== name) {
    await runtime.renameHost(outcome.serverId, name);
  }
  return outcome;
}
