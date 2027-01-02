/**
 * Which usage views the app shows: this fork's Plan usage (`@/provider-usage`) or upstream's Usage
 * (`@/usage`). `SHOWS_UPSTREAM_USAGE` is the whole switch.
 *
 * Every screen takes its usage views from here, and every entry that opens upstream's modal asks
 * `SHOWS_UPSTREAM_USAGE` first. Upstream's code stays as it is, so its changes merge cleanly. Lint
 * (`paseo/usage-views-boundary`) rejects `@/usage` everywhere else, so a merge that wires upstream's
 * views in again fails there.
 */
import type { ComponentProps, ComponentType } from "react";
import { AgentPlanUsage } from "@/provider-usage/agent-plan-usage";
import { HostPlanUsageSection } from "@/provider-usage/host-plan-usage-section";
import { useHostReportsPlanUsage } from "@/provider-usage/use-provider-usage";
import {
  AgentUsage as UpstreamAgentUsage,
  HostUsageSection as UpstreamHostUsageSection,
  useHostReportsUsage as useHostReportsUpstreamUsage,
} from "@/usage";

export const SHOWS_UPSTREAM_USAGE: boolean = false;

/** The usage in an agent's context window details. */
export const AgentUsage: ComponentType<ComponentProps<typeof UpstreamAgentUsage>> =
  SHOWS_UPSTREAM_USAGE ? UpstreamAgentUsage : AgentPlanUsage;

/** Settings > host > Usage. */
export const HostUsageSection: ComponentType<ComponentProps<typeof UpstreamHostUsageSection>> =
  SHOWS_UPSTREAM_USAGE ? UpstreamHostUsageSection : HostPlanUsageSection;

/** Whether an agent's context window details have usage to show, so they open wide. */
export const useHostReportsUsage: (serverId: string) => boolean = SHOWS_UPSTREAM_USAGE
  ? useHostReportsUpstreamUsage
  : useHostReportsPlanUsage;

// Upstream's modal and what opens it. Nothing opens it while the switch is off.
export { UsageSidebarRoot, useOpenSidebarUsage } from "@/usage";
