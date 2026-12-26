import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const siteSettings = defineSettings({
  id: "site",
  scope: "host",
  version: 1,
  schema: z.object({ origin: z.string().default("https://artifacts.thevm.space") }),
});
