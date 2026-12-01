import { Parser } from "htmlparser2";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentProvider,
} from "../../agent-sdk-types.js";
import { splitMultiSelectAnswer } from "../question-card-answer.js";

/**
 * OMP 19.4 hands the whole `ask` form to the RPC host in one `form` request and
 * expects `{ data }` back: each field's name mapped to its value (an array for a
 * checkbox group or `<select multiple>`), and each `<booldeck>` card's name
 * mapped to true or false. This reads the form the way OMP's
 * `tools/html-form/parse.ts` does, as far as a question card can show it, and
 * builds that data from the card's answers.
 */

interface FormOption {
  value: string;
  label: string;
  checked: boolean;
  disabled: boolean;
}

interface FormChoiceField {
  kind: "choice";
  name: string;
  /** A checkbox group of more than one box, or `<select multiple>`: OMP takes an array. */
  multi: boolean;
  /** A `<select>`, which keeps to its options. */
  select: boolean;
  /** A lone checkbox, which OMP answers with its value or nothing. */
  toggle: boolean;
  /** OMP accepts a typed value outside the options. */
  other: boolean;
  required: boolean;
  label: string;
  context: string;
  options: FormOption[];
}

interface FormTextField {
  kind: "text";
  name: string;
  required: boolean;
  label: string;
  context: string;
  value: string;
  placeholder: string;
}

interface FormCard {
  kind: "card";
  name: string;
  text: string;
  yes: string;
  no: string;
}

type FormEntry = FormChoiceField | FormTextField | FormCard;

export interface AskFormDialog {
  entries: FormEntry[];
  /** The card header of each entry, in entry order. */
  headers: string[];
  /** For each entry, the card label of each option, mapped to what OMP receives. */
  optionValues: Array<Map<string, string>>;
}

const RECOMMENDED_SUFFIX = " (Recommended)";
const FALLBACK_TITLE = "Question";

/** Subtrees OMP reads nothing from. */
const SKIPPED_TAGS: Record<string, true> = {
  button: true,
  head: true,
  iframe: true,
  link: true,
  meta: true,
  noscript: true,
  script: true,
  style: true,
  svg: true,
  template: true,
  title: true,
};

/** Elements that end one run of text and start the next. */
const BLOCK_TAGS: Record<string, true> = {
  address: true,
  article: true,
  aside: true,
  blockquote: true,
  dd: true,
  details: true,
  div: true,
  dl: true,
  dt: true,
  fieldset: true,
  figcaption: true,
  figure: true,
  footer: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  header: true,
  hr: true,
  legend: true,
  li: true,
  main: true,
  nav: true,
  ol: true,
  p: true,
  pre: true,
  section: true,
  summary: true,
  table: true,
  td: true,
  th: true,
  tr: true,
  ul: true,
};

const IGNORED_INPUT_TYPES: Record<string, true> = {
  button: true,
  file: true,
  image: true,
  reset: true,
  submit: true,
};

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function humanize(name: string): string {
  return name.replace(/[_-]+/g, " ").trim();
}

function readControlIds(html: string): Set<string> {
  const ids = new Set<string>();
  const parser = new Parser({
    onopentag(tag, attributes) {
      if ((tag === "input" || tag === "select" || tag === "textarea") && attributes.id) {
        ids.add(attributes.id);
      }
    },
  });
  parser.end(html);
  return ids;
}

function hasForm(html: string): boolean {
  let found = false;
  const parser = new Parser({
    onopentag(tag) {
      if (tag === "form") found = true;
    },
  });
  parser.end(html);
  return found;
}

type Labelled = FormChoiceField | FormTextField | FormOption;

/** One pass over the form's HTML, in document order. */
class AskFormReader {
  readonly entries: FormEntry[] = [];
  private readonly groups = new Map<string, FormChoiceField>();
  private readonly forLabels = new Map<string, string>();
  private readonly controlsById = new Map<string, Labelled>();
  /** Text blocks since the last field, which introduce the next one. */
  private readonly context: string[] = [];
  private inScope: boolean;
  private formDone = false;
  private skippedDepth = 0;
  private text = "";
  private label: { text: string; forId: string | undefined; targets: Labelled[] } | null = null;
  private select: FormChoiceField | null = null;
  private option: {
    value: string | undefined;
    text: string;
    checked: boolean;
    disabled: boolean;
  } | null = null;
  private textarea: FormTextField | null = null;
  private deck: { yes: string; no: string } | null = null;
  private card: FormCard | null = null;

  constructor(
    private readonly controlIds: Set<string>,
    private readonly scopedToForm: boolean,
  ) {
    this.inScope = !scopedToForm;
  }

  openTag(tag: string, attributes: Record<string, string>): void {
    if (this.skippedDepth > 0 || SKIPPED_TAGS[tag]) {
      this.skippedDepth += 1;
      return;
    }
    if (tag === "form") {
      // OMP reads the first form only, and nothing outside it.
      if (this.scopedToForm && !this.formDone) this.inScope = true;
      return;
    }
    if (!this.inScope) return;
    if (BLOCK_TAGS[tag]) this.flushText();
    // OMP reads no controls inside a deck.
    if (this.openContent(tag, attributes) || this.deck) return;
    this.openControl(tag, attributes);
  }

  readText(data: string): void {
    if (this.skippedDepth > 0 || !this.inScope) return;
    if (this.option) this.option.text += data;
    else if (this.textarea) this.textarea.value += data;
    else if (this.label) this.label.text += data;
    else this.text += data;
  }

  closeTag(tag: string): void {
    if (this.skippedDepth > 0) {
      this.skippedDepth -= 1;
      return;
    }
    if (tag === "form" && this.inScope && this.scopedToForm) {
      this.flushText();
      this.inScope = false;
      this.formDone = true;
      return;
    }
    if (!this.inScope) return;
    switch (tag) {
      case "option":
        this.closeOption();
        return;
      case "select":
        this.closeSelect();
        return;
      case "textarea":
        if (this.textarea) this.textarea.value = this.textarea.value.replace(/^\r?\n/, "");
        this.textarea = null;
        return;
      case "label":
        this.closeLabel();
        return;
      case "card":
        this.closeCard();
        return;
      case "booldeck":
        this.deck = null;
        return;
      default:
        if (BLOCK_TAGS[tag]) this.flushText();
    }
  }

  finish(): FormEntry[] {
    for (const [id, labelText] of this.forLabels) {
      const control = this.controlsById.get(id);
      if (control && !control.label && labelText) control.label = labelText;
    }
    for (const entry of this.entries) {
      if (entry.kind !== "choice" || entry.select) continue;
      // A lone checkbox is a yes/no. A group of two or more takes a typed answer unless it
      // already offers an "Other" option.
      if (entry.multi && entry.options.length === 1) {
        entry.multi = false;
        entry.toggle = true;
        entry.label ||= entry.options[0]!.label;
      }
      entry.other =
        entry.options.length >= 2 &&
        !entry.options.some((candidate) => /^\s*other\b/i.test(candidate.label));
    }
    return this.entries;
  }

  private openContent(tag: string, attributes: Record<string, string>): boolean {
    switch (tag) {
      case "br":
        this.text += "\n";
        return true;
      case "img": {
        const alt = collapse(attributes.alt ?? "");
        if (alt) this.text += ` ${alt} `;
        return true;
      }
      case "booldeck":
        this.deck = {
          yes: collapse(attributes.yes ?? "") || "Yes",
          no: collapse(attributes.no ?? "") || "No",
        };
        return true;
      case "card":
        if (!this.deck) return false;
        this.card = {
          kind: "card",
          name: attributes.name ?? "",
          text: this.takeContext(),
          yes: collapse(attributes.yes ?? "") || this.deck.yes,
          no: collapse(attributes.no ?? "") || this.deck.no,
        };
        return true;
      default:
        return false;
    }
  }

  private openControl(tag: string, attributes: Record<string, string>): void {
    switch (tag) {
      case "label":
        this.flushText();
        this.label = { text: "", forId: attributes.for, targets: [] };
        return;
      case "input":
        this.addInput(attributes);
        return;
      case "select":
        this.select = {
          kind: "choice",
          name: attributes.name ?? "",
          multi: "multiple" in attributes,
          select: true,
          toggle: false,
          other: false,
          required: "required" in attributes,
          label: attributes["aria-label"] ?? attributes.title ?? "",
          context: "",
          options: [],
        };
        this.addField(this.select, attributes.id);
        return;
      case "option":
        if (!this.select) return;
        this.option = {
          value: attributes.value,
          text: "",
          checked: "selected" in attributes,
          disabled: "disabled" in attributes,
        };
        return;
      case "textarea":
        this.textarea = {
          kind: "text",
          name: attributes.name ?? "",
          required: "required" in attributes,
          label: attributes["aria-label"] ?? attributes.title ?? "",
          context: "",
          value: "",
          placeholder: collapse(attributes.placeholder ?? ""),
        };
        this.addField(this.textarea, attributes.id);
    }
  }

  private addInput(attributes: Record<string, string>): void {
    const type = (attributes.type ?? "text").toLowerCase();
    if (IGNORED_INPUT_TYPES[type] || type === "hidden") return;
    const name = attributes.name ?? "";
    const required = "required" in attributes;
    if (type !== "radio" && type !== "checkbox") {
      this.addField(
        {
          kind: "text",
          name,
          required,
          label: attributes["aria-label"] ?? attributes.title ?? "",
          context: "",
          value: attributes.value ?? "",
          placeholder: collapse(attributes.placeholder ?? ""),
        },
        attributes.id,
      );
      return;
    }
    const key = `${type}\0${name}`;
    let group = this.groups.get(key);
    if (!group) {
      group = {
        kind: "choice",
        name,
        multi: type === "checkbox",
        select: false,
        toggle: false,
        other: false,
        required,
        label: "",
        context: "",
        options: [],
      };
      this.groups.set(key, group);
      group.context = this.takeContext();
      this.entries.push(group);
    }
    group.required ||= required;
    const option: FormOption = {
      value: attributes.value ?? "on",
      label: attributes["aria-label"] ?? attributes.title ?? "",
      checked: "checked" in attributes,
      disabled: "disabled" in attributes,
    };
    group.options.push(option);
    this.label?.targets.push(option);
    if (attributes.id) this.controlsById.set(attributes.id, option);
  }

  private addField(field: FormChoiceField | FormTextField, id: string | undefined): void {
    field.context = this.takeContext();
    this.entries.push(field);
    this.label?.targets.push(field);
    if (id) this.controlsById.set(id, field);
  }

  private closeOption(): void {
    const { option, select } = this;
    if (!option || !select) return;
    const optionText = collapse(option.text);
    select.options.push({
      value: option.value ?? optionText,
      label: optionText,
      checked: option.checked,
      disabled: option.disabled,
    });
    this.option = null;
  }

  private closeSelect(): void {
    const { select } = this;
    if (!select) return;
    // A single select always has a value: OMP checks the first enabled option.
    if (!select.multi && !select.options.some((entry) => entry.checked)) {
      const first = select.options.find((entry) => !entry.disabled);
      if (first) first.checked = true;
    }
    this.select = null;
  }

  private closeLabel(): void {
    const { label } = this;
    if (!label) return;
    const labelText = collapse(label.text);
    if (label.targets.length > 0) {
      for (const target of label.targets) target.label = labelText || target.label;
    } else if (label.forId && this.controlIds.has(label.forId)) {
      this.forLabels.set(label.forId, labelText);
    } else if (labelText) {
      this.context.push(labelText);
    }
    this.label = null;
  }

  private closeCard(): void {
    if (!this.card) return;
    this.flushText();
    this.entries.push(this.card);
    this.card = null;
  }

  private flushText(): void {
    const block = collapse(this.text);
    this.text = "";
    if (!block) return;
    if (this.card) this.card.text = this.card.text ? `${this.card.text}\n\n${block}` : block;
    else this.context.push(block);
  }

  private takeContext(): string {
    this.flushText();
    const value = this.context.join("\n\n");
    this.context.length = 0;
    return value;
  }
}

export function parseAskFormDialog(html: string): AskFormDialog {
  const reader = new AskFormReader(readControlIds(html), hasForm(html));
  const parser = new Parser(
    {
      onopentag: (tag, attributes) => reader.openTag(tag, attributes),
      ontext: (data) => reader.readText(data),
      onclosetag: (tag) => reader.closeTag(tag),
    },
    { decodeEntities: true },
  );
  parser.end(html);
  const entries = reader.finish();
  return {
    entries,
    headers: uniqueHeaders(entries),
    optionValues: entries.map((entry) => cardOptions(entry).values),
  };
}

function uniqueHeaders(entries: FormEntry[]): string[] {
  const seen = new Map<string, number>();
  return entries.map((entry, index) => {
    const base = entry.name.trim() || `field ${index + 1}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base} (${count})`;
  });
}

/** The card's option labels, and what OMP receives for each. */
function cardOptions(entry: FormEntry): { labels: string[]; values: Map<string, string> } {
  const values = new Map<string, string>();
  if (entry.kind === "text") return { labels: [], values };
  if (entry.kind === "card") {
    values.set(entry.yes, "true");
    values.set(entry.no, "false");
    return { labels: [entry.yes, entry.no], values };
  }
  if (entry.toggle) {
    const [box] = entry.options;
    const yes = box?.checked ? `Yes${RECOMMENDED_SUFFIX}` : "Yes";
    values.set(yes, box?.value ?? "on");
    values.set("No", "");
    return { labels: [yes, "No"], values };
  }
  const labels: string[] = [];
  for (const candidate of entry.options) {
    if (candidate.disabled) continue;
    let text = candidate.label || candidate.value;
    if (candidate.checked) text += RECOMMENDED_SUFFIX;
    let unique = text;
    for (let suffix = 2; values.has(unique); suffix += 1) unique = `${text} (${suffix})`;
    values.set(unique, candidate.value);
    labels.push(unique);
  }
  return { labels, values };
}

function questionText(entry: FormEntry): string {
  if (entry.kind === "card") return entry.text || humanize(entry.name) || FALLBACK_TITLE;
  const parts = [entry.context, entry.label].filter((part) => part.trim() !== "");
  return parts.join("\n\n") || humanize(entry.name) || FALLBACK_TITLE;
}

function defaultValues(field: FormChoiceField): string[] {
  return field.options
    .filter((entry) => entry.checked && !entry.disabled)
    .map((entry) => entry.value);
}

interface CardQuestion {
  question: string;
  header: string;
  options: Array<{ label: string }>;
  multiSelect: boolean;
  allowOther?: true;
  allowEmpty?: true;
  placeholder?: string;
}

function cardQuestion(entry: FormEntry, header: string): CardQuestion {
  const question: CardQuestion = {
    question: questionText(entry),
    header,
    options: cardOptions(entry).labels.map((label) => ({ label })),
    multiSelect: entry.kind === "choice" && entry.multi,
  };
  if (entry.kind === "text") {
    const placeholder = entry.placeholder || entry.value;
    if (placeholder) question.placeholder = placeholder;
    if (!entry.required || entry.value !== "") question.allowEmpty = true;
    return question;
  }
  if (entry.kind === "card") {
    question.allowEmpty = true;
    return question;
  }
  if (entry.other) question.allowOther = true;
  // An unanswered field keeps what the form preselected.
  if (entry.toggle || !entry.required || defaultValues(entry).length > 0)
    question.allowEmpty = true;
  return question;
}

export function mapAskFormDialogRequest(input: {
  id: string;
  provider: AgentProvider;
  form: AskFormDialog;
}): AgentPermissionRequest {
  const { form } = input;
  const questions: CardQuestion[] = form.entries.map((entry, index) =>
    cardQuestion(entry, form.headers[index]!),
  );
  if (questions.length === 0) {
    questions.push({
      question: FALLBACK_TITLE,
      header: "Response",
      options: [{ label: "Submit" }],
      multiSelect: false,
    });
  }
  return {
    id: input.id,
    provider: input.provider,
    name: "OMP ask",
    kind: "question",
    title: questions[0]!.question.split("\n")[0]!.trim() || FALLBACK_TITLE,
    input: { questions },
    metadata: { ompAskForm: true },
  };
}

/** What OMP receives for one choice field, or undefined to leave it unset. */
function choiceValue(
  field: FormChoiceField,
  answer: string | undefined,
  values: Map<string, string>,
): unknown {
  const defaults = defaultValues(field);
  if (field.toggle) {
    const value = answer === undefined ? defaults[0] : values.get(answer);
    return value === "" ? undefined : value;
  }
  if (field.multi) {
    if (answer === undefined) return defaults;
    const { selected, custom } = splitMultiSelectAnswer(answer, [...values.keys()]);
    const picked = selected.map((label) => values.get(label)!);
    return custom !== null && field.other ? [...picked, custom] : picked;
  }
  if (answer === undefined || answer.trim() === "") return defaults[0];
  return values.get(answer) ?? (field.other ? answer.trim() : undefined);
}

function entryValue(
  entry: FormEntry,
  answer: string | undefined,
  values: Map<string, string>,
): unknown {
  if (entry.kind === "text") return answer ? answer : entry.value;
  if (entry.kind === "card") {
    const picked = answer === undefined ? undefined : values.get(answer);
    return picked === undefined ? undefined : picked === "true";
  }
  return choiceValue(entry, answer, values);
}

/** The `{ data }` OMP's form request expects, or a cancel when the card was dismissed. */
export function buildAskFormDialogResponse(
  form: AskFormDialog,
  response: AgentPermissionResponse,
): { data: Record<string, unknown> } | { cancelled: true } {
  if (response.behavior !== "allow") return { cancelled: true };
  const answers = response.updatedInput?.answers;
  const answerRecord =
    typeof answers === "object" && answers !== null ? (answers as Record<string, unknown>) : {};
  const data: Record<string, unknown> = {};
  form.entries.forEach((entry, index) => {
    if (!entry.name) return;
    const answer = answerRecord[form.headers[index]!];
    const value = entryValue(
      entry,
      typeof answer === "string" ? answer : undefined,
      form.optionValues[index]!,
    );
    if (value !== undefined) data[entry.name] = value;
  });
  return { data };
}
