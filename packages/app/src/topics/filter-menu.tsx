import { useCallback, useMemo } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { filterChoices, OUTCOME_LABELS, type OutcomeKind, type TopicFilters } from "./model";
import { HeaderMenuTrigger } from "./topic-menu";
import type { Topic } from "./types";
import { useTopicsView } from "./view-state";

const MENU_WIDTH = 220;
const OUTCOME_KINDS: readonly OutcomeKind[] = ["decided", "done", "dropped"];

/** The chosen filters in words, for the line that says what a list leaves out. */
export function describeFilters({ project, host, outcome }: TopicFilters): string {
  return [outcome && OUTCOME_LABELS[outcome], project, host].filter(Boolean).join(" · ");
}

/** Project and host for both lists, and the kind of outcome for the log. */
export function FilterMenu({
  topics,
  showsOutcome,
}: {
  topics: readonly Topic[];
  showsOutcome: boolean;
}) {
  const filters = useTopicsView((state) => state.filters);
  const setFilters = useTopicsView((state) => state.setFilters);
  const { projects, hosts } = useMemo(() => filterChoices(topics), [topics]);
  const pickOutcome = useCallback(
    (outcome: string | null) =>
      setFilters({ outcome: OUTCOME_KINDS.find((kind) => kind === outcome) ?? null }),
    [setFilters],
  );
  const pickProject = useCallback(
    (project: string | null) => setFilters({ project }),
    [setFilters],
  );
  const pickHost = useCallback((host: string | null) => setFilters({ host }), [setFilters]);
  return (
    <DropdownMenu compactMode="sheet">
      <HeaderMenuTrigger
        icon="filter"
        label="Filter topics"
        active={describeFilters(filters) !== ""}
        testID="topics-filter"
      />
      <DropdownMenuContent
        side="bottom"
        align="end"
        width={MENU_WIDTH}
        sheetTitle="Filter topics"
        scrollable
      >
        {showsOutcome ? (
          <>
            <FilterGroup
              name="outcome"
              title="Outcome"
              allLabel="All outcomes"
              options={OUTCOME_KINDS}
              value={filters.outcome}
              onPick={pickOutcome}
            />
            <DropdownMenuSeparator />
          </>
        ) : null}
        <FilterGroup
          name="project"
          title="Project"
          allLabel="All projects"
          options={projects}
          value={filters.project}
          onPick={pickProject}
        />
        {hosts.length > 1 || filters.host ? (
          <>
            <DropdownMenuSeparator />
            <FilterGroup
              name="host"
              title="Host"
              allLabel="All hosts"
              options={hosts}
              value={filters.host}
              onPick={pickHost}
            />
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FilterGroup({
  name,
  title,
  allLabel,
  options,
  value,
  onPick,
}: {
  name: "outcome" | "project" | "host";
  title: string;
  allLabel: string;
  options: readonly string[];
  value: string | null;
  onPick(option: string | null): void;
}) {
  return (
    <>
      <DropdownMenuLabel>{title}</DropdownMenuLabel>
      <FilterOption name={name} label={allLabel} option={null} value={value} onPick={onPick} />
      {options.map((option) => (
        <FilterOption
          key={option}
          name={name}
          label={name === "outcome" ? OUTCOME_LABELS[option as OutcomeKind] : option}
          option={option}
          value={value}
          onPick={onPick}
        />
      ))}
    </>
  );
}

function FilterOption({
  name,
  label,
  option,
  value,
  onPick,
}: {
  name: string;
  label: string;
  option: string | null;
  value: string | null;
  onPick(option: string | null): void;
}) {
  const select = useCallback(() => onPick(option), [onPick, option]);
  return (
    <DropdownMenuItem
      selected={option === value}
      showSelectedCheck
      onSelect={select}
      testID={`topics-filter-${name}-${option ?? "all"}`}
    >
      {label}
    </DropdownMenuItem>
  );
}
