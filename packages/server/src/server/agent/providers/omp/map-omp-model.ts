import type {
  AgentModelDefinition,
  AgentProvider,
  AgentSelectOption,
} from "../../agent-sdk-types.js";
import { modelDisplayLabel } from "../model-label.js";
import { OmpThinkingLevelSchema, type OmpModel, type OmpThinkingLevel } from "./rpc-types.js";

export const DEFAULT_OMP_THINKING_LEVEL: OmpThinkingLevel = "medium";

export const OMP_THINKING_OPTIONS: ReadonlyArray<{
  id: OmpThinkingLevel;
  label: string;
  description: string;
  isDefault?: boolean;
}> = [
  { id: "off", label: "Off", description: "No extra reasoning" },
  { id: "auto", label: "Auto", description: "OMP picks the effort each turn" },
  { id: "minimal", label: "Minimal", description: "Light reasoning" },
  { id: "low", label: "Low", description: "Faster reasoning" },
  { id: "medium", label: "Medium", description: "Balanced reasoning", isDefault: true },
  { id: "high", label: "High", description: "Deeper reasoning" },
  { id: "xhigh", label: "XHigh", description: "Extra-high reasoning" },
  { id: "max", label: "Max", description: "Maximum reasoning" },
  { id: "persistent", label: "Persistent", description: "Long-running reasoning" },
] as const;

/**
 * Canonical effort order: minimal < low < medium < high < xhigh < max < persistent. A requested
 * `persistent` the model does not offer clamps down to its highest effort.
 */
const OMP_EFFORT_ORDER: readonly OmpThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
];

function mapThinkingOption(
  option: (typeof OMP_THINKING_OPTIONS)[number],
  isDefault?: boolean,
): AgentSelectOption {
  const mapped: AgentSelectOption = {
    id: option.id,
    label: option.label,
    description: option.description,
  };
  if (isDefault ?? option.isDefault) {
    mapped.isDefault = true;
  }
  return mapped;
}

export function mapOmpModel(
  model: OmpModel,
  provider: AgentProvider,
  settingsDefault: OmpThinkingLevel | null,
): AgentModelDefinition {
  const { thinkingOptions, defaultThinkingOptionId } = resolveOmpThinkingConfig(
    model,
    settingsDefault,
  );
  return {
    provider,
    id: `${model.provider}/${model.id}`,
    label: modelDisplayLabel(model),
    description: `${model.provider}/${model.id}`,
    metadata: {
      provider: model.provider,
      modelId: model.id,
    },
    thinkingOptions,
    defaultThinkingOptionId,
  };
}

function resolveOmpThinkingConfig(
  model: OmpModel,
  settingsDefault: OmpThinkingLevel | null,
): {
  thinkingOptions: AgentSelectOption[] | undefined;
  defaultThinkingOptionId: string | undefined;
} {
  if (!model.reasoning) {
    return { thinkingOptions: undefined, defaultThinkingOptionId: undefined };
  }
  const efforts = model.thinking?.efforts;
  const recognized = OMP_THINKING_OPTIONS.filter(
    (option) => option.id !== "auto" && option.id !== "off" && efforts?.includes(option.id),
  );
  if (!efforts || efforts.length === 0 || recognized.length === 0) {
    // Older omp versions don't report per-model thinking config, or all reported
    // efforts are unrecognized; expose the full set. Persistent requires explicit
    // model support, so the full set leaves it out.
    const fullSet = OMP_THINKING_OPTIONS.filter((option) => option.id !== "persistent");
    const defaultThinkingOptionId = clampThinkingDefault(
      requestedThinkingDefault(model, settingsDefault),
      fullSet.filter((option) => option.id !== "auto" && option.id !== "off"),
    );
    return {
      thinkingOptions: fullSet.map((option) =>
        mapThinkingOption(option, option.id === defaultThinkingOptionId),
      ),
      defaultThinkingOptionId,
    };
  }
  // `auto` and `off` are session-level OMP modes, never per-model efforts, so
  // models do not list them; every reasoning model offers both plus its efforts.
  const options = [OMP_THINKING_OPTIONS[0]!, OMP_THINKING_OPTIONS[1]!, ...recognized];
  const defaultThinkingOptionId = clampThinkingDefault(
    requestedThinkingDefault(model, settingsDefault),
    recognized,
  );
  return {
    thinkingOptions: options.map((option) =>
      mapThinkingOption(option, option.id === defaultThinkingOptionId),
    ),
    defaultThinkingOptionId,
  };
}

/**
 * An explicit `defaultThinkingLevel` wins over the model's catalog default so
 * `auto` applies to every model; without one, the catalog default, then omp's
 * built-in `high`.
 */
function requestedThinkingDefault(
  model: OmpModel,
  settingsDefault: OmpThinkingLevel | null,
): OmpThinkingLevel {
  if (settingsDefault) return settingsDefault;
  const parsed = OmpThinkingLevelSchema.safeParse(model.thinking?.defaultLevel);
  return parsed.success ? parsed.data : "high";
}

function clampThinkingDefault(
  requested: OmpThinkingLevel,
  offeredEfforts: ReadonlyArray<(typeof OMP_THINKING_OPTIONS)[number]>,
): OmpThinkingLevel {
  if (requested === "auto" || requested === "off") {
    return requested;
  }
  const offered: Record<string, true> = {};
  for (const option of offeredEfforts) {
    offered[option.id] = true;
  }
  const start = OMP_EFFORT_ORDER.indexOf(requested);
  for (let i = start; i >= 0; i--) {
    const candidate = OMP_EFFORT_ORDER[i]!;
    if (offered[candidate]) {
      return candidate;
    }
  }
  return offeredEfforts[0]!.id;
}
