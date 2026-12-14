/**
 * One measurement from start to finish: the plan, the speed arithmetic, the
 * fixed error texts and the record a run leaves behind. Nothing here spawns a
 * process; the spawner is handed in.
 *
 * @module
 */

import {
  type DownloadSample,
  downloadScript,
  parseDownload,
  parsePreflight,
  parseUpload,
  preflightScript,
  type UploadSample,
  uploadScript,
} from "./scripts.ts";
import type { ScriptResult, Spawner } from "./spawn.ts";
import { KILL_GRACE_SEC, viaSsh } from "./spawn.ts";

/** The most bytes Cloudflare serves in one download request. */
export const MAX_REQUEST_BYTES = 99_999_999;

/** Time limit of the pre-flight, in seconds. */
export const PREFLIGHT_LIMIT_SEC = 10;

/** `curl`'s exit code when `--max-time` cut a request. */
const CURL_TIMED_OUT = 28;

/** `ssh`'s exit code when it could not connect or lost its connection. */
const SSH_FAILED = 255;

/** The arguments of a definition that steer a measurement. */
export interface MeasurementArgs {
  /** How the vantage is named: what `ssh` accepts, or `localhost`. */
  destination: string;
  /** The longest one direction may transfer, in seconds. */
  timeBudgetSec: number;
  /** The most bytes the download may move. */
  downloadByteCap: number;
  /** The most bytes the upload may move. */
  uploadByteCap: number;
}

/** One run and its recorded result. A run that fails is still a measurement. */
export interface Measurement {
  /** The destination exactly as given. */
  destination: string;
  /** What the vantage reports with `uname -n`; null when never reached. */
  hostname: string | null;
  /** Start of the whole run, ISO 8601. */
  startedAt: string;
  /** End of the whole run, ISO 8601. */
  finishedAt: string;
  /** Measured download speed in whole bits per second. */
  downloadBitsPerSecond: number | null;
  /** Measured upload speed in whole bits per second. */
  uploadBitsPerSecond: number | null;
  /** Bytes the download actually moved. */
  downloadBytes: number | null;
  /** Bytes the upload actually moved. */
  uploadBytes: number | null;
  /** Transfer time of the download alone, in milliseconds. */
  downloadDurationMs: number | null;
  /** Transfer time of the upload alone, in milliseconds. */
  uploadDurationMs: number | null;
  /** The Cloudflare data centre that answered the download. */
  colo?: string;
  /** Null on success, otherwise the reason in one line. */
  error: string | null;
}

/** A speed and the transfer time it was measured over. */
export interface TransferFigures {
  /** Whole bits per second. */
  bitsPerSecond: number;
  /** The transfer time in milliseconds. */
  durationMs: number;
}

/** Bytes of the first download request: one full request, or the byte cap. */
export function firstRequestBytes(downloadByteCap: number): number {
  return Math.min(MAX_REQUEST_BYTES, downloadByteCap);
}

/**
 * Bytes of the next download request after the first, or null when the
 * download ends here. `bytesLeft` is what the byte cap still allows,
 * `secondsLeft` the time budget less the `time_total` of every request so
 * far, and `firstRequestSec` the `time_total` of the first request.
 *
 * A request follows while bytes are left and the time left is at least what
 * the first request took: a full request of 99,999,999 bytes, or the
 * remainder. When every request takes as long as the first, that gives the
 * same number of further requests as `floor((budget − t1) / t1)`; when they
 * slow down it gives fewer, and no request starts with too little time to
 * move a byte.
 */
export function nextRequestBytes(
  bytesLeft: number,
  secondsLeft: number,
  firstRequestSec: number,
): number | null {
  if (bytesLeft <= 0 || secondsLeft < firstRequestSec) return null;
  return Math.min(MAX_REQUEST_BYTES, bytesLeft);
}

/**
 * The name of a destination's record: the destination with every run of
 * characters outside `[A-Za-z0-9._-]` replaced by one `-`.
 */
export function instanceName(destination: string): string {
  return destination.replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** Speed and duration of `bytes` moved in `seconds` of pure transfer time. */
export function transferFigures(
  bytes: number,
  seconds: number,
): TransferFigures {
  return {
    bitsPerSecond: Math.round(8 * bytes / seconds),
    durationMs: Math.round(seconds * 1000),
  };
}

/**
 * The one line a successful run logs; null when a direction has no figure,
 * so that a failed direction can never be shown as a speed.
 */
export function closingLine(
  destination: string,
  downloadBitsPerSecond: number | null,
  uploadBitsPerSecond: number | null,
  colo: string | undefined,
): string | null {
  if (downloadBitsPerSecond === null || uploadBitsPerSecond === null) {
    return null;
  }
  const mbit = (bitsPerSecond: number) =>
    `${(bitsPerSecond / 1_000_000).toFixed(1)} Mbit/s`;
  const where = colo === undefined ? "" : ` (colo ${colo})`;
  return `${destination}: download ${mbit(downloadBitsPerSecond)}, ` +
    `upload ${mbit(uploadBitsPerSecond)}${where}`;
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) =>
    line !== ""
  ) ?? "";
}

/** Text for a process the kill timer ended; `subject` names what ran. */
function timedOutText(subject: string, timeLimitSec: number): string {
  return `${subject}: timed out after ${
    Math.round(timeLimitSec + KILL_GRACE_SEC)
  } s`;
}

/** Text for a script that exited badly or printed nothing usable. */
function scriptFailedText(subject: string, result: ScriptResult): string {
  const detail = firstLine(result.stderr);
  return `${subject}: script failed (exit ${result.exitCode})` +
    (detail === "" ? "" : `: ${detail}`);
}

type Direction = "download" | "upload";

/**
 * Text for a request answered with another status than `200`, without the
 * direction in front. A `Retry-After` that is not a whole number of seconds
 * is left out.
 */
function httpFailureText(
  direction: Direction,
  status: number,
  retryAfter: string | null,
): string {
  const text = `HTTP ${status}`;
  if (status === 429) {
    return retryAfter !== null && /^\d+$/.test(retryAfter)
      ? `${text} (rate limited, retry after ${Number(retryAfter)} s)`
      : `${text} (rate limited)`;
  }
  if (status === 403 && direction === "download") {
    return `${text} (request refused or too large)`;
  }
  if (status === 413 && direction === "upload") {
    return `${text} (body too large)`;
  }
  return text;
}

/** Text for a request `curl` itself could not finish. */
function curlFailureText(exitCode: number, errorMessage: string): string {
  return `curl exit ${exitCode}` +
    (errorMessage === "" ? "" : `: ${errorMessage}`);
}

/** Text for an `ssh` that failed by itself, whatever the script would do. */
function sshFailedText(destination: string, result: ScriptResult): string {
  const detail = firstLine(result.stderr);
  return `ssh to ${destination} failed: ` +
    (detail === "" ? `exit ${result.exitCode}` : detail);
}

/**
 * What became of a script handed to the spawner. `carried: false` means that
 * what was to carry the script failed, so the script has no say in the
 * outcome: `cause` is `spawner` when no process could be started at all, and
 * `ssh` when `ssh` itself failed, before or while the script ran.
 */
type Attempt =
  | { carried: true; result: ScriptResult }
  | { carried: false; why: string; cause: "spawner" | "ssh" };

/**
 * Runs a script through the spawner. Every script ends with `exit 0`, so exit
 * 255 from a remote destination is always `ssh`.
 */
async function attempt(
  spawn: Spawner,
  destination: string,
  script: string,
  timeLimitSec: number,
): Promise<Attempt> {
  let result: ScriptResult;
  try {
    result = await spawn(destination, script, timeLimitSec);
  } catch (error) {
    return {
      carried: false,
      why: error instanceof Error ? error.message : String(error),
      cause: "spawner",
    };
  }
  if (
    viaSsh(destination) && result.exitCode === SSH_FAILED && !result.timedOut
  ) {
    return {
      carried: false,
      why: sshFailedText(destination, result),
      cause: "ssh",
    };
  }
  return { carried: true, result };
}

/**
 * Why a spawned script cannot be read at all, or null when it ran to its end
 * and its output is worth parsing.
 */
function processFailure(
  subject: string,
  result: ScriptResult,
  timeLimitSec: number,
): string | null {
  if (result.timedOut) return timedOutText(subject, timeLimitSec);
  if (result.exitCode !== 0) return scriptFailedText(subject, result);
  return null;
}

/** What a step or a whole direction came to: its value, or the reason. */
type Outcome<Value> =
  | { ok: true; value: Value }
  | { ok: false; reason: string };

/**
 * What the output of a script was read as. A reason is given without the
 * direction in front; `null` for a reason means the output held nothing
 * usable, which reads as a script that failed.
 */
type Reading<Value> =
  | { ok: true; value: Value }
  | { ok: false; reason: string | null };

/** The reading of an output that holds nothing usable. */
const UNUSABLE = { ok: false, reason: null } as const;

/** One script of a direction and how its output is read. */
interface Step<Value> {
  /** The direction the script belongs to; it opens every reason. */
  direction: Direction;
  /** The script as it is fed to `sh`. */
  script: string;
  /** Time limit of the script, in seconds. */
  timeLimitSec: number;
  /** Reads what the script printed. */
  read: (stdout: string) => Reading<Value>;
}

/**
 * Runs one script of a direction on the destination and reads its output. A
 * script that was not carried, was killed, exited badly or printed nothing
 * usable gives the reason, with the direction in front.
 */
async function runStep<Value>(
  destination: string,
  spawn: Spawner,
  step: Step<Value>,
): Promise<Outcome<Value>> {
  const { direction, script, timeLimitSec } = step;
  const attempted = await attempt(spawn, destination, script, timeLimitSec);
  if (!attempted.carried) {
    return { ok: false, reason: `${direction}: ${attempted.why}` };
  }
  const result = attempted.result;
  const failure = processFailure(direction, result, timeLimitSec);
  if (failure !== null) return { ok: false, reason: failure };

  const reading = step.read(result.stdout);
  if (reading.ok) return reading;
  return {
    ok: false,
    reason: reading.reason === null
      ? scriptFailedText(direction, result)
      : `${direction}: ${reading.reason}`,
  };
}

/** What both kinds of sample tell about how a request ended. */
type RequestEnd = Pick<
  UploadSample,
  "exitCode" | "status" | "bytes" | "retryAfter" | "errorMessage"
>;

/**
 * Why one request failed, or null when it counts as a success. A request the
 * time budget cut after it moved bytes is a success; `mayBeCut` says whether
 * this request may be that one.
 *
 * An upload that was cut has no final answer yet: `curl` reports the interim
 * `100`.
 */
function requestFailure(
  direction: Direction,
  sample: RequestEnd,
  mayBeCut: boolean,
): string | null {
  const cutByBudget = mayBeCut && sample.exitCode === CURL_TIMED_OUT &&
    sample.bytes > 0;
  if (sample.exitCode !== 0 && !cutByBudget) {
    return curlFailureText(sample.exitCode, sample.errorMessage);
  }
  const unanswered = direction === "upload" && cutByBudget &&
    sample.status < 200;
  if (sample.status !== 200 && !unanswered) {
    return httpFailureText(direction, sample.status, sample.retryAfter);
  }
  return null;
}

/** What one direction moved, and how fast. */
interface Transfer extends TransferFigures {
  /** Bytes actually moved. */
  bytes: number;
}

/** The transfer of `bytes` in `seconds` of pure transfer time. */
function transfer(bytes: number, seconds: number): Transfer {
  return { bytes, ...transferFigures(bytes, seconds) };
}

/**
 * Reads the output of one `curl` invocation of the download, which makes one
 * request and so prints one line. Another number of lines, or a request that
 * moved nothing, is nothing usable.
 */
function readDownload(stdout: string): Reading<DownloadSample> {
  const samples = parseDownload(stdout);
  if (samples === null || samples.length !== 1) return UNUSABLE;
  const [sample] = samples;
  const reason = requestFailure("download", sample, true);
  if (reason !== null) return { ok: false, reason };
  const moved = sample.bytes > 0 && sample.totalSec > sample.startTransferSec;
  return moved ? { ok: true, value: sample } : UNUSABLE;
}

/**
 * The download: one request per `curl` invocation, one after the other. The
 * first has the whole time budget. Each one after it has the time left as its
 * `--max-time` and its time limit, where the time left is the budget less the
 * `time_total` of every request so far, so that the requests together never
 * transfer for longer than the budget. See {@link nextRequestBytes} for when
 * a further request follows. A request the time budget cut ends the download.
 */
async function download(
  args: MeasurementArgs,
  spawn: Spawner,
): Promise<Outcome<Transfer & { colo: string | null }>> {
  const samples: DownloadSample[] = [];
  let bytesLeft = args.downloadByteCap;
  let secondsLeft = args.timeBudgetSec;
  let bytes: number | null = firstRequestBytes(args.downloadByteCap);
  while (bytes !== null) {
    // curl reports microseconds; whole milliseconds are plenty for a limit.
    const limitSec = Math.round(secondsLeft * 1000) / 1000;
    if (limitSec <= 0) break;
    const request = await runStep(args.destination, spawn, {
      direction: "download",
      script: downloadScript(bytes, limitSec),
      timeLimitSec: limitSec,
      read: readDownload,
    });
    if (!request.ok) return request;
    samples.push(request.value);
    if (request.value.exitCode !== 0) break;

    bytesLeft -= bytes;
    // Rounded to curl's own resolution, so that a sum of fractions cannot
    // fall a hair short of the time one more request needs.
    secondsLeft = Math.round((secondsLeft - request.value.totalSec) * 1e6) /
      1e6;
    bytes = nextRequestBytes(bytesLeft, secondsLeft, samples[0].totalSec);
  }

  const moved = samples.reduce((sum, s) => sum + s.bytes, 0);
  const seconds = samples.reduce(
    (sum, s) => sum + (s.totalSec - s.startTransferSec),
    0,
  );
  return {
    ok: true,
    value: { ...transfer(moved, seconds), colo: samples[0].colo },
  };
}

/** Reads the output of the upload's one request. */
function readUpload(stdout: string): Reading<Transfer> {
  const sample = parseUpload(stdout);
  if (sample === null) return UNUSABLE;
  const reason = requestFailure("upload", sample, true);
  if (reason !== null) return { ok: false, reason };

  const seconds = sample.totalSec - sample.preTransferSec;
  if (sample.bytes <= 0 || seconds <= 0) return UNUSABLE;
  return { ok: true, value: transfer(sample.bytes, seconds) };
}

function upload(
  args: MeasurementArgs,
  spawn: Spawner,
): Promise<Outcome<Transfer>> {
  return runStep(args.destination, spawn, {
    direction: "upload",
    script: uploadScript(args.uploadByteCap, args.timeBudgetSec),
    timeLimitSec: args.timeBudgetSec,
    read: readUpload,
  });
}

/** Writes what a direction moved into its three fields of the record. */
function keep(record: Measurement, direction: Direction, moved: Transfer) {
  record[`${direction}BitsPerSecond`] = moved.bitsPerSecond;
  record[`${direction}Bytes`] = moved.bytes;
  record[`${direction}DurationMs`] = moved.durationMs;
}

/**
 * Runs one measurement from the destination and returns its record. It never
 * throws for a failed measurement: the reason is in the record's `error`.
 */
export async function runMeasurement(
  args: MeasurementArgs,
  spawn: Spawner,
  now: () => Date = () => new Date(),
): Promise<Measurement> {
  const startedAt = now().toISOString();
  const record: Measurement = {
    destination: args.destination,
    hostname: null,
    startedAt,
    finishedAt: startedAt,
    downloadBitsPerSecond: null,
    uploadBitsPerSecond: null,
    downloadBytes: null,
    uploadBytes: null,
    downloadDurationMs: null,
    uploadDurationMs: null,
    error: null,
  };
  const finish = (error: string | null): Measurement => {
    record.error = error;
    record.finishedAt = now().toISOString();
    return record;
  };

  const subject = `pre-flight on ${args.destination}`;
  const attempted = await attempt(
    spawn,
    args.destination,
    preflightScript(),
    PREFLIGHT_LIMIT_SEC,
  );
  if (!attempted.carried) {
    // An ssh failure before anything ran is the whole text.
    return finish(
      attempted.cause === "ssh"
        ? attempted.why
        : `${subject}: ${attempted.why}`,
    );
  }
  const result = attempted.result;
  const failure = processFailure(subject, result, PREFLIGHT_LIMIT_SEC);
  if (failure !== null) return finish(failure);
  const preflight = parsePreflight(result.stdout);
  if (preflight === null) return finish(scriptFailedText(subject, result));
  record.hostname = preflight.hostname;
  if (!preflight.curlFound) {
    return finish(`curl not found on ${args.destination}`);
  }

  // Each direction stands alone: a failed one leaves its fields null and its
  // reason behind, and the other is still attempted and kept.
  const reasons: string[] = [];

  const received = await download(args, spawn);
  if (received.ok) {
    keep(record, "download", received.value);
    if (received.value.colo !== null) record.colo = received.value.colo;
  } else {
    reasons.push(received.reason);
  }

  const sent = await upload(args, spawn);
  if (sent.ok) {
    keep(record, "upload", sent.value);
  } else {
    reasons.push(sent.reason);
  }

  return finish(reasons.length > 0 ? reasons.join("; ") : null);
}
