/**
 * Makes the hosts of a run switch to the new version together: each one builds and unpacks, then
 * waits here until every other one is ready too. A host that fails or goes offline before that is
 * left behind and holds nobody up.
 */
export class SwitchGate {
  private readonly preparing: Set<string>;
  private readonly ready: string[] = [];
  private readonly announce: (ready: readonly string[]) => Promise<void>;
  private readonly opened = Promise.withResolvers<void>();

  /** `announce` runs once, when the last host is ready. The gate opens when it is done. */
  constructor(hosts: readonly string[], announce: (ready: readonly string[]) => Promise<void>) {
    this.preparing = new Set(hosts);
    this.announce = announce;
  }

  /** The host is ready. Resolves when it may switch. */
  pass(host: string): Promise<void> {
    if (this.preparing.has(host)) this.ready.push(host);
    this.leave(host);
    return this.opened.promise;
  }

  /** The host does not switch in this run. Does nothing once it is ready. */
  leave(host: string): void {
    const wasLast = this.preparing.delete(host) && this.preparing.size === 0;
    if (!wasLast || this.ready.length === 0) return;
    void this.announce(this.ready).then(this.opened.resolve, this.opened.reject);
  }
}
