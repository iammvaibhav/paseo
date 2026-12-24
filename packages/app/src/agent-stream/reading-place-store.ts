/** Where a reader left a chat: a row, and how far below its top the viewport started. */
export interface ReadingPlace {
  rowId: string;
  offset: number;
}

const MAX_PLACES = 200;

/**
 * The place each chat was left at, by agent id. A workspace pane unmounts a chat once more than
 * a few tabs are open, so the place has to live outside the viewport. No entry means the reader
 * was following the newest message, and the chat opens there. In memory only: an app reload
 * opens every chat at its end.
 */
class ReadingPlaceStore {
  private readonly places = new Map<string, ReadingPlace>();

  get(agentId: string): ReadingPlace | null {
    return this.places.get(agentId) ?? null;
  }

  set(agentId: string, place: ReadingPlace | null): void {
    // Re-insert so the Map's order is least recently left first.
    this.places.delete(agentId);
    if (!place) return;
    this.places.set(agentId, place);
    if (this.places.size > MAX_PLACES) {
      const oldest = this.places.keys().next().value;
      if (oldest !== undefined) this.places.delete(oldest);
    }
  }
}

export const readingPlaceStore = new ReadingPlaceStore();
