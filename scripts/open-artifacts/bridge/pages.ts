import { linkToAgent } from "./maker.ts";
import { withPagePadding } from "./page-padding.ts";
import type { Paseo } from "./paseo.ts";
import type { Site } from "./site.ts";
import type { BridgeStore, SavedPage } from "./store.ts";

/** A page from a chat, as the app sends it. */
export interface ShownPage extends Omit<SavedPage, "artifactId"> {
  title: string;
  html: string;
}

const PAGE_TYPE = "open-artifacts://type/page";

/** Turns `show_page` pages into artifacts: one per page, whatever version of it is saved. */
export class Pages {
  /** Saves on their way, so two taps on two devices make one artifact. */
  private readonly saving = new Map<string, Promise<SavedPage>>();
  private readonly site: Site;
  private readonly paseo: Paseo;
  private readonly store: BridgeStore;

  constructor(options: { site: Site; paseo: Paseo; store: BridgeStore }) {
    this.site = options.site;
    this.paseo = options.paseo;
    this.store = options.store;
  }

  /** What this agent's pages are saved as. An artifact he deleted counts as not saved. */
  async saved(agentId: string): Promise<SavedPage[]> {
    const pages = this.store.savedPages(agentId);
    if (pages.length === 0) return [];
    const existing = new Set((await this.site.listArtifacts()).map(({ id }) => id));
    return pages.filter(({ artifactId }) => existing.has(artifactId));
  }

  async save(page: ShownPage): Promise<SavedPage> {
    const key = JSON.stringify([page.agentId, page.name]);
    const before = this.saving.get(key) ?? Promise.resolve();
    const save = before.catch(() => null).then(() => this.write(page));
    this.saving.set(key, save);
    return save.finally(() => {
      if (this.saving.get(key) === save) this.saving.delete(key);
    });
  }

  private async write(page: ShownPage): Promise<SavedPage> {
    const { agentId, name, version, shownAt } = page;
    const existing = (await this.saved(agentId)).find((saved) => saved.name === name);
    if (existing?.version === version) return existing;
    const artifactId = existing?.artifactId ?? (await this.create(page));
    await this.site.callTool("Artifact", {
      action: "publish",
      url: `open-artifacts://artifact/${artifactId}`,
      files: { "index.html": withPagePadding(page.html) },
    });
    const saved = { agentId, name, artifactId, version, shownAt };
    this.store.savePage(saved);
    return saved;
  }

  private async create({ title, agentId }: ShownPage): Promise<string> {
    const created = await this.site.callTool("Artifact", {
      action: "publish",
      title,
      type_url: PAGE_TYPE,
      capabilities: { comments: true },
    });
    const artifactId = String(created.url).split("/").at(-1) as string;
    await linkToAgent({ paseo: this.paseo, store: this.store }, artifactId, agentId);
    return artifactId;
  }
}
