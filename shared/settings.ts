import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const syncSettings = defineSettings({
  id: "config",
  scope: "host",
  version: 1,
  schema: z.object({
    repo: z.string().default(""),
    branch: z.string().default("main"),
    intervalMinutes: z.number().int().min(1).default(5),
    dryRun: z.boolean().default(true),
    paused: z.boolean().default(false),
    paseoBin: z.string().default("paseo"),
  }),
});

export type SyncSettings = z.output<typeof syncSettings.schema>;
