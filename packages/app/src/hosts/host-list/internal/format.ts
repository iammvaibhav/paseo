import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { buildDirectConnectionUri, isPairingLink } from "@/components/direct-connection-host";
import {
  directEndpoint,
  parseConnectionUri,
  parseHostPort,
  parseRelayConnectionUri,
  readDirectInviteLink,
  serializeConnectionUriForStorage,
} from "@/utils/daemon-endpoints";

/**
 * Hosts as text, one per line, to move them between devices or to write by hand:
 *
 *     tcp://10.0.0.5:6767?password=secret#Laptop
 *
 * The address is a connection link as the direct connection form and Pair or invite know it. A name
 * goes after `#`, or in front of the address. Blank lines and lines starting with `#` say nothing.
 * The text holds logins, so it is never logged and nothing here quotes a line back.
 */
export interface ListedHost {
  name: string | null;
  /** What to show for the address. Never holds the login. */
  address: string;
  target: ListedHostTarget;
  /** The line that says exactly this, login included. */
  line: string;
}

export type ListedHostTarget =
  | { kind: "direct"; endpoint: string; useTls: boolean; password?: string; invite?: string }
  | { kind: "relay"; link: string };

export interface HostList {
  hosts: ListedHost[];
  /** Numbers of the lines that name no host, counted from 1. */
  unreadableLines: number[];
}

const DEFAULT_PORT = "6767";
const LINK = /^(.*?)\s*\b((?:tcp|relay|https?|wss?):\/\/.*)$/i;
const BARE_ADDRESS = /^(?:(.*)\s)?(\S+:\d+\S*)$/;

export function parseHostList(text: string): HostList {
  const byTarget = new Map<string, ListedHost>();
  const unreadableLines: number[] = [];
  for (const [index, raw] of text.split(/\r\n|\r|\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const host = parseLine(line);
    // The same address again is the same host; the later line wins.
    if (host) byTarget.set(`${host.target.kind}:${host.address}`, host);
    else unreadableLines.push(index + 1);
  }
  return { hosts: [...byTarget.values()], unreadableLines };
}

export function listedDirectHost(
  name: string | null,
  target: Omit<Extract<ListedHostTarget, { kind: "direct" }>, "kind">,
): ListedHost {
  const { endpoint, useTls, password, invite } = target;
  const link = serializeConnectionUriForStorage({
    ...parseHostPort(endpoint),
    useTls,
    password,
    invite,
  });
  return {
    name,
    address: endpoint,
    target: { kind: "direct", ...target },
    line: withName(link, name),
  };
}

export function listedRelayHost(name: string | null, link: string): ListedHost {
  const { serverId, relay } = readOffer(link);
  return {
    name,
    address: `${relay.endpoint}/${serverId}`,
    target: { kind: "relay", link },
    // The fragment of a `#offer=` link is the offer, so its name goes in front.
    line: link.includes("#") ? [name, link].filter(Boolean).join(" ") : withName(link, name),
  };
}

function withName(link: string, name: string | null): string {
  return name ? `${link}#${encodeURIComponent(name)}` : link;
}

function parseLine(line: string): ListedHost | null {
  const match = LINK.exec(line) ?? BARE_ADDRESS.exec(line);
  const link = match?.[2];
  if (!link) return null;
  const leadingName = (match[1] ?? "").replace(/[\s:=,;-]+$/, "").trim();
  try {
    if (/#(?:offer|connect)=/.test(link)) return listedRelayHost(leadingName || null, link);
    const [address = "", fragment = ""] = splitOnce(link, "#");
    const name = leadingName || decodeName(fragment) || null;
    if (isPairingLink(address)) return listedRelayHost(name, address);
    return listedDirectHost(name, readDirectTarget(address));
  } catch {
    return null;
  }
}

function readOffer(link: string) {
  const offer = link.includes("#offer=")
    ? parseConnectionOfferFromUrl(link)
    : parseRelayConnectionUri(link).offer;
  if (!offer) throw new Error("The link has no offer");
  return offer;
}

function readDirectTarget(link: string) {
  const invited = readDirectInviteLink(link);
  if (invited.status === "invalid") throw new Error("The invite cannot be read");
  if (invited.status === "valid") {
    const { endpoint, useTls, invite, password } = invited;
    return { endpoint, useTls, invite, ...(password ? { password } : {}) };
  }
  const parsed = parseConnectionUri(
    buildDirectConnectionUri(
      { host: link, port: DEFAULT_PORT, useTls: false, password: "" },
      { hostRequired: "Host is required", invalidPort: "Port is invalid" },
    ),
  );
  return {
    endpoint: directEndpoint(parsed),
    useTls: parsed.useTls,
    ...(parsed.password ? { password: parsed.password } : {}),
  };
}

function splitOnce(text: string, separator: string): [string, string] {
  const index = text.indexOf(separator);
  return index === -1 ? [text, ""] : [text.slice(0, index), text.slice(index + 1)];
}

function decodeName(fragment: string): string {
  try {
    return decodeURIComponent(fragment).trim();
  } catch {
    return fragment.trim();
  }
}
