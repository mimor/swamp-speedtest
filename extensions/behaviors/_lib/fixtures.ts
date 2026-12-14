/**
 * What the tests of a measurement share: the output of scripts that went
 * well, and the helpers to answer a spawn with it. Test support only; no
 * production module imports it.
 *
 * @module
 */

import type { ScriptResult } from "./spawn.ts";

/** The pre-flight's output on a vantage named `here` that has a `curl`. */
export const PREFLIGHT_OK = "curl=/usr/bin/curl\nhostname=here\n";

/** One full download request: 99,999,999 bytes, answered from BRU. */
export const DOWNLOAD_OK =
  "dl\t0\t200\t99999999\t0.127859\t1.064621\tBRU\t\t\n";

/** Kanban #72: a buffered 10 MB upload took 2.17 s. */
export const UPLOAD_OK = "ul\t0\t200\t10000000\t0.031802\t2.201802\t\t\n";

/** A script that ran to its end and printed `stdout`. */
export function ok(stdout: string): ScriptResult {
  return { exitCode: 0, stdout, stderr: "", timedOut: false };
}

/** Whether `script` is the upload's script. */
export function isUpload(script: string): boolean {
  return script.includes("/__up");
}
