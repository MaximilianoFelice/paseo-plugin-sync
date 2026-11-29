import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const statusViewSchema = z.object({
  running: z.boolean(),
  lastRun: z
    .object({
      startedAt: z.string(),
      finishedAt: z.string(),
      status: z.enum(["ok", "dry-run", "error"]),
      actions: z.number(),
      error: z.string().optional(),
    })
    .optional(),
  nextRunAt: z.string().optional(),
  lastLog: z.array(z.string()),
  config: z.object({
    repo: z.string(),
    branch: z.string(),
    intervalMinutes: z.number(),
    dryRun: z.boolean(),
    paused: z.boolean(),
    active: z.boolean(),
    inactiveReason: z.string().optional(),
  }),
  serverId: z.string(),
  hosts: z.array(
    z.object({
      serverId: z.string(),
      updatedAt: z.string().optional(),
      lastError: z.string().optional(),
      unreproducible: z.record(z.string(), z.string()),
    }),
  ),
  pendingDeletions: z.object({ plugins: z.array(z.string()), settings: z.array(z.string()) }).optional(),
});

/** Current sync status of this daemon. */
export const statusRpc = defineRpc({
  name: "sync.status",
  input: z.object({}),
  output: statusViewSchema,
});

/** Triggers a sync cycle now. `started: false` (with a reason) when the sync is inactive. */
export const runNowRpc = defineRpc({
  name: "sync.run-now",
  input: z.object({}),
  output: z.object({ started: z.boolean(), reason: z.string().optional() }),
});

/**
 * Confirms the local deletions the mass-deletion breaker held back: the next cycle publishes them
 * (one shot). `armed: false` (with a reason) when there is nothing pending or sync is inactive.
 */
export const confirmDeletionsRpc = defineRpc({
  name: "sync.confirm-deletions",
  input: z.object({}),
  output: z.object({ armed: z.boolean(), reason: z.string().optional() }),
});
