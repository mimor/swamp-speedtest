# 1. Spawn `ssh` ourselves instead of depending on `@swamp/ssh`

Status: accepted, 2026-12-13. Amended 2026-12-14 (the environment).

## Context

A measurement can run from a vantage other than the local host. Something has to
carry the measurement script to that host and bring its output back. The
candidates were swamp workers, driving the first-party `@swamp/ssh` extension
through `runModel`, and spawning `ssh` from the extension itself.

## Decision

The extension reaches every host other than the local one by spawning `ssh`
itself, modelled on the first-party `@swamp/cve/*` scanners. It does not depend
on `@swamp/ssh` and has no worker-specific design.

## Why

No first-party extension drives `@swamp/ssh`. The ones that need SSH
(`@swamp/cfgmgmt` and the `@swamp/cve/*` scanners) spawn `ssh` themselves, and
`cfgmgmt` copies rather than imports because "extensions do not import each
other". The maintainer wants to follow the first-party example. This route also
asks the least of a user: swamp on one machine and working SSH.

Driving `@swamp/ssh` through `runModel` was chosen first and then dropped. It
has precedent only among third-party extensions (four verified MIT ones at grade
A), and would have brought a fleet definition, host-key policies, Tailscale
transport and vault-held keys for free. Workers were the other candidate.

## What follows from it

| Topic         | Decision                                                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coordination  | One method runs the whole measurement and holds every child process. No shipped workflow.                                                                                                                                                                                 |
| Naming a host | One SSH **destination** per host: `host`, `user@host`, or an alias from the user's SSH configuration. No user, port or key arguments of our own. `localhost` means the local host.                                                                                        |
| Local host    | The machine on which the method executes. Under `swamp serve` that is the serve host, not the machine where the command was typed. With the destination `localhost` the measurement runs there directly, without SSH.                                                     |
| SSH options   | `BatchMode=yes`, `ConnectTimeout=10` and `StrictHostKeyChecking=accept-new`, as the scanners pass them. The destination goes after `--` and is refused if it starts with `-`.                                                                                             |
| Subprocesses  | One helper spawns every process, with a kill timer and a bounded wait on its pipes. Scripts go to `sh -s` on stdin, because a login shell may not be POSIX. The script is the same for the local host and for a remote one.                                               |
| Environment   | The spawned processes inherit swamp's whole environment, with `clearEnv: false` written out, as every first-party `ssh` spawner does. A cleared environment with a short allowlist was chosen first and withdrawn: without `SSH_AUTH_SOCK` a key in an agent cannot work. |
| Missing tools | Checked in the method body on the vantage, before anything is transferred. Swamp's pre-flight checks cannot do this, because they receive no method arguments.                                                                                                            |
| Workers       | Neither required nor promised. Running in a worker-placed step is untested.                                                                                                                                                                                               |
| Licence       | The first-party code is AGPL-3.0-or-later. Its design is followed and none of it is copied, so the extension stays MIT and declares no extension dependency.                                                                                                              |

## Consequences

- On a remote host only shell commands run, never extension code. A remote
  vantage can therefore only use tools already installed there: an SSH server, a
  POSIX `sh` and `curl`, and nothing of swamp. The extension never installs
  anything.
- `accept-new` on the command line overrides a stricter `StrictHostKeyChecking`
  in the user's SSH configuration. Host keys are accepted on first contact, and
  the README says so.
- Every script ends with `exit 0` and reports through its output, so exit 255
  from a spawned `ssh` always means that `ssh` itself failed.
- A variable in the spawn environment does not reach a remote host, so every
  script sets what it needs (`LC_ALL=C`) itself.
- The child processes can see swamp's `SWAMP_*` variables, as they can in the
  first-party `ssh` spawners.
- One spawning helper means a single accepted `deno-command` finding at push.
- The features of `@swamp/ssh` (fleet definitions, host-key policies, Tailscale
  transport, vault-held keys) are not available. Whatever a user needs of them
  goes into the destination or their SSH configuration.

## Not verified

That the method also runs in a worker-placed step. Inferred from the docs, never
run.

## Sources

First-party practice was read at `swamp-club/swamp-extensions` commit
`1a0f4d0d`; the reference runner is
`cve/http2shell/extensions/models/_lib/transport.ts` in that repository.
