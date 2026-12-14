import { assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import {
  downloadScript,
  parseDownload,
  parsePreflight,
  parseUpload,
  preflightScript,
  uploadScript,
} from "./scripts.ts";

/** Every command line of a script that invokes curl. */
function curlInvocations(script: string): string[] {
  return script.split("\n").filter((line) => /(^|\|\s*)curl\s/.test(line));
}

Deno.test("every script sets LC_ALL=C itself and ends with exit 0", () => {
  const scripts = [
    preflightScript(),
    downloadScript(1_000_000, 10),
    downloadScript(5, 8.5),
    uploadScript(50_000_000, 10),
  ];
  for (const script of scripts) {
    const lines = script.trimEnd().split("\n");
    assertEquals(lines.slice(0, 2), ["LC_ALL=C", "export LC_ALL"]);
    assertEquals(lines.at(-1), "exit 0");
  }
});

Deno.test("the pre-flight runs command -v curl and uname -n, and no curl", () => {
  const script = preflightScript();
  assertMatch(script, /command -v curl/);
  assertMatch(script, /uname -n/);
  assertEquals(curlInvocations(script), []);
});

Deno.test("every curl invocation starts with -q and carries --noproxy '*'", () => {
  const invocations = [
    ...curlInvocations(downloadScript(99_999_999, 10)),
    ...curlInvocations(downloadScript(5, 8.5)),
    ...curlInvocations(uploadScript(50_000_000, 10)),
  ];
  assertEquals(invocations.length, 3);
  for (const line of invocations) {
    // The upload's curl stands behind the pipe that feeds it.
    const [curl] = line.match(/curl .*$/)!;
    assertMatch(curl, /^curl -q /);
    assertMatch(curl, / --noproxy '\*' /);
  }
});

Deno.test("the download asks for the given bytes within the given time", () => {
  const [line] = curlInvocations(downloadScript(1_000_000, 7));
  assertMatch(line, / --max-time 7 /);
  assertMatch(
    line,
    / 'https:\/\/speed\.cloudflare\.com\/__down\?bytes=1000000'$/,
  );
  assertMatch(line, /%header\{colo\}/);
});

Deno.test("every transfer reads the Retry-After header", () => {
  const invocations = [
    ...curlInvocations(downloadScript(99_999_999, 10)),
    ...curlInvocations(downloadScript(5, 8.5)),
    ...curlInvocations(uploadScript(50_000_000, 10)),
  ];
  assertEquals(invocations.length, 3);
  for (const line of invocations) {
    assertMatch(line, /%header\{retry-after\}\\t%\{errormsg\}\\n'/);
  }
});

Deno.test("a download script is one curl invocation with one request", () => {
  const invocations = curlInvocations(downloadScript(99_999_999, 8.935));
  assertEquals(invocations.length, 1);
  const [line] = invocations;
  assertMatch(line, / --max-time 8\.935 /);
  // One URL, so that --max-time bounds the whole invocation and nothing can
  // follow a refused request.
  assertEquals(line.match(/'https:\/\/[^']+'/g), [
    "'https://speed.cloudflare.com/__down?bytes=99999999'",
  ]);
  assertEquals(line.match(/-o \/dev\/null/g)?.length, 1);
  assertEquals(/ --fail/.test(line), false);
  // Nothing may ask for parallel transfers or for another try.
  assertEquals(/ (-Z|--parallel|--retry)/.test(line), false);
});

Deno.test("the download never uses curl's own speed values", () => {
  assertEquals(/speed_/.test(downloadScript(99_999_999, 10)), false);
});

Deno.test("parsePreflight reads the curl path and the hostname", () => {
  assertEquals(
    parsePreflight("curl=/usr/bin/curl\nhostname=here\n"),
    { curlFound: true, hostname: "here" },
  );
});

Deno.test("parsePreflight reports a missing curl", () => {
  assertEquals(
    parsePreflight("curl=\nhostname=here\n"),
    { curlFound: false, hostname: "here" },
  );
});

Deno.test("parsePreflight finds nothing usable in other output", () => {
  assertEquals(parsePreflight(""), null);
  assertEquals(parsePreflight("curl=/usr/bin/curl\n"), null);
  assertEquals(parsePreflight("curl=/usr/bin/curl\nhostname=\n"), null);
  assertEquals(parsePreflight("Welcome to here\n"), null);
});

Deno.test("parseDownload reads one request per line", () => {
  assertEquals(
    parseDownload("dl\t0\t200\t99999999\t0.127859\t1.064621\tBRU\t\t\n"),
    [{
      exitCode: 0,
      status: 200,
      bytes: 99999999,
      startTransferSec: 0.127859,
      totalSec: 1.064621,
      colo: "BRU",
      retryAfter: null,
      errorMessage: "",
    }],
  );
});

Deno.test("parseDownload reads every line in order", () => {
  const samples = parseDownload(
    "dl\t0\t200\t99999999\t0.020000\t1.020000\tBRU\t\t\n" +
      "dl\t28\t200\t40000000\t0.030000\t0.530000\tBRU\t\tOperation timed out\n",
  );
  assertEquals(samples?.map((s) => [s.exitCode, s.bytes]), [
    [0, 99999999],
    [28, 40000000],
  ]);
});

Deno.test("parseDownload keeps curl's error message and a missing colo", () => {
  assertEquals(
    parseDownload(
      "dl\t6\t000\t0\t0.000000\t0.004211\t\t\tCould not resolve host: speed.cloudflare.com\n",
    ),
    [{
      exitCode: 6,
      status: 0,
      bytes: 0,
      startTransferSec: 0,
      totalSec: 0.004211,
      colo: null,
      retryAfter: null,
      errorMessage: "Could not resolve host: speed.cloudflare.com",
    }],
  );
});

Deno.test("parseDownload reads the Retry-After header of a throttled request", () => {
  const [sample] = parseDownload(
    "dl\t0\t429\t9\t0.050000\t0.050100\tBRU\t30\t\n",
  )!;
  assertEquals(sample.status, 429);
  assertEquals(sample.retryAfter, "30");
  assertEquals(sample.colo, "BRU");
  assertEquals(sample.errorMessage, "");
});

Deno.test("parseDownload finds nothing usable in other output", () => {
  assertEquals(parseDownload(""), null);
  assertEquals(parseDownload("dl\t0\t200\n"), null);
  assertEquals(parseDownload("dl\tx\t200\t1\t0.1\t0.2\tBRU\t\t\n"), null);
  // A line of the format before the Retry-After field is one field short.
  assertEquals(parseDownload("dl\t0\t200\t1\t0.1\t0.2\tBRU\t\n"), null);
  assertEquals(parseDownload("something else\n"), null);
});

Deno.test("the upload is one buffered request of zero bytes, piped into curl", () => {
  const script = uploadScript(50_000_000, 10);
  const lines = script.trimEnd().split("\n");
  assertEquals(lines.slice(0, 2), ["LC_ALL=C", "export LC_ALL"]);
  assertEquals(lines.at(-1), "exit 0");

  const invocations = curlInvocations(script);
  assertEquals(invocations.length, 1);
  const [line] = invocations;
  assertMatch(line, /^head -c 50000000 \/dev\/zero \| curl -q --noproxy '\*' /);
  assertMatch(line, / --data-binary @- /);
  assertMatch(line, / --max-time 10 /);
  assertMatch(line, / 'https:\/\/speed\.cloudflare\.com\/__up'$/);
});

Deno.test("the upload follows the given byte cap and time", () => {
  const [line] = curlInvocations(uploadScript(1_000_000, 7));
  assertMatch(line, /^head -c 1000000 \/dev\/zero \| /);
  assertMatch(line, / --max-time 7 /);
});

Deno.test("the upload reads no colo, changes no header and uses no speed value", () => {
  const script = uploadScript(50_000_000, 10);
  assertEquals(/colo/.test(script), false);
  assertEquals(/speed_/.test(script), false);
  assertEquals(/Expect|-H |--header/.test(script), false);
});

Deno.test("parseUpload reads the one request of an upload", () => {
  assertEquals(
    parseUpload("ul\t0\t200\t10000000\t0.031802\t2.201802\t\t\n"),
    {
      exitCode: 0,
      status: 200,
      bytes: 10000000,
      preTransferSec: 0.031802,
      totalSec: 2.201802,
      retryAfter: null,
      errorMessage: "",
    },
  );
});

Deno.test("parseUpload keeps curl's error message of a cut upload", () => {
  assertEquals(
    parseUpload(
      "ul\t28\t100\t14090240\t0.030512\t3.000512\t\tOperation timed out after 3000 milliseconds\n",
    ),
    {
      exitCode: 28,
      status: 100,
      bytes: 14090240,
      preTransferSec: 0.030512,
      totalSec: 3.000512,
      retryAfter: null,
      errorMessage: "Operation timed out after 3000 milliseconds",
    },
  );
});

Deno.test("parseUpload reads the Retry-After header of a throttled request", () => {
  const sample = parseUpload(
    "ul\t0\t429\t50000000\t0.030000\t0.200000\t30\t\n",
  )!;
  assertEquals(sample.status, 429);
  assertEquals(sample.retryAfter, "30");
  assertEquals(sample.errorMessage, "");
});

Deno.test("parseUpload finds nothing usable in other output", () => {
  assertEquals(parseUpload(""), null);
  assertEquals(parseUpload("ul\t0\t200\n"), null);
  assertEquals(parseUpload("ul\tx\t200\t1\t0.1\t0.2\t\t\n"), null);
  assertEquals(parseUpload("dl\t0\t200\t1\t0.1\t0.2\tBRU\t\t\n"), null);
  assertEquals(parseUpload("ul\t0\t200\t1\t0.1\t0.2\t\n"), null);
  assertEquals(parseUpload("something else\n"), null);
});
