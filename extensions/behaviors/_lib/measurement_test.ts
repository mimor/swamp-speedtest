import { assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import {
  closingLine,
  firstRequestBytes,
  instanceName,
  type MeasurementArgs,
  nextRequestBytes,
  runMeasurement,
  transferFigures,
} from "./measurement.ts";
import {
  DOWNLOAD_OK,
  isUpload,
  ok,
  PREFLIGHT_OK,
  UPLOAD_OK,
} from "./fixtures.ts";
import type { ScriptResult, Spawner } from "./spawn.ts";

/** A byte cap of one request, so that the download ends after its first. */
const ARGS: MeasurementArgs = {
  destination: "localhost",
  timeBudgetSec: 10,
  downloadByteCap: 99_999_999,
  uploadByteCap: 50_000_000,
};

/** The first request in full: 99,999,999 bytes in 1.1 s, 1 s of it transfer. */
const FIRST_REQUEST = "dl\t0\t200\t99999999\t0.100000\t1.100000\tBRU\t\t\n";

/**
 * A spawner that records what it was asked. The upload script gets `upload`;
 * every other call is answered from `answers` in turn.
 */
function fakeSpawner(
  answers: ScriptResult[],
  upload: ScriptResult = ok(UPLOAD_OK),
) {
  const calls: Array<
    { destination: string; script: string; timeLimitSec: number }
  > = [];
  let others = 0;
  const spawn: Spawner = (destination, script, timeLimitSec) => {
    calls.push({ destination, script, timeLimitSec });
    if (isUpload(script)) return Promise.resolve(upload);
    const answer = answers[others++];
    if (!answer) throw new Error("unexpected spawn");
    return Promise.resolve(answer);
  };
  return { spawn, calls };
}

Deno.test("the first download request is 99,999,999 bytes, or the byte cap if smaller", () => {
  assertEquals(firstRequestBytes(500_000_000), 99_999_999);
  assertEquals(firstRequestBytes(99_999_999), 99_999_999);
  assertEquals(firstRequestBytes(1_000_000), 1_000_000);
});

/** A full download request that took `totalSec` seconds, 20 ms to first byte. */
function fullRequest(totalSec: number): string {
  return `dl\t0\t200\t99999999\t0.020000\t${totalSec.toFixed(6)}\tBRU\t\t\n`;
}

/** The `--max-time` of a script's `curl` invocation. */
function maxTime(script: string): number {
  return Number(script.match(/ --max-time (\S+) /)![1]);
}

Deno.test("a further request asks for a full request, or for what the byte cap leaves", () => {
  assertEquals(nextRequestBytes(400_000_001, 8.9, 1.1), 99_999_999);
  assertEquals(nextRequestBytes(99_999_999, 8.9, 1.1), 99_999_999);
  assertEquals(nextRequestBytes(50_000_001, 8.9, 1.1), 50_000_001);
  assertEquals(nextRequestBytes(5, 8.9, 1.1), 5);
});

Deno.test("no further request follows without bytes left under the byte cap", () => {
  assertEquals(nextRequestBytes(0, 8.9, 1.1), null);
});

Deno.test("no further request follows when the time left is less than the first request took", () => {
  assertEquals(nextRequestBytes(400_000_001, 1.1, 1.1), 99_999_999);
  assertEquals(nextRequestBytes(400_000_001, 1.099999, 1.1), null);
  assertEquals(nextRequestBytes(400_000_001, 0, 1.1), null);
  assertEquals(nextRequestBytes(400_000_001, -0.2, 10.2), null);
});

Deno.test("the instance name replaces every run of other characters with one dash", () => {
  assertEquals(instanceName("localhost"), "localhost");
  assertEquals(instanceName("admin@nas.example.net"), "admin-nas.example.net");
  assertEquals(instanceName("a b//c_d-e"), "a-b-c_d-e");
});

Deno.test("speed is whole bits per second over the transfer time alone", () => {
  // Kanban #71: 99,999,999 bytes, first byte at 0.127859 s, done at 1.064621 s.
  assertEquals(transferFigures(99_999_999, 1.064621 - 0.127859), {
    bitsPerSecond: 854_005_598,
    durationMs: 937,
  });
  assertEquals(transferFigures(1_000_000, 0.5), {
    bitsPerSecond: 16_000_000,
    durationMs: 500,
  });
});

Deno.test("the closing line shows both figures in Mbit/s with one decimal and the colo", () => {
  assertEquals(
    closingLine("localhost", 912_400_000, 36_800_000, "BRU"),
    "localhost: download 912.4 Mbit/s, upload 36.8 Mbit/s (colo BRU)",
  );
});

Deno.test("the closing line drops the colo part when the colo is absent", () => {
  assertEquals(
    closingLine("localhost", 912_449_999, 36_849_999, undefined),
    "localhost: download 912.4 Mbit/s, upload 36.8 Mbit/s",
  );
});

Deno.test("there is no closing line for a direction without a figure", () => {
  assertEquals(closingLine("localhost", null, 36_800_000, undefined), null);
  assertEquals(closingLine("localhost", 912_400_000, null, "BRU"), null);
  assertEquals(closingLine("localhost", null, null, undefined), null);
  // A measured zero is a figure.
  assertEquals(
    closingLine("localhost", 0, 36_800_000, undefined),
    "localhost: download 0.0 Mbit/s, upload 36.8 Mbit/s",
  );
});

Deno.test("a good run measures the download and then the upload", async () => {
  const { spawn, calls } = fakeSpawner([ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)]);
  const times = [
    new Date("2026-12-14T03:00:00.000Z"),
    new Date("2026-12-14T03:00:02.500Z"),
  ];

  const record = await runMeasurement(ARGS, spawn, () => times.shift()!);

  assertEquals(record, {
    destination: "localhost",
    hostname: "here",
    startedAt: "2026-12-14T03:00:00.000Z",
    finishedAt: "2026-12-14T03:00:02.500Z",
    downloadBitsPerSecond: 854_005_598,
    uploadBitsPerSecond: 36_866_359,
    downloadBytes: 99_999_999,
    uploadBytes: 10_000_000,
    downloadDurationMs: 937,
    uploadDurationMs: 2170,
    colo: "BRU",
    error: null,
  });
  assertEquals(calls.map((c) => isUpload(c.script)), [false, false, true]);
});

Deno.test("the pre-flight has a fixed limit of 10 s, each direction its time budget", async () => {
  const { spawn, calls } = fakeSpawner([ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)]);

  await runMeasurement({ ...ARGS, timeBudgetSec: 42 }, spawn);

  assertEquals(calls.map((c) => c.timeLimitSec), [10, 42, 42]);
  assertEquals(
    calls.map((c) => c.destination),
    ["localhost", "localhost", "localhost"],
  );
  assertMatch(calls[1].script, / --max-time 42 /);
  assertMatch(calls[2].script, / --max-time 42 /);
});

Deno.test("the download asks for the byte cap when that is below one request", async () => {
  const { spawn, calls } = fakeSpawner([ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)]);

  await runMeasurement({ ...ARGS, downloadByteCap: 2_000_000 }, spawn);

  assertMatch(calls[1].script, /__down\?bytes=2000000'/);
});

Deno.test("a missing curl ends the run before anything is transferred", async () => {
  const { spawn, calls } = fakeSpawner([ok("curl=\nhostname=here\n")]);

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(record.error, "curl not found on localhost");
  assertEquals(record.hostname, "here");
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.downloadBytes, null);
  assertEquals(record.downloadDurationMs, null);
  assertEquals("colo" in record, false);
  assertEquals(calls.length, 1);
});

Deno.test("a pre-flight killed by its timer ends the run", async () => {
  const { spawn, calls } = fakeSpawner([
    { exitCode: 137, stdout: "", stderr: "", timedOut: true },
  ]);

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(
    record.error,
    "pre-flight on localhost: timed out after 25 s",
  );
  assertEquals(record.hostname, null);
  assertEquals(calls.length, 1);
});

Deno.test("a pre-flight script that fails ends the run", async () => {
  const failing = fakeSpawner([{
    exitCode: 2,
    stdout: "",
    stderr: "sh: 3: Syntax error\nmore\n",
    timedOut: false,
  }]);
  assertEquals(
    (await runMeasurement(ARGS, failing.spawn)).error,
    "pre-flight on localhost: script failed (exit 2): sh: 3: Syntax error",
  );

  const silent = fakeSpawner([ok("nothing usable\n")]);
  assertEquals(
    (await runMeasurement(ARGS, silent.spawn)).error,
    "pre-flight on localhost: script failed (exit 0)",
  );
});

Deno.test("a download cut by the time budget is a success", async () => {
  const { spawn } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(
      "dl\t28\t200\t31250000\t0.250911\t10.000911\tBRU\t\tOperation timed out after 10000 milliseconds\n",
    ),
  ]);

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 31_250_000);
  assertEquals(record.downloadDurationMs, 9750);
  assertEquals(record.downloadBitsPerSecond, 25_641_026);
});

Deno.test("nothing follows a first request the time budget cut", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(
      "dl\t28\t200\t31250000\t0.250000\t10.000000\tBRU\t\tOperation timed out\n",
    ),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 31_250_000);
  // The pre-flight, the first request and the upload.
  assertEquals(calls.map((c) => isUpload(c.script)), [false, false, true]);
});

Deno.test("after the first request every further request is its own curl invocation, up to the byte cap", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(FIRST_REQUEST),
    ok("dl\t0\t200\t99999999\t0.020000\t1.020000\tBRU\t\t\n"),
    ok("dl\t0\t200\t50000002\t0.010000\t0.510000\tBRU\t\t\n"),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 250_000_000 },
    spawn,
  );

  // The pre-flight, three requests and then the upload: the byte cap is
  // reached, so nothing more is asked.
  assertEquals(
    calls.map((c) => isUpload(c.script)),
    [false, false, false, false, true],
  );
  assertEquals(
    calls.slice(1, 4).map((c) => c.script.match(/bytes=\d+/g)),
    [["bytes=99999999"], ["bytes=99999999"], ["bytes=50000002"]],
  );
  // 250,000,000 bytes in 1 + 1 + 0.5 s of transfer.
  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 250_000_000);
  assertEquals(record.downloadDurationMs, 2500);
  assertEquals(record.downloadBitsPerSecond, 800_000_000);
  assertEquals(record.colo, "BRU");
});

Deno.test("every further request has the time left as its time limit and its --max-time", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(FIRST_REQUEST),
    ok(fullRequest(1.02)),
    ok(fullRequest(2.3456)),
    ok("dl\t0\t200\t5\t0.020000\t0.020100\tBRU\t\t\n"),
  ]);

  await runMeasurement({ ...ARGS, downloadByteCap: 300_000_002 }, spawn);

  // 10 s less the time_total of every request before: 1.1, then 1.02, then
  // 2.3456 s. The spawner adds the 15 s to its timer. The upload after it
  // has the whole budget again.
  assertEquals(
    calls.map((c) => c.timeLimitSec),
    [10, 10, 8.9, 7.88, 5.534, 10],
  );
  assertEquals(calls.slice(1).map((c) => maxTime(c.script)), [
    10,
    8.9,
    7.88,
    5.534,
    10,
  ]);
  for (const call of calls) assertEquals(call.destination, "localhost");
});

Deno.test("the download stops when the time left is less than the first request took", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok("dl\t0\t200\t99999999\t0.100000\t4.100000\tBRU\t\t\n"),
    ok(fullRequest(4.02)),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  // After the first request 5.9 s are left, which is more than its 4.1 s;
  // after the second 1.88 s, which is less. The byte cap would allow five.
  assertEquals(
    calls.map((c) => isUpload(c.script)),
    [false, false, false, true],
  );
  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 199_999_998);
  assertEquals(record.downloadDurationMs, 8000);
  assertEquals(record.downloadBitsPerSecond, 199_999_998);
});

Deno.test("at a steady pace as many further requests follow as fit in the time left", async () => {
  // floor((10 - 2.5) / 2.5) = 3 exactly, where the byte cap would allow four.
  const steady = "dl\t0\t200\t99999999\t0.100000\t2.500000\tBRU\t\t\n";
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ...Array.from({ length: 4 }, () => ok(steady)),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  assertEquals(calls.slice(1, 5).map((c) => maxTime(c.script)), [
    10,
    7.5,
    5,
    2.5,
  ]);
  assertEquals(calls.length, 6);
  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 399_999_996);
});

Deno.test("only the first request follows when it took more than half the budget", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok("dl\t0\t200\t99999999\t0.100000\t6.100000\tBRU\t\t\n"),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  assertEquals(calls.map((c) => isUpload(c.script)), [false, false, true]);
  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 99_999_999);
  assertEquals(record.downloadDurationMs, 6000);
});

Deno.test("the time budget is held when later requests slow down", async () => {
  // A vantage whose line slows after the first request: every further
  // request would take 6 s, and curl cuts it at the --max-time it was given.
  let spentSec = 0;
  const limits: number[] = [];
  const spawn: Spawner = (_destination, script) => {
    if (isUpload(script)) return Promise.resolve(ok(UPLOAD_OK));
    if (!script.includes("/__down")) return Promise.resolve(ok(PREFLIGHT_OK));
    const limit = maxTime(script);
    const wanted = limits.length === 0 ? 1.1 : 6;
    limits.push(limit);
    if (wanted <= limit) {
      spentSec += wanted;
      return Promise.resolve(ok(fullRequest(wanted)));
    }
    spentSec += limit;
    return Promise.resolve(ok(
      `dl\t28\t200\t20000000\t0.020000\t${
        limit.toFixed(6)
      }\tBRU\t\tOperation timed out\n`,
    ));
  };

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  // Under one --max-time of 8.9 s for each of five further requests this
  // download would transfer for 31.1 s. Now each request gets what is left:
  // the second further one is cut at 2.9 s, and nothing follows it.
  assertEquals(limits, [10, 8.9, 2.9]);
  assertEquals(Math.round(spentSec * 1000), 10_000);
  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 2 * 99_999_999 + 20_000_000);
  // 1.08 s, then 5.98 s, then 2.88 s of transfer.
  assertEquals(record.downloadDurationMs, 9940);
});

Deno.test("a slow further request leads to fewer invocations, not to an overrun", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(FIRST_REQUEST),
    ok(fullRequest(8.5)),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  // 0.4 s are left after the second request, less than the 1.1 s of the
  // first: the three requests the byte cap still allows are never asked.
  assertEquals(
    calls.map((c) => isUpload(c.script)),
    [false, false, false, true],
  );
  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 199_999_998);
});

Deno.test("a further request cut by the time budget is a success and nothing follows it", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(FIRST_REQUEST),
    ok(fullRequest(4.02)),
    ok(
      "dl\t28\t200\t50000002\t0.010000\t4.880000\tBRU\t\tOperation timed out\n",
    ),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  // The cut request leaves bytes under the byte cap, and still ends it.
  assertEquals(
    calls.map((c) => isUpload(c.script)),
    [false, false, false, false, true],
  );
  // 250,000,000 bytes in 1 + 4 + 4.87 s of transfer.
  assertEquals(record.error, null);
  assertEquals(record.downloadBytes, 250_000_000);
  assertEquals(record.downloadDurationMs, 9870);
  assertEquals(record.downloadBitsPerSecond, 202_634_245);
});

Deno.test("a failing further request fails the whole download with nulls and nothing follows it", async () => {
  const cases: Array<[ScriptResult, string]> = [
    [
      ok("dl\t0\t403\t0\t0.020000\t0.020100\tBRU\t\t\n"),
      "download: HTTP 403 (request refused or too large)",
    ],
    [
      ok("dl\t0\t429\t0\t0.020000\t0.020100\tBRU\t30\t\n"),
      "download: HTTP 429 (rate limited, retry after 30 s)",
    ],
    [
      ok("dl\t0\t429\t0\t0.020000\t0.020100\tBRU\t\t\n"),
      "download: HTTP 429 (rate limited)",
    ],
    [ok("dl\t0\t502\t0\t0.020000\t0.020100\tBRU\t\t\n"), "download: HTTP 502"],
    [
      ok("dl\t56\t200\t4096\t0.020000\t0.300000\tBRU\t\tRecv failure\n"),
      "download: curl exit 56: Recv failure",
    ],
    [
      // Cut before a byte arrived: that is no measurement.
      ok("dl\t28\t000\t0\t0.000000\t7.880000\t\t\tOperation timed out\n"),
      "download: curl exit 28: Operation timed out",
    ],
    [
      { exitCode: 137, stdout: "", stderr: "", timedOut: true },
      "download: timed out after 23 s",
    ],
    [
      {
        exitCode: 2,
        stdout: fullRequest(1.02),
        stderr: "sh: broken\n",
        timedOut: false,
      },
      "download: script failed (exit 2): sh: broken",
    ],
    [ok(""), "download: script failed (exit 0)"],
    // One invocation is one request, so it prints one line.
    [ok(fullRequest(1.02).repeat(2)), "download: script failed (exit 0)"],
  ];
  for (const [answer, error] of cases) {
    const { spawn, calls } = fakeSpawner([
      ok(PREFLIGHT_OK),
      ok(FIRST_REQUEST),
      ok(fullRequest(1.02)),
      answer,
    ]);

    const record = await runMeasurement(
      { ...ARGS, downloadByteCap: 500_000_000 },
      spawn,
    );

    assertEquals(record.error, error);
    assertEquals(record.downloadBitsPerSecond, null);
    assertEquals(record.downloadBytes, null);
    assertEquals(record.downloadDurationMs, null);
    assertEquals("colo" in record, false);
    // The pre-flight, three requests and the upload: no fourth request.
    assertEquals(
      calls.map((c) => isUpload(c.script)),
      [false, false, false, false, true],
    );
    assertEquals(record.uploadBitsPerSecond, 36_866_359);
  }
});

Deno.test("a failed download leaves its three fields null and drops the colo", async () => {
  const cases: Array<[ScriptResult, string]> = [
    [
      ok("dl\t0\t502\t0\t0.100000\t0.100100\tBRU\t\t\n"),
      "download: HTTP 502",
    ],
    [
      ok("dl\t6\t000\t0\t0.000000\t0.004211\t\t\tCould not resolve host: x\n"),
      "download: curl exit 6: Could not resolve host: x",
    ],
    [
      ok("dl\t28\t000\t0\t0.000000\t10.000000\t\t\tConnection timed out\n"),
      "download: curl exit 28: Connection timed out",
    ],
    [
      { exitCode: 137, stdout: "", stderr: "", timedOut: true },
      "download: timed out after 25 s",
    ],
    [
      {
        exitCode: 127,
        stdout: "",
        stderr: "sh: curl: gone\n",
        timedOut: false,
      },
      "download: script failed (exit 127): sh: curl: gone",
    ],
    [ok(""), "download: script failed (exit 0)"],
  ];
  for (const [answer, error] of cases) {
    const { spawn } = fakeSpawner([ok(PREFLIGHT_OK), answer]);

    const record = await runMeasurement(ARGS, spawn);

    assertEquals(record.error, error);
    assertEquals(record.hostname, "here");
    assertEquals(record.downloadBitsPerSecond, null);
    assertEquals(record.downloadBytes, null);
    assertEquals(record.downloadDurationMs, null);
    assertEquals("colo" in record, false);
  }
});

Deno.test("a download answered without a colo header has no colo", async () => {
  const { spawn } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok("dl\t0\t200\t1000000\t0.100000\t0.600000\t\t\t\n"),
  ]);

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(record.error, null);
  assertEquals(record.downloadBitsPerSecond, 16_000_000);
  assertEquals("colo" in record, false);
});

Deno.test("a cut download that was not answered with 200 is a failure", async () => {
  const { spawn } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok("dl\t28\t503\t4096\t0.100000\t10.000000\t\t\tOperation timed out\n"),
  ]);

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(record.error, "download: HTTP 503");
  assertEquals(record.downloadBitsPerSecond, null);
});

Deno.test("a curl failure without a message ends after the exit code", async () => {
  const { spawn } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok("dl\t7\t000\t0\t0.000000\t0.010000\t\t\t\n"),
  ]);

  assertEquals(
    (await runMeasurement(ARGS, spawn)).error,
    "download: curl exit 7",
  );
});

Deno.test("a spawner that cannot start anything still leaves a measurement", async () => {
  const refusing: Spawner = () => Promise.reject(new Error("cannot reach nas"));

  const record = await runMeasurement(
    { ...ARGS, destination: "nas" },
    refusing,
  );

  assertEquals(record.error, "pre-flight on nas: cannot reach nas");
  assertEquals(record.hostname, null);
  assertEquals(record.downloadBitsPerSecond, null);

  let calls = 0;
  const failingLater: Spawner = () =>
    ++calls === 1
      ? Promise.resolve(ok(PREFLIGHT_OK))
      : Promise.reject(new Error("no more processes"));
  assertEquals(
    (await runMeasurement(ARGS, failingLater)).error,
    "download: no more processes; upload: no more processes",
  );
});

Deno.test("the upload sends the upload byte cap", async () => {
  const { spawn, calls } = fakeSpawner([ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)]);

  await runMeasurement({ ...ARGS, uploadByteCap: 2_000_000 }, spawn);

  assertMatch(calls[2].script, /head -c 2000000 \/dev\/zero \| curl /);
});

Deno.test("an upload cut by the time budget is a success", async () => {
  // Kanban #72: a 50 MB upload cut at 3 s reported 14,090,240 bytes.
  const { spawn } = fakeSpawner(
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
    ok(
      "ul\t28\t100\t14090240\t0.030512\t3.000512\t\tOperation timed out after 3000 milliseconds\n",
    ),
  );

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(record.error, null);
  assertEquals(record.uploadBytes, 14_090_240);
  assertEquals(record.uploadDurationMs, 2970);
  assertEquals(record.uploadBitsPerSecond, 37_953_508);
});

Deno.test("a failed upload leaves its three fields null and keeps the download", async () => {
  const cases: Array<[ScriptResult, string]> = [
    [ok("ul\t0\t502\t50000000\t0.030000\t9.000000\t\t\n"), "upload: HTTP 502"],
    [
      ok("ul\t6\t000\t0\t0.000000\t0.004211\t\tCould not resolve host: x\n"),
      "upload: curl exit 6: Could not resolve host: x",
    ],
    [
      ok("ul\t28\t000\t0\t0.000000\t10.000000\t\tConnection timed out\n"),
      "upload: curl exit 28: Connection timed out",
    ],
    [
      ok("ul\t28\t413\t4096\t0.030000\t10.000000\t\tOperation timed out\n"),
      "upload: HTTP 413 (body too large)",
    ],
    [ok("ul\t7\t000\t0\t0.000000\t0.010000\t\t\n"), "upload: curl exit 7"],
    [
      { exitCode: 137, stdout: "", stderr: "", timedOut: true },
      "upload: timed out after 25 s",
    ],
    [
      {
        exitCode: 127,
        stdout: "",
        stderr: "sh: head: gone\n",
        timedOut: false,
      },
      "upload: script failed (exit 127): sh: head: gone",
    ],
    [ok(""), "upload: script failed (exit 0)"],
  ];
  for (const [answer, error] of cases) {
    const { spawn } = fakeSpawner([ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)], answer);

    const record = await runMeasurement(ARGS, spawn);

    assertEquals(record.error, error);
    assertEquals(record.uploadBitsPerSecond, null);
    assertEquals(record.uploadBytes, null);
    assertEquals(record.uploadDurationMs, null);
    assertEquals(record.downloadBitsPerSecond, 854_005_598);
    assertEquals(record.downloadBytes, 99_999_999);
    assertEquals(record.downloadDurationMs, 937);
    assertEquals(record.colo, "BRU");
  }
});

Deno.test("a failed download does not stop the upload, which is kept", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok("dl\t0\t502\t0\t0.100000\t0.100100\tBRU\t\t\n"),
  ]);

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(record.error, "download: HTTP 502");
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.downloadBytes, null);
  assertEquals(record.downloadDurationMs, null);
  assertEquals("colo" in record, false);
  assertEquals(record.uploadBitsPerSecond, 36_866_359);
  assertEquals(record.uploadBytes, 10_000_000);
  assertEquals(record.uploadDurationMs, 2170);
  assertEquals(calls.length, 3);
});

Deno.test("when both directions fail the two reasons are joined", async () => {
  const { spawn } = fakeSpawner(
    [
      ok(PREFLIGHT_OK),
      ok("dl\t6\t000\t0\t0.000000\t0.004211\t\t\tCould not resolve host: x\n"),
    ],
    ok("ul\t0\t502\t50000000\t0.030000\t9.000000\t\t\n"),
  );

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(
    record.error,
    "download: curl exit 6: Could not resolve host: x; upload: HTTP 502",
  );
  assertEquals(record.hostname, "here");
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.uploadBitsPerSecond, null);
  assertEquals(record.uploadBytes, null);
  assertEquals(record.uploadDurationMs, null);
});

Deno.test("no direction is tried a second time", async () => {
  const { spawn, calls } = fakeSpawner(
    [ok(PREFLIGHT_OK), ok("dl\t0\t502\t0\t0.100000\t0.100100\tBRU\t\t\n")],
    ok("ul\t0\t502\t50000000\t0.030000\t9.000000\t\t\n"),
  );

  await runMeasurement(ARGS, spawn);

  assertEquals(calls.map((c) => isUpload(c.script)), [false, false, true]);
});

Deno.test("a failed pre-flight transfers nothing in either direction", async () => {
  const { spawn, calls } = fakeSpawner([ok("curl=\nhostname=here\n")]);

  const record = await runMeasurement(ARGS, spawn);

  assertEquals(record.error, "curl not found on localhost");
  assertEquals(record.uploadBitsPerSecond, null);
  assertEquals(record.uploadBytes, null);
  assertEquals(record.uploadDurationMs, null);
  assertEquals(calls.length, 1);
});

Deno.test("an upload that could not be started fails alone", async () => {
  let calls = 0;
  const failingLast: Spawner = (_destination, script) =>
    isUpload(script)
      ? Promise.reject(new Error("no more processes"))
      : Promise.resolve(ok(++calls === 1 ? PREFLIGHT_OK : DOWNLOAD_OK));

  const record = await runMeasurement(ARGS, failingLast);

  assertEquals(record.error, "upload: no more processes");
  assertEquals(record.downloadBitsPerSecond, 854_005_598);
});

Deno.test("a download Cloudflare refuses or throttles has its fixed text", async () => {
  const cases: Array<[string, string]> = [
    [
      "dl\t0\t403\t1\t0.060000\t0.060100\tBRU\t\t\n",
      "download: HTTP 403 (request refused or too large)",
    ],
    [
      "dl\t0\t429\t9\t0.060000\t0.060100\tBRU\t30\t\n",
      "download: HTTP 429 (rate limited, retry after 30 s)",
    ],
    [
      "dl\t0\t429\t9\t0.060000\t0.060100\tBRU\t\t\n",
      "download: HTTP 429 (rate limited)",
    ],
    [
      // A date is no number of seconds: the text falls back to the short one.
      "dl\t0\t429\t9\t0.060000\t0.060100\tBRU\tWed, 16 Dec 2026 07:28:00 GMT\t\n",
      "download: HTTP 429 (rate limited)",
    ],
    // The hints of a 413 and a 429 aside, a status stands alone.
    ["dl\t0\t413\t0\t0.060000\t0.060100\tBRU\t\t\n", "download: HTTP 413"],
    ["dl\t0\t503\t0\t0.060000\t0.060100\tBRU\t30\t\n", "download: HTTP 503"],
    ["dl\t0\t204\t0\t0.060000\t0.060100\tBRU\t\t\n", "download: HTTP 204"],
  ];
  for (const [line, error] of cases) {
    const { spawn, calls } = fakeSpawner([ok(PREFLIGHT_OK), ok(line)]);

    const record = await runMeasurement(
      { ...ARGS, downloadByteCap: 500_000_000 },
      spawn,
    );

    assertEquals(record.error, error);
    assertEquals(record.downloadBitsPerSecond, null);
    assertEquals(record.downloadBytes, null);
    assertEquals(record.downloadDurationMs, null);
    // Failed at once: no further request and no second try, only the upload
    // follows.
    assertEquals(calls.map((c) => isUpload(c.script)), [false, false, true]);
    assertEquals(record.uploadBitsPerSecond, 36_866_359);
  }
});

Deno.test("an upload Cloudflare refuses or throttles has its fixed text", async () => {
  const cases: Array<[string, string]> = [
    [
      // Kanban #71: a body that is too large is refused after 64 kB.
      "ul\t0\t413\t65536\t0.030000\t0.070000\t\t\n",
      "upload: HTTP 413 (body too large)",
    ],
    [
      "ul\t0\t429\t50000000\t0.030000\t0.200000\t120\t\n",
      "upload: HTTP 429 (rate limited, retry after 120 s)",
    ],
    [
      "ul\t0\t429\t50000000\t0.030000\t0.200000\t\t\n",
      "upload: HTTP 429 (rate limited)",
    ],
    [
      "ul\t0\t429\t50000000\t0.030000\t0.200000\tsoon\t\n",
      "upload: HTTP 429 (rate limited)",
    ],
    // The hint of a 403 belongs to the download alone.
    ["ul\t0\t403\t50000000\t0.030000\t0.200000\t\t\n", "upload: HTTP 403"],
    ["ul\t0\t500\t50000000\t0.030000\t0.200000\t30\t\n", "upload: HTTP 500"],
  ];
  for (const [line, error] of cases) {
    const { spawn, calls } = fakeSpawner(
      [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
      ok(line),
    );

    const record = await runMeasurement(ARGS, spawn);

    assertEquals(record.error, error);
    assertEquals(record.uploadBitsPerSecond, null);
    assertEquals(record.uploadBytes, null);
    assertEquals(record.uploadDurationMs, null);
    assertEquals(record.downloadBitsPerSecond, 854_005_598);
    assertEquals(calls.map((c) => isUpload(c.script)), [false, false, true]);
  }
});

Deno.test("both directions throttled read as two reasons with their waits", async () => {
  const { spawn } = fakeSpawner(
    [ok(PREFLIGHT_OK), ok("dl\t0\t429\t9\t0.060000\t0.060100\tBRU\t30\t\n")],
    ok("ul\t0\t429\t50000000\t0.030000\t0.200000\t\t\n"),
  );

  assertEquals(
    (await runMeasurement(ARGS, spawn)).error,
    "download: HTTP 429 (rate limited, retry after 30 s); " +
      "upload: HTTP 429 (rate limited)",
  );
});

Deno.test("a first request that prints more than its one line is a script failure", async () => {
  const { spawn } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(FIRST_REQUEST + FIRST_REQUEST),
  ]);

  const record = await runMeasurement(
    { ...ARGS, downloadByteCap: 500_000_000 },
    spawn,
  );

  assertEquals(record.error, "download: script failed (exit 0)");
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.downloadBytes, null);
  assertEquals(record.downloadDurationMs, null);
  assertEquals("colo" in record, false);
  assertEquals(record.uploadBitsPerSecond, 36_866_359);
});

Deno.test("a pre-flight failure of any kind leaves both directions null and transfers nothing", async () => {
  const cases: Array<[ScriptResult, string]> = [
    [
      { exitCode: 137, stdout: "", stderr: "", timedOut: true },
      "pre-flight on nas: timed out after 25 s",
    ],
    [
      {
        exitCode: 127,
        stdout: "",
        stderr: "\nsh: 1: uname: not found\nmore\n",
        timedOut: false,
      },
      "pre-flight on nas: script failed (exit 127): sh: 1: uname: not found",
    ],
    [
      // The exit code decides, however usable the output looks.
      { exitCode: 3, stdout: PREFLIGHT_OK, stderr: "", timedOut: false },
      "pre-flight on nas: script failed (exit 3)",
    ],
    [
      { exitCode: 0, stdout: "", stderr: "a warning\n", timedOut: false },
      "pre-flight on nas: script failed (exit 0): a warning",
    ],
    [ok("Welcome to nas\n"), "pre-flight on nas: script failed (exit 0)"],
    [ok("curl=\nhostname=nas\n"), "curl not found on nas"],
  ];
  for (const [answer, error] of cases) {
    const { spawn, calls } = fakeSpawner([answer]);

    const record = await runMeasurement({ ...ARGS, destination: "nas" }, spawn);

    assertEquals(record.error, error);
    assertEquals(record.destination, "nas");
    assertEquals(record.downloadBitsPerSecond, null);
    assertEquals(record.downloadBytes, null);
    assertEquals(record.downloadDurationMs, null);
    assertEquals(record.uploadBitsPerSecond, null);
    assertEquals(record.uploadBytes, null);
    assertEquals(record.uploadDurationMs, null);
    assertEquals("colo" in record, false);
    assertEquals(calls.length, 1);
  }
});

Deno.test("a direction killed by its timer names the time limit plus 15 in whole seconds", async () => {
  const killed = { exitCode: 137, stdout: "", stderr: "", timedOut: true };

  const both = fakeSpawner([ok(PREFLIGHT_OK), killed], killed);
  assertEquals(
    (await runMeasurement({ ...ARGS, timeBudgetSec: 42 }, both.spawn)).error,
    "download: timed out after 57 s; upload: timed out after 57 s",
  );

  // A further request has what is left of the budget: 60 s less 1.6 s, plus
  // 15.
  const further = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok("dl\t0\t200\t99999999\t0.100000\t1.600000\tBRU\t\t\n"),
    killed,
  ]);
  assertEquals(
    (await runMeasurement(
      { ...ARGS, timeBudgetSec: 60, downloadByteCap: 500_000_000 },
      further.spawn,
    )).error,
    "download: timed out after 73 s",
  );
});

Deno.test("a script failing without a word on stderr ends its text after the parenthesis", async () => {
  const silent = { exitCode: 3, stdout: "", stderr: " \n", timedOut: false };
  const { spawn } = fakeSpawner([ok(PREFLIGHT_OK), silent], silent);

  assertEquals(
    (await runMeasurement(ARGS, spawn)).error,
    "download: script failed (exit 3); upload: script failed (exit 3)",
  );
});

const REMOTE: MeasurementArgs = {
  ...ARGS,
  destination: "admin@nas.example.net",
};

/** What `ssh` leaves behind when it fails by itself. */
function sshFailed(stderr: string): ScriptResult {
  return { exitCode: 255, stdout: "", stderr, timedOut: false };
}

Deno.test("ssh failing in the pre-flight ends the run with the host never reached", async () => {
  const { spawn, calls } = fakeSpawner([
    sshFailed(
      "ssh: connect to host nas.example.net port 22: Connection refused\r\nmore\n",
    ),
  ]);

  const record = await runMeasurement(REMOTE, spawn);

  assertEquals(
    record.error,
    "ssh to admin@nas.example.net failed: " +
      "ssh: connect to host nas.example.net port 22: Connection refused",
  );
  assertEquals(record.hostname, null);
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.uploadBitsPerSecond, null);
  assertEquals(calls.length, 1);
});

Deno.test("ssh failing without a word reads exit 255", async () => {
  const preflight = fakeSpawner([sshFailed("")]);
  assertEquals(
    (await runMeasurement(REMOTE, preflight.spawn)).error,
    "ssh to admin@nas.example.net failed: exit 255",
  );

  const direction = fakeSpawner([ok(PREFLIGHT_OK), sshFailed(" \n")]);
  assertEquals(
    (await runMeasurement(REMOTE, direction.spawn)).error,
    "download: ssh to admin@nas.example.net failed: exit 255",
  );
});

Deno.test("ssh failing in the download after a good pre-flight keeps the upload", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    sshFailed("Connection to nas.example.net closed by remote host.\n"),
  ]);

  const record = await runMeasurement(REMOTE, spawn);

  assertEquals(
    record.error,
    "download: ssh to admin@nas.example.net failed: " +
      "Connection to nas.example.net closed by remote host.",
  );
  assertEquals(record.hostname, "here");
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.downloadBytes, null);
  assertEquals(record.downloadDurationMs, null);
  assertEquals("colo" in record, false);
  assertEquals(record.uploadBitsPerSecond, 36_866_359);
  assertEquals(record.uploadBytes, 10_000_000);
  assertEquals(calls.length, 3);
  assertEquals(calls.map((c) => c.destination), [
    "admin@nas.example.net",
    "admin@nas.example.net",
    "admin@nas.example.net",
  ]);
});

Deno.test("ssh failing on a further request of the download fails the download alone", async () => {
  const { spawn, calls } = fakeSpawner([
    ok(PREFLIGHT_OK),
    ok(FIRST_REQUEST),
    ok(fullRequest(1.02)),
    sshFailed("client_loop: send disconnect: Broken pipe\n"),
  ]);

  const record = await runMeasurement(
    { ...REMOTE, downloadByteCap: 500_000_000 },
    spawn,
  );

  assertEquals(
    record.error,
    "download: ssh to admin@nas.example.net failed: " +
      "client_loop: send disconnect: Broken pipe",
  );
  assertEquals(record.downloadBytes, null);
  assertEquals(record.downloadBitsPerSecond, null);
  // Nothing follows the failed request but the upload.
  assertEquals(
    calls.map((c) => isUpload(c.script)),
    [false, false, false, false, true],
  );
  assertEquals(record.uploadBytes, 10_000_000);
});

Deno.test("ssh failing in the upload keeps the download", async () => {
  const { spawn } = fakeSpawner(
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
    sshFailed(
      "ssh: connect to host nas.example.net port 22: No route to host\n",
    ),
  );

  const record = await runMeasurement(REMOTE, spawn);

  assertEquals(
    record.error,
    "upload: ssh to admin@nas.example.net failed: " +
      "ssh: connect to host nas.example.net port 22: No route to host",
  );
  assertEquals(record.downloadBitsPerSecond, 854_005_598);
  assertEquals(record.colo, "BRU");
  assertEquals(record.uploadBitsPerSecond, null);
  assertEquals(record.uploadBytes, null);
  assertEquals(record.uploadDurationMs, null);
});

Deno.test("ssh failing in both directions joins the two reasons", async () => {
  const { spawn } = fakeSpawner(
    [
      ok(PREFLIGHT_OK),
      sshFailed(
        "kex_exchange_identification: read: Connection reset by peer\n",
      ),
    ],
    sshFailed(""),
  );

  assertEquals(
    (await runMeasurement(REMOTE, spawn)).error,
    "download: ssh to admin@nas.example.net failed: " +
      "kex_exchange_identification: read: Connection reset by peer; " +
      "upload: ssh to admin@nas.example.net failed: exit 255",
  );
});

Deno.test("an ssh killed by the timer reads as timed out, not as an ssh failure", async () => {
  const { spawn } = fakeSpawner([
    { exitCode: 255, stdout: "", stderr: "", timedOut: true },
  ]);

  assertEquals(
    (await runMeasurement(REMOTE, spawn)).error,
    "pre-flight on admin@nas.example.net: timed out after 25 s",
  );
});

Deno.test("exit 255 on the local host is a failed script, since no ssh ran", async () => {
  const preflight = fakeSpawner([sshFailed("sh: 1: oops\n")]);
  assertEquals(
    (await runMeasurement(ARGS, preflight.spawn)).error,
    "pre-flight on localhost: script failed (exit 255): sh: 1: oops",
  );

  const direction = fakeSpawner([ok(PREFLIGHT_OK), sshFailed("")]);
  assertEquals(
    (await runMeasurement(ARGS, direction.spawn)).error,
    "download: script failed (exit 255)",
  );
});
