import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./speedtest.ts";
import {
  DOWNLOAD_OK,
  isUpload,
  ok,
  PREFLIGHT_OK,
  UPLOAD_OK,
} from "./_lib/fixtures.ts";
import { type ScriptResult, setSpawner, type Spawner } from "./_lib/spawn.ts";

const UPLOAD_502 = "ul\t0\t502\t50000000\t0.030000\t9.000000\t\t\n";

/** A byte cap of one request, so that the download ends after its first. */
const ONE_REQUEST = { downloadByteCap: 99_999_999 };

/**
 * Runs `measure` on a definition with the given global arguments, the spawner
 * replaced by one that gives the upload script `upload` and answers every
 * other call with `answers` in turn.
 */
async function measure(
  globalArguments: Record<string, unknown>,
  answers: ScriptResult[],
  upload: ScriptResult = ok(UPLOAD_OK),
) {
  const scripts: string[] = [];
  let others = 0;
  const fake: Spawner = (_destination, script) => {
    scripts.push(script);
    if (isUpload(script)) return Promise.resolve(upload);
    const answer = answers[others++];
    if (!answer) throw new Error("unexpected spawn");
    return Promise.resolve(answer);
  };
  const test = createModelTestContext({
    globalArgs: behavior.globalArguments.parse(globalArguments),
    methodName: "measure",
  });
  const overrides: unknown[] = [];
  const write = test.context.writeResource;
  const context = {
    ...test.context,
    writeResource: (
      specName: string,
      name: string,
      data: Record<string, unknown>,
      override?: unknown,
    ) => {
      overrides.push(override);
      return write(specName, name, data);
    },
  };

  const restore = setSpawner(fake);
  let result: Awaited<ReturnType<typeof behavior.methods.measure.execute>>;
  let thrown: unknown;
  try {
    result = await behavior.methods.measure.execute({}, context);
  } catch (error) {
    thrown = error;
  } finally {
    restore();
  }
  return { ...test, result: result!, thrown, overrides, scripts };
}

Deno.test("one behavior @mimor/speedtest with one method and one resource", () => {
  assertEquals(behavior.type, "@mimor/speedtest");
  assertEquals(Object.keys(behavior.methods), ["measure"]);
  assertEquals(behavior.methods.measure.arguments.parse({}), {});
  assertEquals("kind" in behavior.methods.measure, false);
  assertEquals(Object.keys(behavior.resources), ["measurement"]);
  assertEquals(behavior.resources.measurement.lifetime, "infinite");
});

Deno.test("the five global arguments have the spec's defaults", () => {
  assertEquals(behavior.globalArguments.parse({}), {
    destination: "localhost",
    timeBudgetSec: 10,
    downloadByteCap: 500_000_000,
    uploadByteCap: 50_000_000,
    measurementHistory: "365d",
  });
});

Deno.test("every global argument carries a describe text", () => {
  for (const [name, schema] of Object.entries(behavior.globalArguments.shape)) {
    assert(
      (schema.description ?? "").length > 20,
      `${name} has no describe text`,
    );
  }
});

Deno.test("values at the edges of each range are accepted", () => {
  const accepted = [
    { timeBudgetSec: 1 },
    { timeBudgetSec: 60 },
    { downloadByteCap: 1_000_000 },
    { downloadByteCap: 5_000_000_000 },
    { uploadByteCap: 1_000_000 },
    { uploadByteCap: 250_000_000 },
    { measurementHistory: 1 },
    { measurementHistory: 50 },
    { measurementHistory: "1y" },
    { measurementHistory: "6mo" },
    { destination: "admin@nas.example.net" },
  ];
  for (const args of accepted) {
    assert(
      behavior.globalArguments.safeParse(args).success,
      JSON.stringify(args),
    );
  }
});

Deno.test("out-of-range values are refused, nothing is clamped", () => {
  const refused = [
    { timeBudgetSec: 0 },
    { timeBudgetSec: 61 },
    { timeBudgetSec: 1.5 },
    { downloadByteCap: 999_999 },
    { downloadByteCap: 5_000_000_001 },
    { uploadByteCap: 999_999 },
    { uploadByteCap: 250_000_001 },
    { measurementHistory: 0 },
    { measurementHistory: -1 },
    { measurementHistory: 1.5 },
    { measurementHistory: "0d" },
    { measurementHistory: "0" },
    { measurementHistory: "soon" },
    { measurementHistory: "365 d" },
  ];
  for (const args of refused) {
    assertEquals(
      behavior.globalArguments.safeParse(args).success,
      false,
      JSON.stringify(args),
    );
  }
});

Deno.test("a destination that is empty or starts with a dash is refused", () => {
  for (const destination of ["", "-oProxyCommand=evil", "-"]) {
    assertEquals(
      behavior.globalArguments.safeParse({ destination }).success,
      false,
      destination,
    );
  }
});

Deno.test("measure stores the run as a measurement and returns its handle", async () => {
  const run = await measure(ONE_REQUEST, [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)]);

  assertEquals(run.thrown, undefined);
  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].specName, "measurement");
  assertEquals(written[0].name, "localhost");
  assertEquals(run.result, { dataHandles: [written[0].handle] });

  const record = written[0].data;
  assertEquals(record.destination, "localhost");
  assertEquals(record.hostname, "here");
  assertEquals(record.downloadBitsPerSecond, 854_005_598);
  assertEquals(record.downloadBytes, 99_999_999);
  assertEquals(record.downloadDurationMs, 937);
  assertEquals(record.uploadBitsPerSecond, 36_866_359);
  assertEquals(record.uploadBytes, 10_000_000);
  assertEquals(record.uploadDurationMs, 2170);
  assertEquals(record.colo, "BRU");
  assertEquals(record.error, null);
  assert(behavior.resources.measurement.schema.safeParse(record).success);
});

Deno.test("measure logs the closing line at info level", async () => {
  const run = await measure(ONE_REQUEST, [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)]);

  assertEquals(
    run.getLogsByLevel("info").map((log) => log.message),
    ["localhost: download 854.0 Mbit/s, upload 36.9 Mbit/s (colo BRU)"],
  );
});

Deno.test("the closing line drops the colo part when the colo is absent", async () => {
  const run = await measure(ONE_REQUEST, [
    ok(PREFLIGHT_OK),
    ok("dl\t0\t200\t1000000\t0.100000\t0.600000\t\t\t\n"),
  ]);

  assertEquals(
    run.getLogsByLevel("info").map((log) => log.message),
    ["localhost: download 16.0 Mbit/s, upload 36.9 Mbit/s"],
  );
  assertEquals("colo" in run.getWrittenResources()[0].data, false);
});

Deno.test("measurementHistory is passed as the record's version retention", async () => {
  const byDefault = await measure(ONE_REQUEST, [
    ok(PREFLIGHT_OK),
    ok(DOWNLOAD_OK),
  ]);
  assertEquals(byDefault.overrides, [{ garbageCollection: "365d" }]);

  const counted = await measure(
    { ...ONE_REQUEST, measurementHistory: 30 },
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
  );
  assertEquals(counted.overrides, [{ garbageCollection: 30 }]);

  // The CLI hands --global-arg values over as text.
  const typed = await measure(
    { ...ONE_REQUEST, measurementHistory: "30" },
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
  );
  assertEquals(typed.overrides, [{ garbageCollection: 30 }]);
});

Deno.test("the download follows the definition's budget and byte cap", async () => {
  const run = await measure(
    { timeBudgetSec: 5, downloadByteCap: 2_000_000 },
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
  );

  assert(run.scripts[1].includes(" --max-time 5 "));
  assert(run.scripts[1].includes("__down?bytes=2000000'"));
});

Deno.test("with default arguments the download goes on request by request up to the byte cap", async () => {
  const full = "dl\t0\t200\t99999999\t0.020000\t1.020000\tBRU\t\t\n";
  const run = await measure({}, [
    ok(PREFLIGHT_OK),
    ok("dl\t0\t200\t99999999\t0.100000\t1.100000\tBRU\t\t\n"),
    ...Array.from({ length: 4 }, () => ok(full)),
    ok("dl\t0\t200\t5\t0.020000\t0.020001\tBRU\t\t\n"),
  ]);

  assertEquals(run.thrown, undefined);
  assertEquals(run.scripts.map(isUpload), [
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    true,
  ]);
  assertEquals(
    run.scripts.slice(1, 7).map((script) => script.match(/bytes=\d+/g)),
    [
      ["bytes=99999999"],
      ["bytes=99999999"],
      ["bytes=99999999"],
      ["bytes=99999999"],
      ["bytes=99999999"],
      ["bytes=5"],
    ],
  );
  // Each request has what the ones before it left of the 10 s.
  assertEquals(
    run.scripts.slice(1, 7).map((script) =>
      script.match(/ --max-time (\S+) /)![1]
    ),
    ["10", "8.9", "7.88", "6.86", "5.84", "4.82"],
  );

  // 500,000,000 bytes in five seconds of transfer and one microsecond.
  const record = run.getWrittenResources()[0].data;
  assertEquals(record.downloadBytes, 500_000_000);
  assertEquals(record.downloadDurationMs, 5000);
  assertEquals(record.downloadBitsPerSecond, 799_999_840);
  assertEquals(
    run.getLogsByLevel("info").map((log) => log.message),
    ["localhost: download 800.0 Mbit/s, upload 36.9 Mbit/s (colo BRU)"],
  );
  // The upload after it has the default byte cap and the whole budget again.
  assert(run.scripts[7].includes("head -c 50000000 /dev/zero | curl -q "));
  assert(run.scripts[7].includes(" --max-time 10 "));
  assertEquals(record.uploadBitsPerSecond, 36_866_359);
});

Deno.test("the upload follows the definition's budget and byte cap", async () => {
  const run = await measure(
    { ...ONE_REQUEST, timeBudgetSec: 5, uploadByteCap: 2_000_000 },
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
  );

  assertEquals(run.scripts.map(isUpload), [false, false, true]);
  assert(run.scripts[2].includes("head -c 2000000 /dev/zero | curl -q "));
  assert(run.scripts[2].includes(" --max-time 5 "));
});

Deno.test("when curl is missing the record is written and then measure throws", async () => {
  const run = await measure({}, [ok("curl=\nhostname=here\n")]);

  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].name, "localhost");
  assertEquals(written[0].data.error, "curl not found on localhost");
  assertEquals(written[0].data.hostname, "here");
  assertEquals(written[0].data.downloadBitsPerSecond, null);
  assert(
    behavior.resources.measurement.schema.safeParse(written[0].data).success,
  );
  await assertRejects(
    () => Promise.reject(run.thrown),
    Error,
    "curl not found on localhost",
  );
  assertEquals(run.getLogs(), []);
  assertEquals(run.scripts.length, 1);
});

Deno.test("a failed download is recorded and thrown, with nothing extra logged", async () => {
  const run = await measure({}, [
    ok(PREFLIGHT_OK),
    ok("dl\t0\t502\t0\t0.100000\t0.100100\tBRU\t\t\n"),
  ]);

  assertEquals(run.getWrittenResources()[0].data.error, "download: HTTP 502");
  assertEquals((run.thrown as Error).message, "download: HTTP 502");
  assertEquals(run.getLogs(), []);
});

Deno.test("a failed download keeps the upload in the record that is written before the throw", async () => {
  const run = await measure({}, [
    ok(PREFLIGHT_OK),
    ok("dl\t0\t502\t0\t0.100000\t0.100100\tBRU\t\t\n"),
  ]);

  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  const record = written[0].data;
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.downloadBytes, null);
  assertEquals(record.downloadDurationMs, null);
  assertEquals("colo" in record, false);
  assertEquals(record.uploadBitsPerSecond, 36_866_359);
  assertEquals(record.uploadBytes, 10_000_000);
  assertEquals(record.uploadDurationMs, 2170);
  assert(behavior.resources.measurement.schema.safeParse(record).success);
  assertEquals((run.thrown as Error).message, "download: HTTP 502");
});

Deno.test("a failed upload keeps the download in the record that is written before the throw", async () => {
  const run = await measure(
    ONE_REQUEST,
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
    ok(UPLOAD_502),
  );

  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  const record = written[0].data;
  assertEquals(record.error, "upload: HTTP 502");
  assertEquals(record.downloadBitsPerSecond, 854_005_598);
  assertEquals(record.downloadBytes, 99_999_999);
  assertEquals(record.downloadDurationMs, 937);
  assertEquals(record.colo, "BRU");
  assertEquals(record.uploadBitsPerSecond, null);
  assertEquals(record.uploadBytes, null);
  assertEquals(record.uploadDurationMs, null);
  assert(behavior.resources.measurement.schema.safeParse(record).success);
  assertEquals((run.thrown as Error).message, "upload: HTTP 502");
  assertEquals(run.getLogs(), []);
});

Deno.test("when both directions fail the record holds both reasons and measure throws them", async () => {
  const run = await measure(
    {},
    [ok(PREFLIGHT_OK), ok("dl\t0\t502\t0\t0.100000\t0.100100\tBRU\t\t\n")],
    ok(UPLOAD_502),
  );

  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  const record = written[0].data;
  assertEquals(record.error, "download: HTTP 502; upload: HTTP 502");
  assertEquals(record.hostname, "here");
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.uploadBitsPerSecond, null);
  assert(behavior.resources.measurement.schema.safeParse(record).success);
  assertEquals(
    (run.thrown as Error).message,
    "download: HTTP 502; upload: HTTP 502",
  );
  assertEquals(run.getLogs(), []);
  assertEquals(run.scripts.length, 3);
});

Deno.test("a throttled run is recorded and thrown with the Retry-After value", async () => {
  const run = await measure(
    {},
    [
      ok(PREFLIGHT_OK),
      ok("dl\t0\t429\t9\t0.060000\t0.060100\tBRU\t30\t\n"),
    ],
    ok("ul\t0\t429\t50000000\t0.030000\t0.200000\t\t\n"),
  );

  const error = "download: HTTP 429 (rate limited, retry after 30 s); " +
    "upload: HTTP 429 (rate limited)";
  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].data.error, error);
  assertEquals(written[0].data.downloadBitsPerSecond, null);
  assertEquals(written[0].data.uploadBitsPerSecond, null);
  assert(
    behavior.resources.measurement.schema.safeParse(written[0].data).success,
  );
  assertEquals((run.thrown as Error).message, error);
  assertEquals(run.getLogs(), []);
  // No direction is tried again: the pre-flight, one download, one upload.
  assertEquals(run.scripts.map(isUpload), [false, false, true]);
});

Deno.test("a pre-flight that fails is recorded with both directions null and thrown", async () => {
  const run = await measure({}, [
    { exitCode: 2, stdout: "", stderr: "sh: broken\n", timedOut: false },
  ]);

  const error = "pre-flight on localhost: script failed (exit 2): sh: broken";
  const record = run.getWrittenResources()[0].data;
  assertEquals(record.error, error);
  assertEquals(record.hostname, null);
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.uploadBitsPerSecond, null);
  assert(behavior.resources.measurement.schema.safeParse(record).success);
  assertEquals((run.thrown as Error).message, error);
  assertEquals(run.getLogs(), []);
  assertEquals(run.scripts.length, 1);
});

Deno.test("the record is already written when measure throws", async () => {
  const fake: Spawner = (_destination, script) =>
    Promise.resolve(
      ok(
        isUpload(script)
          ? UPLOAD_502
          : script.includes("/__down")
          ? DOWNLOAD_OK
          : PREFLIGHT_OK,
      ),
    );
  const test = createModelTestContext({
    globalArgs: behavior.globalArguments.parse(ONE_REQUEST),
    methodName: "measure",
  });
  const events: string[] = [];
  const write = test.context.writeResource;
  const context = {
    ...test.context,
    writeResource: async (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      const handle = await write(specName, name, data);
      events.push(`written: ${data.error}`);
      return handle;
    },
  };

  const restore = setSpawner(fake);
  try {
    await behavior.methods.measure.execute({}, context);
  } catch (error) {
    events.push(`thrown: ${(error as Error).message}`);
  } finally {
    restore();
  }

  assertEquals(events, [
    "written: upload: HTTP 502",
    "thrown: upload: HTTP 502",
  ]);
});

Deno.test("a remote destination is measured under its sanitised instance name", async () => {
  const run = await measure(
    { ...ONE_REQUEST, destination: "admin@nas.example.net" },
    [ok(PREFLIGHT_OK), ok(DOWNLOAD_OK)],
  );

  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].name, "admin-nas.example.net");
  assertEquals(written[0].data.destination, "admin@nas.example.net");
  assertEquals(run.thrown, undefined);
  assertEquals(
    run.getLogsByLevel("info").map((log) => log.message),
    [
      "admin@nas.example.net: download 854.0 Mbit/s, upload 36.9 Mbit/s (colo BRU)",
    ],
  );
});

Deno.test("an unreachable host is recorded with both directions null and then thrown", async () => {
  const text = "ssh to nas failed: ssh: Could not resolve hostname nas: " +
    "Name or service not known";
  const run = await measure({ destination: "nas" }, [{
    exitCode: 255,
    stdout: "",
    stderr: "ssh: Could not resolve hostname nas: Name or service not known\n",
    timedOut: false,
  }]);

  const written = run.getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].name, "nas");
  const record = written[0].data;
  assertEquals(record.error, text);
  assertEquals(record.hostname, null);
  assertEquals(record.downloadBitsPerSecond, null);
  assertEquals(record.uploadBitsPerSecond, null);
  assert(behavior.resources.measurement.schema.safeParse(record).success);
  assertEquals((run.thrown as Error).message, text);
  assertEquals(run.scripts.length, 1);
});
