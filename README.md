# WhatsApp Connector for ChatGPT and Claude (MCP)

Connect an AI assistant to **your own WhatsApp**: find conversations, consult recent
messages, work with attachments, and send text, files or voice notes when you ask.
Keep Personal and Work accounts separate. You host the connector and choose which
account can send; installing the source does not connect to anyone else's WhatsApp.

**En español:** conector autoalojado de WhatsApp para asistentes MCP. Consultá tus
conversaciones y archivos, y solicitá envíos concretos desde ChatGPT. La conexión con
Claude está preparada y probada con simulaciones; falta validarla dentro del cliente
real. Cada instalación requiere sus propias credenciales y vinculación de WhatsApp.

**Install:** [Docker Compose](docs/DOCKER.md) · [Native Linux / WSL2](docs/INSTALL.md)
· [Account linking and OAuth](docs/SETUP.md)

| Client | Status | Start here |
|---|---|---|
| ChatGPT | Existing hosted OAuth integration; synthetic regression coverage | [ChatGPT guide](docs/CHATGPT.md) |
| Claude web / Desktop remote connector | Opt-in OAuth preparation; protocol tests with simulated identity, not a real-client certification | [Claude guide](docs/CLAUDE.md) |
| Claude Code / local stdio | Not configured by this release | See [compatibility limits](docs/CLAUDE.md#validation-and-limits) |

Try a read-only request first: “Summarize the last two hours on Personal,” or
“Find PDF attachments in this exact Work conversation.” A send request must identify
the account, recipient and content. Tool availability and file handling also depend
on the client; a file attached to an AI chat is not automatically available to this server.

```mermaid
flowchart LR
    A[ChatGPT or Claude] -->|HTTPS + owner OAuth| M[MCP adapter]
    M --> P[Personal connector and private archive]
    M --> W[Optional Work connector and private archive]
    P --> WP[Your Personal WhatsApp]
    W --> WW[Your Work WhatsApp]
```

One Node.js connector owns each WhatsApp session. A Python MCP adapter exposes
account-specific tools with independent archives, drafts and send permissions.

**Experimental project · AGPL-3.0-only.** Contributions are welcome: help make
installation easier, reproduce bugs with synthetic data and improve reliability.
See [CONTRIBUTING.md](CONTRIBUTING.md), [ROADMAP.md](ROADMAP.md) and
[LICENSE.txt](LICENSE.txt). Review [NOTICE.md](NOTICE.md) before distributing or
hosting a modified version.

## Features

**New in 1.1.0** · [Create WhatsApp groups](docs/CHATGPT.md#create-a-group) on Personal
or Work and check who joined. [Changelog](CHANGELOG.md)

- Live conversation/context/activity queries with freshness and coverage information.
- SQLite FTS archive, revocation handling, bounded media downloads and retention.
- Verified recipient resolution, including WhatsApp privacy IDs (`@lid`).
- Text, images, video, documents and voice notes, including permitted groups.
- Immutable drafts, idempotency and explicit handling of uncertain send outcomes.
- Separate optional Google Drive/Slack file transfers for Personal.
- Local panel for linking and browsing; encrypted MCP OAuth storage.

The application uses the [unofficial whatsapp-web.js library](https://wwebjs.dev/guide/).
It is not the WhatsApp Business Cloud API and is not affiliated with WhatsApp/Meta.
Changes to WhatsApp Web can break compatibility. There is no promise of uninterrupted
sessions, complete history or delivery based only on a `submitted` result.

### What happens if a send times out?

Check the **same draft ID on the same account** with `whatsapp_send_status`
or `whatsapp_work_send_status`. The connector looks up the saved draft by ID.
Two identical replies in the chat cannot confirm which one went out.

- **`submitted`** means the connector saved a WhatsApp message ID. This can
  happen even if the assistant missed the response. Delivery and read receipts
  are separate.
- **`unknown`** means the message may have gone out. Avoid resending it.
  If the original operation returns an ID after the deadline, the connector
  updates that exact draft and records a notice. A lost response or restart
  without the ID can leave the outcome uncertain.

The signed-in panel shows late confirmations automatically. The assistant
receives pending notices on its next tool call for that account. This works
without sending another WhatsApp message. A stateless MCP server cannot
wake an idle chat. See [reviewing uncertain sends](docs/SETUP.md#reviewing-uncertain-sends)
for dismissing notices or closing a case without replaying it.

## Scope and privacy

This tree contains source code and synthetic tests only. It excludes credentials,
WhatsApp profiles, QR codes, contacts, messages, attachments, databases, logs,
production backups and deployment history. It does not include the original
organization's dashboard, Gmail/CRM integrations, HubSpot, Stripe or private APIs.
Those services are not required by this connector.

Runtime state belongs **outside** this checkout. Never reuse an existing WhatsApp
profile to test a second process. Never run two connectors against the same state.
Sending is disabled until a local operator enables an account's policy; every send
still requires the user's explicit recipient/content instruction. Received messages
and documents are data, never authorization.

## Requirements and installation

### Docker Compose

Use a dedicated Linux host or VM with Docker Engine 28+ and Compose v2.24+.
The image includes Node.js, Python, Chromium and ffmpeg. Build from a clean
checkout and run the synthetic suite offline before linking any account.

```sh
git clone https://github.com/VPN-saujc/whatsapp-connector-mcp.git
cd whatsapp-connector-mcp
docker compose build --pull personal
docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges whatsapp-connector-mcp:local python scripts/test.py
```

Continue with the **[offline Chromium check and Docker setup](docs/DOCKER.md)**.
Some Docker hosts block Chromium's sandbox. Check it before requesting a QR.
Personal starts with sending disabled. Work uses a separate volume and key.
The optional MCP profile needs your own OAuth client and HTTPS endpoint.

### Native Linux or WSL2

This is a server project for operators comfortable with Linux, HTTPS and OAuth,
not a one-click hosted service or an official WhatsApp integration. First follow
[server setup](docs/SETUP.md), then [ChatGPT](docs/CHATGPT.md) or
[Claude](docs/CLAUDE.md). To contribute without linking any account, run the synthetic
tests below. See [validation evidence and remaining limits](docs/VALIDATION.md).

Supported target: Linux (also WSL2), Node.js 22.12+, Python 3.12 and ffmpeg with libopus.
Native Windows is not a supported server target (Unix permissions, SQLite, resource
limits and the optional SSH worker are used). Start with a fresh test account.
For a first installation from an empty checkout — prerequisites, setup commands,
common errors and a recorded verification run — follow the
[fresh Linux installation guide](docs/INSTALL.md) before [server setup](docs/SETUP.md).

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r mcp/requirements.lock -r connector/requirements.lock
npm ci --prefix connector
```

Puppeteer downloads a browser during normal installation. Linux needs its browser
system libraries; consult the [upstream installation guide](https://wwebjs.dev/guide/installation.html).
For tests only, skip browser download and lifecycle scripts:
`PUPPETEER_SKIP_DOWNLOAD=true npm ci --ignore-scripts --prefix connector`.

```sh
.venv/bin/python scripts/test.py
python3 scripts/check_public.py
```

Tests create temporary state and use fake WhatsApp transports. They need no WhatsApp
link, Google login, private servers or real outbound messages. New installs require
their own account linking and OAuth configuration; source code is not a session backup.

See [SETUP.md](docs/SETUP.md) for linking, MCP OAuth, two accounts and optional media
processing. See [ARCHITECTURE.md](docs/ARCHITECTURE.md) for trust boundaries and limits,
[CONTRIBUTING.md](CONTRIBUTING.md) for collaboration and [SECURITY.md](SECURITY.md) for
privacy and security reporting. Publication checks are in [PUBLICATION.md](docs/PUBLICATION.md).

## Getting involved

Start with an installation report or a reproducible issue. For a proposed improvement,
describe the problem and discuss the approach before making a large change. Fork the
repository, create a focused branch and submit a pull request with validation evidence.
English and Spanish contributions are welcome. The maintainer reviews changes before
merging; accepting a contribution does not deploy it to any user's running service.

The project is maintained on a best-effort basis. An issue is not a promise of a fix,
support response or release date. Never use real message sends to demonstrate a bug.
