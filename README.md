# @mimor/speedtest

A [swamp](https://swamp-club.com) extension that measures the download and
upload speed of a host's internet line against Cloudflare's speed endpoints
(`speed.cloudflare.com`) with `curl`. The host a measurement runs from is called
its **vantage**. That can be the **local host**, which is the machine on which
swamp executes the method, or any host you can reach with `ssh`. Every run is
stored as a swamp data record, so the history of a line builds up by itself. The
extension does not measure latency, jitter or packet loss.

## Read this first: Cloudflare has not agreed to this

The extension uses the two endpoints behind Cloudflare's own speed test page,
`/__down` and `/__up`. They answer any plain HTTP client, but Cloudflare
publishes no terms that permit third-party tools to use them, and no rate
limits. Nothing here is endorsed by Cloudflare, and the endpoints can change or
close without notice.

So keep it modest: see [How often to run it](#how-often-to-run-it).

What Cloudflare sees of a run:

- the public IP address of the vantage
- `curl`'s default `User-Agent`
- the size and timing of the transfers

The extension sends nothing else and does not identify itself.

## Requirements

- swamp `20261013.185836.0` or newer.
- Linux on x86_64 or aarch64.
- `curl` on every vantage, the local host included when it is the vantage. The
  oldest version tested is 7.88.1.
- For a remote vantage: `ssh` on the local host, a login that works without a
  prompt, and a POSIX `sh` on the vantage.

The extension never installs anything. If `curl` is missing, the run stops
before anything is transferred and says so.

## Install

```sh
swamp extension pull @mimor/speedtest
```

## Usage

One definition is one vantage. Create one for the local host and run it:

```sh
swamp behavior create @mimor/speedtest here
swamp behavior run here measure
```

A run with the default arguments takes about 20 seconds and ends with one line:

```text
localhost: download 871.7 Mbit/s, upload 37.8 Mbit/s (colo BRU)
```

To measure from another host over `ssh`, give the definition a destination. That
is whatever `ssh` accepts: `host`, `user@host`, or an alias from your SSH
configuration.

```sh
swamp behavior create @mimor/speedtest nas --global-arg destination=admin@nas.example.net
swamp behavior run nas measure
```

Read the latest record of a definition, or its whole history, oldest first:

```sh
swamp data query 'behavior("nas") && specName == "measurement"' --select content --json
swamp data query 'behavior("nas") && specName == "measurement" && version >= 0' --select content --json
```

## Arguments

All arguments are set on the definition with `--global-arg name=value`;
`measure` itself takes none.

| Argument             | Default     | Range                     | Meaning                                                                                                                                       |
| -------------------- | ----------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `destination`        | `localhost` | not empty, no leading `-` | Names the vantage. `localhost` is the local host and runs without `ssh`; anything else is handed to `ssh`.                                    |
| `timeBudgetSec`      | `10`        | 1 to 60                   | The longest one direction may transfer, in whole seconds. It applies to the download and to the upload separately.                            |
| `downloadByteCap`    | `500000000` | 1000000 to 5000000000     | The most bytes the download may move.                                                                                                         |
| `uploadByteCap`      | `50000000`  | 1000000 to 250000000      | The most bytes the upload may move.                                                                                                           |
| `measurementHistory` | `365d`      | a count or a duration     | How much history to keep per definition: a number of records, or an age as a whole number with `m`, `h`, `d`, `w`, `mo` or `y` (`90d`, `1y`). |

Each direction stops at its time budget or its byte cap, whichever comes first.
A value outside its range is refused when the definition is created; nothing is
clamped. Both directions always run, the download first.

## The record

Every run writes one `measurement` record. A failed run writes one too, with the
reason in `error`, and then fails. The records of one definition are the
versions of one item, named after the destination.

```json
{
  "destination": "admin@nas.example.net",
  "hostname": "nas",
  "startedAt": "2026-12-14T02:07:42.981Z",
  "finishedAt": "2026-12-14T02:07:58.929Z",
  "downloadBitsPerSecond": 893954632,
  "uploadBitsPerSecond": 37423669,
  "downloadBytes": 500000000,
  "uploadBytes": 46399488,
  "downloadDurationMs": 4475,
  "uploadDurationMs": 9919,
  "error": null,
  "colo": "BRU"
}
```

| Field                                          | Meaning                                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| `destination`                                  | The destination exactly as given.                                                       |
| `hostname`                                     | What the vantage reports with `uname -n`; `null` when it was never reached.             |
| `startedAt`, `finishedAt`                      | Start and end of the whole run, in UTC.                                                 |
| `downloadBitsPerSecond`, `uploadBitsPerSecond` | The two speeds, in whole bits per second.                                               |
| `downloadBytes`, `uploadBytes`                 | Bytes actually moved in that direction.                                                 |
| `downloadDurationMs`, `uploadDurationMs`       | Transfer time of that direction alone, in milliseconds.                                 |
| `colo`                                         | The Cloudflare data centre that answered the download. Absent when the download failed. |
| `error`                                        | `null` on success, otherwise the reason in one line.                                    |

Bytes and duration are kept so that a speed can be checked and recomputed. A
direction that failed has `null` in its three fields. Two destinations that name
the same machine keep two separate histories.

## What the figure means, and what it does not

- **One connection at a time.** Nothing runs in parallel, where browser speed
  tests open several connections at once. On a multi-gigabit line the extension
  reports less than the line can carry.
- **The download is a row of requests.** Cloudflare serves at most 99,999,999
  bytes per request, so the download asks for that much again and again, one
  `curl` run and one TCP connection per request, until the byte cap is reached.
  Each request is given only the time the ones before it left of the time
  budget, and a new one starts only while the time left is at least what the
  first request took. So the requests together never transfer for longer than
  the time budget, and on a slower line the download ends before the byte cap.
  Every request starts on a fresh connection, so each one has its own slow start
  in the figure.
- **A fast uplink reads low.** The upload is one request with no warm-up, so the
  slow start of the connection is part of the figure. The faster the uplink, the
  more that weighs.
- **A cut upload reads a few percent high.** When the time budget cuts an
  upload, bytes still waiting in the kernel's send buffer count as sent.
- **Transfer time only.** A speed is the bytes moved divided by the time spent
  transferring them. Connection setup and the wait for the first byte are left
  out.
- **A default run can move about 550 MB**: up to 500 MB down and 50 MB up.
- **An upload costs memory.** `curl` holds the whole upload body, up to
  `uploadByteCap`, in the memory of the vantage. The largest upload, 250,000,000
  bytes, peaked at about 263 MB of resident memory on an aarch64 Raspberry Pi
  with `curl` 7.88.1: the body plus some 13 MB.

## How often to run it

The extension does not limit how often it runs; that is yours to decide. Advice,
given that the endpoints are used without permission:

- At most one scheduled run per hour per line, and not at the top of the hour.
- Per line, not per host: Cloudflare sees the public IP address, and two hosts
  measuring at once on one line spoil each other's figures.
- Leave some minutes between two runs on one line. In our own runs a download
  that started within seconds of another run read up to 40 percent lower; the
  cause was not established.
- On a metered line, lower `downloadByteCap` and `uploadByteCap`.
- A run that fails with `HTTP 429` means Cloudflare is rate limiting you. Back
  off. The extension never retries; a `Retry-After` value, when Cloudflare sends
  one, is in the `error` text.

## Remote hosts and ssh

- The extension starts `ssh` itself, with `BatchMode=yes`, `ConnectTimeout=10`
  and `StrictHostKeyChecking=accept-new`. **An unknown host key is accepted on
  first contact**, even if your SSH configuration is stricter. A changed key is
  still refused. Connect once by hand first if you want to check the key
  yourself.
- `BatchMode` means `ssh` never asks for anything. Authentication must work
  without a prompt: a key in an agent, or a key file without a passphrase.
- There are no arguments for a user, a port or a key. Put them in the
  destination or in your SSH configuration.
- Nothing of swamp runs on a remote vantage. It receives a short shell script on
  standard input, and the script runs `curl`.
- `localhost` names the local host. Under `swamp serve` that is the serve host,
  not the machine where you typed the command. Only the literal `localhost` runs
  without `ssh`.

## Errors

A failed run throws the record's `error` text. The texts in the two tables are
fixed; the cases outside them are listed after the tables. A failure before the
transfers is the whole text:

| `error`                                                                         | Meaning                                                                                      |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `curl not found on <destination>`                                               | There is no `curl` on the vantage. Nothing was transferred.                                  |
| `ssh to <destination> failed: <ssh's message>`                                  | `ssh` could not connect or log in. Without a message from `ssh` the text ends in `exit 255`. |
| `pre-flight on <destination>: timed out after 25 s`                             | The first contact with the vantage hung and was killed.                                      |
| `pre-flight on <destination>: script failed (exit <n>): <first line of stderr>` | The first script could not run on the vantage, or printed nothing usable.                    |

A failure in a direction starts with `download:` or `upload:`

| `error`                                                         | Meaning                                                                                                     |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `<direction>: ssh to <destination> failed: <ssh's message>`     | `ssh` failed after a good first contact.                                                                    |
| `<direction>: script failed (exit <n>): <first line of stderr>` | The script of that direction could not run, or printed nothing usable.                                      |
| `download: HTTP 403 (request refused or too large)`             | Cloudflare refused a download request.                                                                      |
| `upload: HTTP 413 (body too large)`                             | Cloudflare refused the upload for its size.                                                                 |
| `<direction>: HTTP 429 (rate limited, retry after <n> s)`       | Cloudflare is rate limiting you and said for how long. Back off.                                            |
| `<direction>: HTTP 429 (rate limited)`                          | The same, without a usable `Retry-After` value.                                                             |
| `<direction>: HTTP <status>`                                    | Any other answer than `200`.                                                                                |
| `<direction>: curl exit <n>: <curl's message>`                  | `curl` failed; its own message follows.                                                                     |
| `<direction>: timed out after <n> s`                            | The process hung and was killed 15 seconds past its time limit: after at most 25 s with the default budget. |

Where a script failed with nothing on stderr, the text ends after the closing
parenthesis. Where `curl` failed without a message of its own, the text ends
after the number: `<direction>: curl exit <n>`.

Each direction stands alone: if one fails, the other is still measured and kept.
When both fail, the two reasons are joined with a semicolon and one space, the
download's first:

```text
download: HTTP 403 (request refused or too large); upload: HTTP 413 (body too large)
```

Two cases fall outside the tables:

- **No process could be started.** When `sh` or `ssh` cannot be started on the
  local host for another reason than a missing program, the text carries the
  message of the operating system as it came, so it is not fixed:
  `pre-flight on <destination>: <message>` before the transfers, and
  `<direction>: <message>` in a direction. A missing `sh` or `ssh` reads as a
  script that failed with exit 127.
- **A `200` that moved nothing.** An answer of `200` with zero bytes, or with no
  transfer time, has no speed to report. It reads as a script that printed
  nothing usable: `<direction>: script failed (exit 0)`.

## Not tested

Stated plainly, so you can judge the figures:

- **Lines between 80 and 800 Mbit/s.** How many download requests follow the
  first depends on the time left, and that matters most at these speeds. The
  extension was run on one line of about 850 Mbit/s down and 37 Mbit/s up; the
  range in between is covered only by unit tests with invented timings.
- **swamp workers.** Running `measure` in a worker-placed step has not been
  tried.
- **macOS and Windows.** Not supported.

Proxies are not supported. Every request bypasses them, whatever the proxy
variables of the vantage say, and `~/.curlrc` is ignored.

## Licence

MIT, see [LICENSE](LICENSE).
