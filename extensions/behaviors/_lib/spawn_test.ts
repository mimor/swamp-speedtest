import { assertEquals } from "jsr:@std/assert@1.0.19";
import { FakeTime } from "jsr:@std/testing@1.0.21/time";
import { runScript, viaSsh } from "./spawn.ts";

/** One `Deno.Command` the helper created, and what it did with it. */
interface CapturedSpawn {
  command: string;
  options: Deno.CommandOptions;
  stdin: string;
  killedWith: string[];
}

/** How a stubbed child behaves. */
interface ChildScript {
  stdout?: string;
  stderr?: string;
  /** Exit code the child ends with by itself; leave out for a child that hangs. */
  exitCode?: number;
  /** Keep the output pipes open after the child ended, as a grandchild would. */
  holdPipes?: boolean;
}

/**
 * Runs `fn` with `Deno.Command` replaced by a stub whose `spawn()` works.
 * `withMockedCommand` from `@swamp-club/swamp-testing` cannot stand in here:
 * it supports `output()` only, and a script fed on stdin needs `spawn()`.
 */
async function withStubbedSpawn<T>(
  child: ChildScript,
  fn: () => Promise<T>,
): Promise<{ result: T; spawns: CapturedSpawn[] }> {
  const spawns: CapturedSpawn[] = [];
  const Original = Deno.Command;
  const encoder = new TextEncoder();

  class StubCommand {
    #captured: CapturedSpawn;

    constructor(command: string | URL, options: Deno.CommandOptions = {}) {
      this.#captured = {
        command: command.toString(),
        options,
        stdin: "",
        killedWith: [],
      };
      spawns.push(this.#captured);
    }

    spawn() {
      const captured = this.#captured;
      const decoder = new TextDecoder();
      const status = Promise.withResolvers<Deno.CommandStatus>();
      const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
      const pipe = (text: string | undefined) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (text) controller.enqueue(encoder.encode(text));
            controllers.push(controller);
          },
        });
      const end = (code: number, signal: Deno.Signal | null) => {
        if (!child.holdPipes) {
          for (const controller of controllers) {
            try {
              controller.close();
            } catch { /* already cancelled */ }
          }
        }
        status.resolve({ success: code === 0, code, signal });
      };
      const stdout = pipe(child.stdout);
      const stderr = pipe(child.stderr);
      if (child.exitCode !== undefined) end(child.exitCode, null);
      return {
        stdin: new WritableStream<Uint8Array>({
          write(chunk) {
            captured.stdin += decoder.decode(chunk, { stream: true });
          },
        }),
        stdout,
        stderr,
        status: status.promise,
        kill(signal: Deno.Signal = "SIGTERM") {
          captured.killedWith.push(signal);
          end(137, "SIGKILL");
        },
      };
    }
  }

  Object.defineProperty(Deno, "Command", {
    value: StubCommand,
    configurable: true,
    writable: true,
  });
  try {
    return { result: await fn(), spawns };
  } finally {
    Object.defineProperty(Deno, "Command", {
      value: Original,
      configurable: true,
      writable: true,
    });
  }
}

Deno.test("localhost feeds the script to sh -s, with no ssh in front", async () => {
  const { result, spawns } = await withStubbedSpawn(
    { stdout: "hello\n", stderr: "warned\n", exitCode: 0 },
    () => runScript("localhost", "echo hello\nexit 0\n", 10),
  );

  assertEquals(spawns.length, 1);
  assertEquals(spawns[0].command, "sh");
  assertEquals(spawns[0].options.args, ["-s"]);
  assertEquals(spawns[0].stdin, "echo hello\nexit 0\n");
  assertEquals(result, {
    exitCode: 0,
    stdout: "hello\n",
    stderr: "warned\n",
    timedOut: false,
  });
});

Deno.test("the child inherits the whole environment, clearEnv false written out", async () => {
  const { spawns } = await withStubbedSpawn(
    { exitCode: 0 },
    () => runScript("localhost", "exit 0\n", 10),
  );

  assertEquals(spawns[0].options.clearEnv, false);
  assertEquals(spawns[0].options.env, undefined);
});

Deno.test("a script's own exit code is passed on", async () => {
  const { result } = await withStubbedSpawn(
    { stderr: "boom\n", exitCode: 3 },
    () => runScript("localhost", "exit 3\n", 10),
  );

  assertEquals(result.exitCode, 3);
  assertEquals(result.stderr, "boom\n");
  assertEquals(result.timedOut, false);
});

Deno.test("a process is killed at its time limit plus 15 seconds", async () => {
  using time = new FakeTime();
  const run = withStubbedSpawn(
    { stdout: "partial\n" },
    () => runScript("localhost", "sleep 1000\n", 10),
  );

  await time.tickAsync(24_999);
  let settled = false;
  run.then(() => settled = true);
  await time.tickAsync(0);
  assertEquals(settled, false);

  await time.tickAsync(1);
  await time.runMicrotasks();
  const { result, spawns } = await run;

  assertEquals(spawns[0].killedWith, ["SIGKILL"]);
  assertEquals(result.timedOut, true);
  assertEquals(result.stdout, "partial\n");
});

Deno.test("pipes a grandchild still holds are waited on for a bounded time", async () => {
  using time = new FakeTime();
  const run = withStubbedSpawn(
    { stdout: "so far\n", exitCode: 0, holdPipes: true },
    () => runScript("localhost", "sleep 1000 &\nexit 0\n", 10),
  );

  await time.tickAsync(2_000);
  await time.runMicrotasks();
  const { result, spawns } = await run;

  assertEquals(result, {
    exitCode: 0,
    stdout: "so far\n",
    stderr: "",
    timedOut: false,
  });
  assertEquals(spawns[0].killedWith, []);
});

Deno.test("a missing sh reads as a failed script", async () => {
  const Original = Deno.Command;
  Object.defineProperty(Deno, "Command", {
    value: class {
      spawn() {
        throw new Deno.errors.NotFound("no such file");
      }
    },
    configurable: true,
    writable: true,
  });
  try {
    assertEquals(await runScript("localhost", "exit 0\n", 10), {
      exitCode: 127,
      stdout: "",
      stderr: "sh: command not found",
      timedOut: false,
    });
  } finally {
    Object.defineProperty(Deno, "Command", {
      value: Original,
      configurable: true,
      writable: true,
    });
  }
});

Deno.test("any other destination gets the same script through ssh", async () => {
  const script = "echo hello\nexit 0\n";
  const local = await withStubbedSpawn(
    { exitCode: 0 },
    () => runScript("localhost", script, 10),
  );
  const { result, spawns } = await withStubbedSpawn(
    { stdout: "hello\n", exitCode: 0 },
    () => runScript("admin@nas.example.net", script, 10),
  );

  assertEquals(spawns.length, 1);
  assertEquals(spawns[0].command, "ssh");
  assertEquals(spawns[0].options.args, [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "--",
    "admin@nas.example.net",
    "sh",
    "-s",
  ]);
  assertEquals(spawns[0].stdin, script);
  assertEquals(spawns[0].stdin, local.spawns[0].stdin);
  assertEquals(spawns[0].options.clearEnv, false);
  assertEquals(spawns[0].options.env, undefined);
  assertEquals(result.stdout, "hello\n");
});

Deno.test("an ssh that fails passes on its exit 255 and what it said", async () => {
  const { result } = await withStubbedSpawn(
    {
      stderr: "ssh: connect to host nas port 22: Connection refused\n",
      exitCode: 255,
    },
    () => runScript("nas", "exit 0\n", 10),
  );

  assertEquals(result, {
    exitCode: 255,
    stdout: "",
    stderr: "ssh: connect to host nas port 22: Connection refused\n",
    timedOut: false,
  });
});

Deno.test("only localhost goes without ssh", () => {
  assertEquals(viaSsh("localhost"), false);
  assertEquals(viaSsh("nas"), true);
  assertEquals(viaSsh("admin@nas.example.net"), true);
  assertEquals(viaSsh("127.0.0.1"), true);
});

Deno.test("a real sh runs the script it is fed", async () => {
  const result = await runScript(
    "localhost",
    "printf 'out\\n'\nprintf 'err\\n' >&2\nexit 4\n",
    10,
  );

  assertEquals(result, {
    exitCode: 4,
    stdout: "out\n",
    stderr: "err\n",
    timedOut: false,
  });
});
