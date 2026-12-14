# Speedtest

The language of `@mimor/speedtest`, a swamp extension that measures the download
and upload speed of a host's internet line against Cloudflare.

## Language

**Measurement**: One run and its recorded result. A run that fails is still a
measurement. _Avoid_: test, speedtest (as a noun for one run), result

**Vantage**: The host a measurement runs from. _Avoid_: target, client, node

**Local host**: The machine on which swamp executes the method; under
`swamp serve`, the serve host. _Avoid_: this machine, the workstation

**Destination**: How a host is named to the extension: what `ssh` accepts, or
`localhost` for the local host. _Avoid_: target host, address, hostname (that is
what the vantage reports about itself)

**Time budget**: The longest one direction may transfer. _Avoid_: timeout,
duration

**Byte cap**: The most data one direction may move. _Avoid_: size, limit
