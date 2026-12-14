/**
 * The shell scripts a measurement feeds to `sh -s` on the vantage, and the
 * parsing of what they print. The scripts only print raw lines; every
 * decision is taken in TypeScript.
 *
 * @module
 */

/**
 * Opening lines of every script. The locale is set inside the script because
 * a variable in the spawn environment does not reach a remote host.
 */
const HEADER = ["LC_ALL=C", "export LC_ALL"];

/**
 * Closing line of every script. A script reports through its output, so any
 * exit code other than 0 means the script itself (or what carried it) failed.
 */
const FOOTER = ["exit 0"];

/**
 * Start of every `curl` invocation: `-q` first so that `~/.curlrc` is
 * ignored, and no proxy from the environment.
 */
const CURL = "curl -q --noproxy '*'";

/** Marks a `curl -w` line of a download request. */
const DOWNLOAD_TAG = "dl";

/** Marks the `curl -w` line of the upload request. */
const UPLOAD_TAG = "ul";

function script(body: string[]): string {
  return [...HEADER, ...body, ...FOOTER].join("\n") + "\n";
}

/** What the pre-flight learned about the vantage. */
export interface Preflight {
  /** Whether `command -v curl` found a `curl`. */
  curlFound: boolean;
  /** What the vantage reports with `uname -n`. */
  hostname: string;
}

/** What `curl` reported about one download request. */
export interface DownloadSample {
  /** `curl`'s own exit code; 28 when `--max-time` cut the request. */
  exitCode: number;
  /** HTTP status, 0 when no response arrived. */
  status: number;
  /** Bytes received. */
  bytes: number;
  /** Seconds until the first byte of the response. */
  startTransferSec: number;
  /** Seconds until the request ended. */
  totalSec: number;
  /** The Cloudflare data centre that answered, when the header was there. */
  colo: string | null;
  /** The `Retry-After` header as it was sent, when it was there. */
  retryAfter: string | null;
  /** `curl`'s error message, empty when there was none. */
  errorMessage: string;
}

/** What `curl` reported about the one upload request. */
export interface UploadSample {
  /** `curl`'s own exit code; 28 when `--max-time` cut the request. */
  exitCode: number;
  /** HTTP status; 100 when the upload was cut, 0 when no response arrived. */
  status: number;
  /** Bytes sent. */
  bytes: number;
  /** Seconds until the transfer was about to begin. */
  preTransferSec: number;
  /** Seconds until the request ended. */
  totalSec: number;
  /** The `Retry-After` header as it was sent, when it was there. */
  retryAfter: string | null;
  /** `curl`'s error message, empty when there was none. */
  errorMessage: string;
}

/**
 * One field of a `curl -w` line: the variable `curl` writes and the key of the
 * sample it fills. How it is read follows from the type of that key: a
 * `number` must be a finite number of zero or more, a `text` is trimmed and
 * null when empty, and the `rest` is everything from there to the end of the
 * line, tabs included, so it can only be the last field.
 */
type Field<Sample> = {
  [Key in keyof Sample]: {
    key: Key;
    variable: string;
    kind: Sample[Key] extends number ? "number"
      : Sample[Key] extends string ? "rest"
      : "text";
  };
}[keyof Sample];

/**
 * The fields of one download request in the order `curl` writes them. The
 * format and the parser both follow this list.
 */
const DOWNLOAD_FIELDS: Field<DownloadSample>[] = [
  { key: "exitCode", variable: "%{exitcode}", kind: "number" },
  { key: "status", variable: "%{http_code}", kind: "number" },
  { key: "bytes", variable: "%{size_download}", kind: "number" },
  {
    key: "startTransferSec",
    variable: "%{time_starttransfer}",
    kind: "number",
  },
  { key: "totalSec", variable: "%{time_total}", kind: "number" },
  { key: "colo", variable: "%header{colo}", kind: "text" },
  { key: "retryAfter", variable: "%header{retry-after}", kind: "text" },
  { key: "errorMessage", variable: "%{errormsg}", kind: "rest" },
];

/**
 * The fields of the upload request in the order `curl` writes them. The
 * format and the parser both follow this list.
 */
const UPLOAD_FIELDS: Field<UploadSample>[] = [
  { key: "exitCode", variable: "%{exitcode}", kind: "number" },
  { key: "status", variable: "%{http_code}", kind: "number" },
  { key: "bytes", variable: "%{size_upload}", kind: "number" },
  { key: "preTransferSec", variable: "%{time_pretransfer}", kind: "number" },
  { key: "totalSec", variable: "%{time_total}", kind: "number" },
  { key: "retryAfter", variable: "%header{retry-after}", kind: "text" },
  { key: "errorMessage", variable: "%{errormsg}", kind: "rest" },
];

/** The `curl -w` format of a tagged line of `fields`, tab-separated. */
function writeFormat<Sample>(tag: string, fields: Field<Sample>[]): string {
  return [tag, ...fields.map((field) => field.variable)].join("\\t") + "\\n";
}

/** The `curl -w` format of one download request. */
const DOWNLOAD_FORMAT = writeFormat(DOWNLOAD_TAG, DOWNLOAD_FIELDS);

/** The `curl -w` format of the upload request. */
const UPLOAD_FORMAT = writeFormat(UPLOAD_TAG, UPLOAD_FIELDS);

/**
 * Reads the lines of `stdout` that carry `tag`, one sample per line and at
 * most `most` of them; null when there is no such line or one that cannot be
 * read.
 */
function readSamples<Sample>(
  stdout: string,
  tag: string,
  fields: Field<Sample>[],
  most = Infinity,
): Sample[] | null {
  const samples: Sample[] = [];
  for (const line of stdout.split("\n")) {
    if (samples.length >= most) break;
    const values = line.split("\t");
    if (values[0] !== tag) continue;
    if (values.length < fields.length + 1) return null;
    const sample: Partial<Record<keyof Sample, number | string | null>> = {};
    for (const [index, field] of fields.entries()) {
      const at = index + 1;
      if (field.kind === "number") {
        const value = Number(values[at]);
        if (!Number.isFinite(value) || value < 0) return null;
        sample[field.key] = value;
      } else if (field.kind === "text") {
        sample[field.key] = values[at].trim() || null;
      } else {
        sample[field.key] = values.slice(at).join("\t").trim();
      }
    }
    samples.push(sample as Sample);
  }
  return samples.length > 0 ? samples : null;
}

/** The script that looks for `curl` and asks the vantage for its name. */
export function preflightScript(): string {
  return script([
    `printf 'curl=%s\\n' "$(command -v curl)"`,
    `printf 'hostname=%s\\n' "$(uname -n)"`,
  ]);
}

/**
 * The script for one download request of `bytes` bytes, cut by `curl` after
 * `maxTimeSec` seconds. Every request of a download is one such script: one
 * `curl` invocation with one URL, so `--max-time` bounds the whole invocation
 * and a refused request cannot be followed by another.
 */
export function downloadScript(bytes: number, maxTimeSec: number): string {
  return script([
    `${CURL} -s -o /dev/null --max-time ${maxTimeSec} -w '${DOWNLOAD_FORMAT}' ` +
    `'https://speed.cloudflare.com/__down?bytes=${bytes}'`,
  ]);
}

/**
 * The script for the one buffered upload of `bytes` zero bytes, cut by `curl`
 * after `maxTimeSec` seconds. `curl` holds the whole body in memory, and
 * keeps its default `Expect: 100-continue`.
 */
export function uploadScript(bytes: number, maxTimeSec: number): string {
  return script([
    `head -c ${bytes} /dev/zero | ${CURL} -s -o /dev/null --data-binary @- ` +
    `--max-time ${maxTimeSec} -w '${UPLOAD_FORMAT}' ` +
    `'https://speed.cloudflare.com/__up'`,
  ]);
}

/** Reads the pre-flight's output; null when it holds nothing usable. */
export function parsePreflight(stdout: string): Preflight | null {
  const values = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const curl = values.get("curl");
  const hostname = values.get("hostname");
  if (curl === undefined || !hostname) return null;
  return { curlFound: curl !== "", hostname };
}

/**
 * Reads the `curl -w` lines of a download script, one sample per line; null
 * when the output holds no such line or one that cannot be read. A script
 * that ran as written prints one line.
 */
export function parseDownload(stdout: string): DownloadSample[] | null {
  return readSamples(stdout, DOWNLOAD_TAG, DOWNLOAD_FIELDS);
}

/**
 * Reads the `curl -w` line of the upload; null when the output holds no such
 * line or one that cannot be read.
 */
export function parseUpload(stdout: string): UploadSample | null {
  return readSamples(stdout, UPLOAD_TAG, UPLOAD_FIELDS, 1)?.[0] ?? null;
}
