# Security

HAR runs code on your computers when another computer asks, so security reports are welcome and
taken seriously.

## Reporting a vulnerability

Please report it privately through GitHub: **Security → Report a vulnerability** on this
repository. Don't open a public issue. Include what you found, how to reproduce it, and which
version and operating system you used.

Fixes go into the next release; there are no long-term support branches yet.

## What HAR protects against

- **Unapproved computers.** A worker runs nothing for a host until a person at the worker accepts
  the pairing. Accepted hosts can be revoked at any time.
- **Forged requests.** Every host → worker request is signed with HMAC-SHA256 and a per-host
  secret. Unsigned or badly signed requests are refused, and signatures expire after 60 s.
- **Remote control of a worker's settings.** Pairing decisions, the trusted-host list and
  disconnecting answer only to the app on that computer (loopback).
- **Runaway jobs.** Each job runs in its own process with a timeout, and the whole process tree
  is stopped when it ends.

## What it doesn't (yet)

- **Traffic is not encrypted.** Requests travel over plain HTTP. Someone on the same network can
  read code and data in transit, and could resend a captured request within its 60 s window.
  Use HAR on networks you trust, such as your home network.
- **Jobs run with your user's permissions.** A host you accept can run any code as you on the
  worker. Accept only computers you control.
- **Hosts that paired before request signing existed** are still recognised by IP address until
  they pair again.
- **Installers aren't code-signed yet**, so macOS and Windows warn on first launch.

See [How HAR works → Trust between computers](docs/architecture.md#trust-between-computers) for
the details.
