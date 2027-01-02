/** Marks for the web keyboard handler: the list, its rows by topic, and the search field. */
export const TOPIC_LIST_DATASET = { topicList: "true" };
export const TOPIC_SEARCH_DATASET = { topicSearch: "true" };
export const topicRowDataset = (topicId: string) => ({ topicRow: topicId });

export interface TopicListKeysInput {
  active: boolean;
  /** Leaves the open topic. Returns false when the list is already on screen. */
  onEscape(): boolean;
}

// Arrow keys between rows need DOM focus. Elsewhere a hardware keyboard moves focus itself.
export function useTopicListKeys(_input: TopicListKeysInput): void {}

export function focusTopicRow(_topicId: string): void {}
