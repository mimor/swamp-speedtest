# Proving

What was measured before `@mimor/speedtest` was first published. Every run below
was made by `swamp` running the extension from a checkout of this repo, with
default arguments unless a row says otherwise. The records themselves stay out
of the repo; this page holds what was read from them.

## Verdict

**The bar below was not met.** The maintainer chose on 2026-12-14 to publish on
the runs listed here: two rounds on one day instead of five over two, with a
download figure that moved between 483 and 829 Mbit/s.

- The upload figure held: 35.1 to 38.1 Mbit/s in every run, against 36 to 37
  measured by hand.
- The download figure did not. Runs that started on a rested line read 730 to
  829 Mbit/s. Every run that started within seconds of another one read lower,
  483 to 786 Mbit/s. Whether the short gap is the cause was not established.

## Vantages

| Vantage                             | Reached                                 | Line             |
| ----------------------------------- | --------------------------------------- | ---------------- |
| x86_64 workstation                  | `localhost`                             | wired            |
| aarch64 Raspberry Pi, `curl` 7.88.1 | over `ssh`, driven from the workstation | wired, same line |

## The bar

- Five runs per vantage, spread over at least two days and different hours. All
  ten succeed.
- Per direction, the medians of the two vantages lie within 10 percent of each
  other.
- The medians lie within 15 percent of the hand measurements: about 850 Mbit/s
  down and 36 to 37 Mbit/s up.

## Runs

Speeds in Mbit/s, one decimal. Times in UTC, all on 2026-12-14. "Gap" is the
time since the run before it ended, on either vantage.

| Started  | Vantage      | For                 | Gap    | Download | Upload | Bytes down  | Bytes up    |
| -------- | ------------ | ------------------- | ------ | -------- | ------ | ----------- | ----------- |
| 09:20:29 | workstation  | round 1             | rested | 828.7    | 37.9   | 500,000,000 | 47,185,920  |
| 09:20:46 | Raspberry Pi | round 1             | 1 s    | 785.9    | 37.4   | 500,000,000 | 46,465,024  |
| 09:21:04 | workstation  | history check       | 1 s    | 543.9    | 37.6   | 399,999,996 | 46,858,240  |
| 09:27:02 | Raspberry Pi | large upload check  | 6 min  | 729.8    | 35.1   | 500,000,000 | 250,000,000 |
| 09:46:55 | workstation  | round 2             | 5 min  | 772.2    | 37.2   | 500,000,000 | 46,333,952  |
| 09:47:12 | Raspberry Pi | round 2             | 1 s    | 482.8    | 38.1   | 499,999,995 | 47,251,456  |
| 09:47:46 | Raspberry Pi | repeat of the above | 13 s   | 649.7    | 37.5   | 500,000,000 | 46,530,560  |

Every run succeeded and was answered by the same Cloudflare data centre. The 5
minute gap before round 2 followed a hand-run upload of 250,000,000 bytes that
ended at 09:42.

## Against the bar

| Point                         | Bar              | Workstation | Raspberry Pi | Met |
| ----------------------------- | ---------------- | ----------- | ------------ | --- |
| Runs                          | 5, over two days | 2, one day  | 2, one day   | no  |
| Median download, rounds 1, 2  | 722 or more      | 800.5       | 634.4        | no  |
| Median upload, rounds 1 and 2 | 31 to 42         | 37.6        | 37.8         | yes |
| Download between the vantages | within 10 %      |             | 21 % apart   | no  |
| Upload between the vantages   | within 10 %      |             | 1 % apart    | yes |

## One-off checks

### History as a duration

A definition with `measurementHistory: 1h`, two runs more than an hour apart,
then `swamp data gc`. Passes when the first version is gone and the second
remains.

| Step      | When (UTC)       | Result                                     |
| --------- | ---------------- | ------------------------------------------ |
| First run | 2026-12-14 09:21 | version 1 written, retention shown as `1h` |

### Large buffered upload

One run on the Raspberry Pi with `uploadByteCap` 250000000 and `timeBudgetSec`
60, and a hand-run copy of the upload command to read the peak memory. Passes
when the run ends normally and peak memory stays near the byte cap.

| Step                | When (UTC)       | Result                                                                                     |
| ------------------- | ---------------- | ------------------------------------------------------------------------------------------ |
| Run through `swamp` | 2026-12-14 09:27 | ended normally: 250,000,000 bytes up in 56.9 s, 35.1 Mbit/s                                |
| Hand-run copy       | 2026-12-14 09:41 | status `200`, 250,000,000 bytes in 53.3 s, peak resident memory 256,512 KiB (about 263 MB) |

The peak is the byte cap plus some 13 MB. **Passes.**

The Raspberry Pi has no `/usr/bin/time`, and nothing is installed on a host for
this. The peak was read as `ru_maxrss` of the finished child processes
(`getrusage(RUSAGE_CHILDREN)` from `python3`), which is the figure
`/usr/bin/time -v` prints as "Maximum resident set size".
