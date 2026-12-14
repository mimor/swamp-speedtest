/**
 * `@mimor/speedtest` measures the speed of a host's internet line against
 * Cloudflare's speed endpoints with `curl`, and stores every run as a
 * `measurement` record. One definition is one vantage.
 *
 * @module
 */

import { z } from "npm:zod@4.6.7";
import {
  closingLine,
  instanceName,
  runMeasurement,
} from "./_lib/measurement.ts";
import { spawnScript } from "./_lib/spawn.ts";

const GlobalArgsSchema = z.object({
  destination: z.string()
    .min(1, "destination must not be empty")
    .refine((value) => !value.startsWith("-"), {
      message: "destination must not start with '-'",
    })
    .default("localhost")
    .describe(
      "The host to measure from: anything ssh accepts (host, user@host or an " +
        "alias from your SSH configuration), or localhost for the machine " +
        "swamp runs on.",
    ),
  timeBudgetSec: z.number().int().min(1).max(60)
    .default(10)
    .describe(
      "The longest one direction may transfer, in seconds (1 to 60). It " +
        "applies to the download and to the upload separately.",
    ),
  downloadByteCap: z.number().int().min(1_000_000).max(5_000_000_000)
    .default(500_000_000)
    .describe(
      "The most bytes the download may move (1000000 to 5000000000). The " +
        "download stops at this cap or at the time budget, whichever comes " +
        "first.",
    ),
  uploadByteCap: z.number().int().min(1_000_000).max(250_000_000)
    .default(50_000_000)
    .describe(
      "The most bytes the upload may move (1000000 to 250000000). curl holds " +
        "the whole body in the vantage's memory.",
    ),
  measurementHistory: z.union([
    z.number().int().positive(),
    z.string()
      .regex(/^\d+(mo|y|h|m|d|w)?$/, {
        message: "measurementHistory must be a count or a duration like 365d",
      })
      .refine((value) => parseInt(value, 10) > 0, {
        message: "measurementHistory must be greater than zero",
      }),
  ])
    .default("365d")
    .describe(
      "How much history to keep per destination: a number of measurements, " +
        "or a duration such as 365d or 1y.",
    ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const MeasurementSchema = z.object({
  destination: z.string().describe("The destination exactly as given."),
  hostname: z.string().nullable().describe(
    "What the vantage reports with uname -n; null when it was never " +
      "reached.",
  ),
  startedAt: z.iso.datetime().describe("Start of the whole run."),
  finishedAt: z.iso.datetime().describe("End of the whole run."),
  downloadBitsPerSecond: z.number().int().nullable().describe(
    "Download speed in whole bits per second; null when the download failed.",
  ),
  uploadBitsPerSecond: z.number().int().nullable().describe(
    "Upload speed in whole bits per second; null when the upload failed.",
  ),
  downloadBytes: z.number().int().nullable().describe(
    "Bytes the download actually moved.",
  ),
  uploadBytes: z.number().int().nullable().describe(
    "Bytes the upload actually moved.",
  ),
  downloadDurationMs: z.number().int().nullable().describe(
    "Transfer time of the download alone, in milliseconds.",
  ),
  uploadDurationMs: z.number().int().nullable().describe(
    "Transfer time of the upload alone, in milliseconds.",
  ),
  colo: z.string().optional().describe(
    "The Cloudflare data centre that answered the download; absent when the " +
      "download failed.",
  ),
  error: z.string().nullable().describe(
    "Null on success, otherwise the reason in one line.",
  ),
});

/**
 * The version retention swamp is given for a record. A count that arrived as
 * text, as it does from `--global-arg`, becomes the number swamp expects.
 */
function versionRetention(history: number | string): number | string {
  return typeof history === "string" && /^\d+$/.test(history)
    ? Number(history)
    : history;
}

/** LogTape reads `{` and `}` in a message as placeholders; double them. */
function literalLogMessage(text: string): string {
  return text.replaceAll("{", "{{").replaceAll("}", "}}");
}

/**
 * The `@mimor/speedtest` behavior: one method, `measure`, that runs a
 * measurement from the definition's destination and stores it.
 */
export const behavior = {
  type: "@mimor/speedtest",
  version: "2026.12.14.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    measurement: {
      description:
        "One run and its result. A run that fails is still a measurement; " +
        "the versions of a destination's record are its history.",
      schema: MeasurementSchema,
      lifetime: "infinite",
      garbageCollection: "365d",
    },
  },
  methods: {
    measure: {
      description:
        "Measure the line speed from the destination against Cloudflare and " +
        "store the run as a measurement. The record is written even when the run fails; " +
        "the method then throws the record's error text.",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: {
          globalArgs: GlobalArgs;
          logger: { info(message: string, ...args: unknown[]): void };
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
            overrides?: { garbageCollection?: number | string },
          ) => Promise<{ name: string }>;
        },
      ) => {
        const args = context.globalArgs;
        const record = await runMeasurement(args, spawnScript);
        const handle = await context.writeResource(
          "measurement",
          instanceName(args.destination),
          { ...record },
          { garbageCollection: versionRetention(args.measurementHistory) },
        );
        if (record.error !== null) throw new Error(record.error);
        const line = closingLine(
          record.destination,
          record.downloadBitsPerSecond,
          record.uploadBitsPerSecond,
          record.colo,
        );
        if (line !== null) context.logger.info(literalLogMessage(line));
        return { dataHandles: [handle] };
      },
    },
  },
};
