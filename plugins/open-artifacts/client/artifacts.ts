import { type PluginPage, useSettings } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { z } from "zod";
import { siteSettings } from "../shared/settings.js";
import { watchSite } from "./web.js";

const artifactSchema = z.object({
  id: z.string(),
  title: z.string(),
  type: z.string(),
  typeTitle: z.string(),
  url: z.string(),
  pinned: z.boolean(),
  updatedAt: z.string(),
  maker: z
    .object({
      agentId: z.string(),
      name: z.string().nullable(),
      serverId: z.string(),
      workspaceId: z.string().nullable(),
    })
    .nullable(),
  answererId: z.string().nullable(),
});

export type Artifact = z.output<typeof artifactSchema>;

const listSchema = z.object({ artifacts: z.array(artifactSchema) });

const POLL_MS = 15_000;

const QUERY_ROOT = "open-artifacts";

export const TYPE_ICONS: Record<string, string> = {
  page: "AppWindow",
  docs: "FileText",
  sheets: "Table",
  data: "ChartColumn",
  slides: "Presentation",
  whiteboard: "PenTool",
  design: "Frame",
  "design-system": "Palette",
  motion: "Clapperboard",
};

export function useSiteOrigin(): string | null {
  const settings = useSettings(siteSettings);
  return settings.status === "ready" ? settings.values.origin : null;
}

/** Every artifact on the site. One shared query: callers pick out what they show. */
export function useArtifacts() {
  const origin = useSiteOrigin();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!origin) return;
    return (
      watchSite(origin, () => void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] })) ??
      undefined
    );
  }, [origin, queryClient]);

  return useQuery({
    queryKey: [QUERY_ROOT, origin],
    enabled: origin !== null,
    refetchInterval: POLL_MS,
    queryFn: async () => {
      const response = await fetch(`${origin}/paseo/artifacts`);
      if (!response.ok) throw new Error(`Artifacts answered ${response.status}`);
      return listSchema.parse(await response.json()).artifacts;
    },
  });
}

export function isInWorkspace(artifact: Artifact, serverId: string, workspaceId: string): boolean {
  return artifact.maker?.serverId === serverId && artifact.maker.workspaceId === workspaceId;
}

const savedPageSchema = z.object({
  name: z.string(),
  artifactId: z.string(),
  version: z.string(),
  shownAt: z.string(),
});

/** Which of an agent's pages are saved as artifacts. */
export function useSavedPages(agentId: string) {
  const origin = useSiteOrigin();
  return useQuery({
    queryKey: [QUERY_ROOT, origin, "pages", agentId],
    enabled: origin !== null,
    queryFn: async () => {
      const response = await fetch(`${origin}/paseo/pages?agentId=${agentId}`);
      if (!response.ok) throw new Error(`Artifacts answered ${response.status}`);
      return z.object({ pages: z.array(savedPageSchema) }).parse(await response.json()).pages;
    },
  });
}

export function useSavePage(agentId: string) {
  const origin = useSiteOrigin();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (page: PluginPage) => {
      const { name, version, title, shownAt } = page;
      const response = await fetch(`${origin}/paseo/pages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentId, name, version, title, shownAt, html: page.document() }),
      });
      if (!response.ok) throw new Error(`Artifacts answered ${response.status}`);
      return savedPageSchema.parse(await response.json());
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] }),
  });
}

export function useUpdateArtifact() {
  const origin = useSiteOrigin();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { id: string; pinned?: boolean; answererId?: string | null }) => {
      const { id, ...changes } = input;
      const response = await fetch(`${origin}/paseo/artifacts/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(changes),
      });
      if (!response.ok) throw new Error(`Artifacts answered ${response.status}`);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] }),
  });
}
