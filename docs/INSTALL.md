# Fresh Linux installation

Reproduce the setup from an empty checkout and empty local state, run the
synthetic test suite, and only then link your own account. This page covers
the install-and-test path only; it needs no WhatsApp link, Google login,
private server or real message. For linking, OAuth and running services,
continue with [SETUP.md](SETUP.md) afterwards.

Keep examples generic: never post a QR code, access key, session profile,
credential, contact or message content in an issue or pull request.

## Prerequisites

| Tool | Required version | Why |
|---|---|---|
| Linux (or WSL2) | Current supported release | Unix permissions, SQLite and resource limits are used; native Windows is not a supported server target. |
| Node.js | 22.12 or newer | `connector/package.json` engines and Puppeteer require `>=22.12.0`. |
| Python | 3.12 | Supported target in [README](../README.md) and CI (`.github/workflows/check.yml`). |
| ffmpeg and ffprobe | On `PATH`, with the `libopus` encoder | Voice-note conversion and the synthetic audio tests. |

Verify the versions yourself before installing anything. `scripts/test.py`
only checks that `node` and `ffmpeg` exist, not their versions, so an old
`node` on `PATH` fails later with an unrelated-looking error (see
[Common errors](#common-errors)):

```sh
node --version        # v22.12.0 or newer, for example v22.24.0
npm --version
python3 --version     # Python 3.12.x
ffmpeg -version       # first line names the build
ffprobe -version
ffmpeg -hide_banner -encoders 2>/dev/null | grep libopus
```

The `grep` above must print a `libopus` encoder line. Distro packages may
be older than the targets (for example, Debian 12 `apt` offers Python 3.11
and Node 18): install Node 22 LTS and Python 3.12 from a supported source
for your distribution or from upstream, and make sure `python3 -m venv`
works for that interpreter (Debian/Ubuntu ship it in a separate
`python3-venv`/`python3.12-venv` package).

A real (non-test) connector run also needs Puppeteer's Chromium and its
system libraries; see the
[upstream installation guide](https://wwebjs.dev/guide/installation.html).
The synthetic tests skip the browser download, as shown below.

## Clean-state setup and synthetic tests

Start from a fresh directory with no `.venv`, `connector/node_modules` or
runtime state from another installation. Runtime state belongs outside the
checkout (see [SETUP.md](SETUP.md)); never reuse an existing WhatsApp
profile for a second process, and never run two connectors against the same
state directory.

```sh
git clone YOUR_REPOSITORY_URL whatsapp-connector-mcp
cd whatsapp-connector-mcp

python3 -m venv .venv
.venv/bin/python -m pip install -r mcp/requirements.lock -r connector/requirements.lock

# Tests only: skip the Puppeteer browser download and lifecycle scripts.
PUPPETEER_SKIP_DOWNLOAD=true npm ci --ignore-scripts --prefix connector

.venv/bin/python scripts/test.py
python3 scripts/check_public.py
```

Expected result: the publication self-tests (3), Node connector tests (75),
Python archive/monitor tests (10) and MCP/OAuth/account-separation tests
(85) all pass — 173 tests in total. `scripts/test.py` creates its own
temporary `HOME` and state and removes `WA_*`/`GOOGLE_*` variables from the
environment, and every transport is fake, so no account linking is needed.
Per [CONTRIBUTING.md](../CONTRIBUTING.md), the two-account integration test
must actually run, not skip.

For an actual connector installation, use plain `npm ci --prefix connector`
instead of the test-only flags above; that downloads the browser and may
need the system libraries linked in [Prerequisites](#prerequisites).

## Verified run

Recorded on 2026-12-11 in a clean copy of this tree: empty `HOME`, no
pre-existing `.venv`, `connector/node_modules` or runtime state, and the
commands above unchanged.

| Item | Version |
|---|---|
| OS | Debian GNU/Linux 12 (bookworm), x86_64, kernel 6.1.190+ |
| Node.js / npm | v22.24.0 / 10.9.9 (official linux-x64 tarball, outside the checkout) |
| Python | 3.12.16 (standalone CPython 3.12 build, outside the checkout; `.venv` created from it) |
| ffmpeg / ffprobe | 5.1.9-0+deb12u1 (Debian packages), `libopus` encoder present |

Result: `scripts/test.py` passed all 173 synthetic tests (3 + 75 + 10 + 85,
no failures and no skips) and `scripts/check_public.py` passed. CI repeats
the same steps on `ubuntu-24.04` with Node 22 and Python 3.12; see
`.github/workflows/check.yml` and [VALIDATION.md](VALIDATION.md) for earlier
evidence. Historical numbers are a record of that run, not a promise for
future dependency versions.

## Common errors

| Error | Cause and fix |
|---|---|
| `ffmpeg with libopus is required for the synthetic voice-note tests` | `ffmpeg` is not on `PATH`; `scripts/test.py` exits before running tests. Install ffmpeg/ffprobe and confirm the `libopus` encoder line in [Prerequisites](#prerequisites). |
| `node: bad option: --test-concurrency=1` | Node is too old (observed with v20.9.0). The runner checks only that `node` exists. Install Node 22.12+, then remove `connector/node_modules` and re-run `npm ci`. |
| `npm WARN EBADENGINE ... package: 'puppeteer@25.19.0', required: { node: '>=22.12.0' }` | Same cause as above: npm installs with a warning, but the version is unsupported. Upgrade Node first, then reinstall. |
| `python3 --version` prints 3.11.x (or older) | Not the supported target. The lockfiles may install and some suites may pass with skips under an older Python, but only 3.12 is tested in CI. Install Python 3.12.x, delete the old `.venv`, and recreate it from that interpreter; never reuse a venv created by a different Python. |
| `python3 -m venv` fails with an `ensurepip` error | The distro splits venv support into a separate package (Debian/Ubuntu: `python3-venv` or `python3.12-venv`). Install it for your Python version and retry. |
| Puppeteer/Chromium download fails during `npm ci` | Browser download or missing browser system libraries. For tests, use `PUPPETEER_SKIP_DOWNLOAD=true npm ci --ignore-scripts --prefix connector`. For a real connector, install the Chromium system libraries from the upstream guide linked above. |
| `docs/INSTALL.md: not in publication allowlist` (or similar from `check_public.py`) | A public file was added or moved without updating `publication-files.txt`. List intentionally public files there; never list runtime state, `.venv`, `node_modules` or credentials. |
| Connector/MCP port already in use when starting a real service | Another process owns 5056/5057/4052, or two connectors share one state directory. Identify the process using the port before making changes; do not stop an existing service just to free its port. Choose an unused port for the new instance and update the corresponding connector/MCP URLs. Each account needs its own state directory and connector port (see [SETUP.md](SETUP.md)). |

## After the tests pass

The checkout still has no linked account, OAuth client or send permission.
Continue with [SETUP.md](SETUP.md) to run your own connector on loopback,
link your own WhatsApp privately, and configure your own Google OAuth
client; sending stays disabled until you enable it deliberately. Source
code is not a session backup, and a fresh install needs its own linking.
