import { z } from 'zod';
import { projectPath } from './project-path.js';

/**
 * What may be asked of an iteration's name, agents and settings, whoever asks: the web UI's requests
 * (platform/webui/protocol.ts) and `fleetherd iterate set` and `new` (iterate-typed.ts). Shapes and sizes only;
 * whether an agent or a time will do is the daemon's to say (daemon/iterate-edit.ts).
 */

const IterateRole = z.union([
  z.object({ follow: z.literal(true) }).strict(),
  z
    .object({
      follow: z.literal(false),
      agent: z.string().min(1).max(200),
      model: z.string().min(1).max(200).optional(),
      effort: z.string().min(1).max(64).optional(),
    })
    .strict(),
]);
export const IterateRoles = z.object({ main: IterateRole, worker: IterateRole, reviewer: IterateRole }).partial().strict();

const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'not a time of day');
/** Whether it is a time that comes is the daemon's to say: it has the zone. */
export const IterateCron = z.string().trim().min(1).max(200);
export const ProjectPlace = z.string().max(500).refine((p) => projectPath(p) !== undefined, 'not a file or a directory in the project');

export const IterateSettingsFields = z
  .object({
    merge: z.enum(['docs', 'paths', 'ask', 'all']),
    /** Empty takes them away. */
    paths: z.array(ProjectPlace).max(50),
    /** Empty takes them away. */
    only: z.array(ProjectPlace).max(50),
    quotaFloor: z.number().int().min(0).max(90),
    cardAt: ClockTime,
    checks: z.array(z.string().trim().min(1).max(2000)).max(20),
    /** Empty takes it away. */
    setup: z.string().max(2000),
    /** Both at once: one that is left out or empty is taken away. */
    rules: z.object({ work: z.string().max(4000), check: z.string().max(4000) }).partial().strict(),
    /** `always` without a number takes the limit away. */
    look: z.discriminatedUnion('when', [
      z.object({ when: z.literal('always'), perDay: z.number().int().min(1).max(50).optional() }).strict(),
      z.object({ when: z.literal('cron'), cron: IterateCron, max: z.number().int().min(1).max(20).optional() }).strict(),
      z.object({ when: z.literal('never') }).strict(),
    ]),
    /** `null` takes them away. */
    hours: z.object({ from: ClockTime, to: ClockTime, days: z.array(z.number().int().min(0).max(6)).max(7).optional() }).strict().nullable(),
    /** Empty takes it away. */
    after: z.string().max(4000),
    afterAuto: z.boolean(),
    lines: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    /** `all` takes the other two away. */
    verify: z.enum(['all', 'some', 'none']),
  })
  .partial()
  .strict();

export const IterateName = z.string().trim().min(1).max(100);
export const IterateDirection = z.string().max(8000);
/** `null` clears the daily limit; 0 is rejected to avoid stop-vs-unlimited ambiguity. */
export const IterateDailyTokenBudget = z.number().int().min(1).max(1_000_000_000_000).nullable();
