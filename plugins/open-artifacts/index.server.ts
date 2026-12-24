import type { PluginServerContext } from "@getpaseo/plugin/server";
import { siteSettings } from "./shared/settings.js";

// Only the site's address is kept here. Artifacts, versions and comments live in open-artifacts;
// see docs/open-artifacts.md.
export default function contribute(server: PluginServerContext) {
  server.registerSettings(siteSettings);
  return () => {};
}
