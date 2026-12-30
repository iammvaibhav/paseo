import { buildConnectionOffer, encodeConnectionOffer } from "@getpaseo/protocol/connection-offer";
import { describe, expect, it } from "vitest";
import { listedDirectHost, parseHostList } from "./format";

const OFFER_LINK = `https://app.paseo.sh/#offer=${encodeConnectionOffer(
  buildConnectionOffer({
    serverId: "srv_offer",
    daemonPublicKeyB64: "daemon-key",
    endpoint: "relay.paseo.test:443",
  }),
)}`;
const RELAY_LINK = "relay://relay.paseo.test:443/srv_abc?key=daemon-key&ssl=true";

function read(text: string) {
  return parseHostList(text).hosts.map(({ name, target }) => ({ name, target }));
}

function direct(endpoint: string, login: { password?: string; invite?: string } = {}) {
  return { kind: "direct", endpoint, useTls: false, ...login };
}

describe("reading a host list", () => {
  it("takes a name after the address, before it, or none", () => {
    expect(
      read(
        [
          "tcp://10.0.0.1:6767?password=a#Work%20laptop",
          "Home server: tcp://10.0.0.2:6767?password=b",
          "tcp://10.0.0.3:6767",
          "nas 10.0.0.4:7000",
        ].join("\r\n"),
      ),
    ).toEqual([
      { name: "Work laptop", target: direct("10.0.0.1:6767", { password: "a" }) },
      { name: "Home server", target: direct("10.0.0.2:6767", { password: "b" }) },
      { name: null, target: direct("10.0.0.3:6767") },
      { name: "nas", target: direct("10.0.0.4:7000") },
    ]);
  });

  it("reads invites, TLS, IPv6 and the default port", () => {
    expect(
      read("tcp://h:6767?invite=tok#A\ntcp://h2:7443?ssl=true\ntcp://[::1]:7000\ntcp://bare"),
    ).toEqual([
      { name: "A", target: direct("h:6767", { invite: "tok" }) },
      { name: null, target: { kind: "direct", endpoint: "h2:7443", useTls: true } },
      { name: null, target: direct("[::1]:7000") },
      { name: null, target: direct("bare:6767") },
    ]);
  });

  it("reads both kinds of pairing link", () => {
    expect(read(`Phone ${OFFER_LINK}\n${RELAY_LINK}#Desk`)).toEqual([
      { name: "Phone", target: { kind: "relay", link: OFFER_LINK } },
      { name: "Desk", target: { kind: "relay", link: RELAY_LINK } },
    ]);
  });

  it("keeps one entry per address, the last one written", () => {
    expect(read("tcp://h:6767?password=old\ntcp://h:6767?password=new")).toEqual([
      { name: null, target: direct("h:6767", { password: "new" }) },
    ]);
  });

  it("numbers the lines it cannot read and skips blank lines and comments", () => {
    const list = parseHostList(
      "# my hosts\n\nnonsense\ntcp://h:6767\ntcp://h:99999\ntcp://h:1?invite=",
    );
    expect(list.hosts.map(({ address }) => address)).toEqual(["h:6767"]);
    expect(list.unreadableLines).toEqual([3, 5, 6]);
  });

  it("writes a line that reads back the same, whatever the password and name hold", () => {
    const written = listedDirectHost("Büro #1 & co", {
      endpoint: "10.0.0.1:6767",
      useTls: true,
      password: "a+b c&d#e%f=ü",
    });
    expect(parseHostList(written.line).hosts).toEqual([written]);
    const relay = parseHostList(`Phone ${OFFER_LINK}`).hosts;
    expect(parseHostList(relay[0]!.line).hosts).toEqual(relay);
  });

  it("never shows a login in the address", () => {
    const { hosts } = parseHostList(
      `tcp://h:6767?password=hunter2#A\n${RELAY_LINK}&password=hunter2&invite=tok`,
    );
    expect(hosts.map(({ address }) => address)).toEqual(["h:6767", "relay.paseo.test:443/srv_abc"]);
  });
});
