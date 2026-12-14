/**
 * The one place where the extension starts a process. A script is fed to
 * `sh -s` on the vantage, through `ssh` when the vantage is not the local
 * host, with a kill timer and a bounded wait on its pipes.
 *
 * @module
 */

/** Seconds past its time limit at which a spawned process is killed. */
export const KILL_GRACE_SEC = 15;

/**
 * Milliseconds to keep reading the pipes after the process ended. A killed
 * `sh` can leave a `curl` behind that still holds them open.
 */
const PIPE_GRACE_MS = 2000;

/** What a spawned script left behind. */
export interface ScriptResult {
  /** Exit code of the spawned process. */
  exitCode: number;
  /** Everything the script printed. */
  stdout: string;
  /** Everything the script wrote to stderr. */
  stderr: string;
  /** True when the kill timer ended the process. */
  timedOut: boolean;
}

/**
 * Runs `script` on `destination` with a time limit in seconds, and resolves
 * with what it left behind. It rejects only when no process could be started
 * for a reason other than a missing binary.
 */
export type Spawner = (
  destination: string,
  script: string,
  timeLimitSec: number,
) => Promise<ScriptResult>;

/** Collects a pipe as text, keeping what arrived when reading is cut short. */
function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch { /* the pipe broke; keep what arrived */ }
  })();
  return {
    done,
    text: () => text,
    cancel: () => reader.cancel().catch(() => {}),
  };
}

/**
 * The options every `ssh` runs with: never ask for anything, give up on a
 * host that does not answer, and accept a host key on first contact.
 */
const SSH_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "StrictHostKeyChecking=accept-new",
];

/**
 * Whether a destination is reached through `ssh`. Only the literal
 * `localhost` names the local host; anything else is handed to `ssh`.
 */
export function viaSsh(destination: string): boolean {
  return destination !== "localhost";
}

/**
 * Feeds `script` to `sh -s` on the destination and waits for it to end:
 * directly for `localhost`, through `ssh` for anything else. The process is
 * killed {@link KILL_GRACE_SEC} seconds after its time limit. An `ssh` that
 * could not connect, or lost its connection, ends with exit code 255.
 */
export const runScript: Spawner = async (destination, script, timeLimitSec) => {
  const [command, ...args] = viaSsh(destination)
    ? ["ssh", ...SSH_OPTIONS, "--", destination, "sh", "-s"]
    : ["sh", "-s"];

  let child: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: the only spawn site; feeds the measurement script to sh on the vantage, through ssh when it is remote
    child = new Deno.Command(command, {
      args,
      clearEnv: false,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return {
      exitCode: 127,
      stdout: "",
      stderr: `${command}: command not found`,
      timedOut: false,
    };
  }

  let timedOut = false;
  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
      timedOut = true;
    } catch { /* it ended in the same moment */ }
  }, (timeLimitSec + KILL_GRACE_SEC) * 1000);

  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const fed = (async () => {
    const writer = child.stdin.getWriter();
    try {
      await writer.write(new TextEncoder().encode(script));
      await writer.close();
    } catch { /* the process ended before it read everything */ }
  })();

  let status: Deno.CommandStatus;
  try {
    status = await child.status;
  } finally {
    clearTimeout(killTimer);
  }

  let pipeTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([stdout.done, stderr.done, fed]),
    new Promise<void>((resolve) => {
      pipeTimer = setTimeout(resolve, PIPE_GRACE_MS);
    }),
  ]);
  clearTimeout(pipeTimer);
  await Promise.all([stdout.cancel(), stderr.cancel()]);

  return {
    exitCode: status.code,
    stdout: stdout.text(),
    stderr: stderr.text(),
    timedOut,
  };
};

let activeSpawner: Spawner = runScript;

/** Spawns through whichever spawner is active; {@link runScript} unless replaced. */
export const spawnScript: Spawner = (destination, script, timeLimitSec) =>
  activeSpawner(destination, script, timeLimitSec);

/**
 * Replaces the active spawner and returns a function that puts the previous
 * one back. A seam for tests, so that no test starts a real transfer.
 */
export function setSpawner(spawner: Spawner): () => void {
  const previous = activeSpawner;
  activeSpawner = spawner;
  return () => {
    activeSpawner = previous;
  };
}
