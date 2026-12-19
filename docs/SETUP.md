# Setup in a new installation

Use Linux and a new private directory owned by the service user. The commands below
are examples, not production deployment scripts. No service is enabled automatically.
The repository is independent of any existing installation. If this is a fresh
checkout, first reproduce the synthetic install and tests in
[INSTALL.md](INSTALL.md); the steps below assume that venv and those tests pass.

## Personal connector

```sh
umask 077
export WA_STATE_DIR="$HOME/.local/share/whatsapp-connector"
export WA_HOST=127.0.0.1 WA_PORT=5056 WA_ACCOUNT_ID=personal
export WA_DOCUMENT_PYTHON="$PWD/.venv/bin/python"
node connector/server.js
```

Open `http://127.0.0.1:5056` on the server, or use an SSH tunnel to that loopback port.
The first start generates `access-key` in `WA_STATE_DIR`, mode 0600. Read it privately
on your own machine, enter it in the panel and link your own WhatsApp through QR.
Never post the key or QR in an issue/chat. The panel contains privileged session controls.
Keep it on loopback; the reverse proxy described below exposes only the MCP adapter.

Sending starts disabled. To enable it deliberately for this account:

```sh
node scripts/set-send-policy.js "$WA_STATE_DIR" personal enable
# Revoke later without unlinking WhatsApp:
node scripts/set-send-policy.js "$WA_STATE_DIR" personal disable
```

Permission revisions invalidate existing drafts. No message is sent by these commands.
The assistant must still resolve the recipient, prepare exact content, submit the same
draft under an explicit user request and inspect its status. Never recreate an uncertain
draft to retry. `submitted` is not proof of delivery/read.

## Optional second account

Run a **separate** connector process with its own directories and port:

```sh
WA_STATE_DIR="$HOME/.local/share/whatsapp-connector-work" \
WA_HOST=127.0.0.1 WA_PORT=5057 WA_ACCOUNT_ID=work \
WA_DOCUMENT_PYTHON="$PWD/.venv/bin/python" node connector/server.js
```

Link a different account using port 5057 and its own access key. Its send permission is
independent. Use `set-send-policy.js ABSOLUTE_WORK_STATE_DIR work enable` only if wanted.
In the MCP process set `WA_WORK_ENABLED=1`, `WA_WORK_STATE_DIR` and
`WA_WORK_PANEL_URL=http://127.0.0.1:5057`. Work tools start with `whatsapp_work_`.
Unprefixed `whatsapp_` tools address Personal. Never fall back between accounts.

## Reviewing uncertain sends

1. Check the account and draft ID using `whatsapp_send_status` or
   `whatsapp_work_send_status`. Never use matching text in chat history as
   confirmation. A submission ID does not establish delivery or a read receipt.
2. Open **Avisos de envío** in that account's authenticated panel, or ask the
   assistant to check `whatsapp_status` or `whatsapp_work_status`. The panel
   refreshes automatically. Pending late submissions also appear as
   `send_updates` on the next tool result for the account. Notices contain
   the draft ID, type and timestamp. They stay available until acknowledged.
3. Use **Marcar visto** to dismiss a late confirmation. For an unresolved
   attempt, **Revisar** lets the owner close the case after checking the
   recipient and accepting that it may have gone out. The original stays
   `unknown` and cannot be sent again. An ID arriving later still updates it.
4. In MCP the equivalent tools are `whatsapp_review_send` and
   `whatsapp_work_review_send`. Both require an explicit owner request
   for one draft. Choose `acknowledge` for a notice or `close_unknown`
   for an unresolved attempt. Refresh the client tool list after upgrading.

An open uncertain attempt blocks identical drafts. Closing it preserves the
15-minute guard from the attempt. After that window, only a separate user
request can authorize another send using a new draft. Never close a case
to retry it. A pending media operation retains the media slot until it settles.
No scheduled task, webhook, outbound alert or automatic retry is enabled.

## MCP OAuth

Create your own Google OAuth web client. Set the exact redirect to
`https://YOUR_MCP_HOST/whatsapp-auth/auth/callback`. Configure your own domain/TLS and
the consent screen for your intended owner account. No Google credentials are supplied.

Set `WA_OWNER_EMAIL` to that verified Google email and `WA_MCP_ORIGIN` to the HTTPS
origin, with no path. Placeholder values are rejected at service startup.

```sh
export WA_OWNER_EMAIL='your-owner-address'
export WA_MCP_ORIGIN='https://YOUR_MCP_HOST'
export WA_PANEL_URL=http://127.0.0.1:5056
.venv/bin/python mcp/setup_private.py
.venv/bin/python mcp/server.py
```

The setup command prompts for your own client ID/secret and creates new random signing
and encryption keys. It refuses to overwrite existing configuration or OAuth state.
Default config: `~/.config/whatsapp-connector-mcp/config.json`; secrets next to it;
OAuth state: `~/.local/state/whatsapp-connector-mcp`. Keep directories 0700/files 0600.
`WA_MCP_CONFIG` and `WA_MCP_AUTH_DIR` can set other private absolute paths.

MCP listens on `127.0.0.1:4052`. Your HTTPS reverse proxy must preserve `/whatsapp`,
strip `/whatsapp-auth` for authorization routes, and forward the relevant OAuth
well-known metadata paths to the same adapter. Example Caddy routing:

```caddyfile
YOUR_MCP_HOST {
    handle_path /whatsapp-auth/* {
        reverse_proxy 127.0.0.1:4052
    }
    handle /whatsapp* {
        reverse_proxy 127.0.0.1:4052
    }
    handle /.well-known/* {
        reverse_proxy 127.0.0.1:4052
    }
    respond 404
}
```

This example is not an instruction to overwrite an existing proxy configuration.
Before exposing it, verify anonymous MCP requests return 401, discovery URLs match
your domain and a different verified Google account is denied. Set `WA_MCP_CLIENTS`
for the MCP process: `chatgpt` (default), `claude`, or `chatgpt,claude`. These select
fixed hosted-client callbacks; arbitrary URLs and wildcard redirects are rejected.
See [ChatGPT](CHATGPT.md) and [Claude](CLAUDE.md) for client-specific instructions,
validation status and file-handling limits. No client account is preconfigured.

## Optional features and operational limits

- PDF extraction uses the pinned `pypdf` package. DOCX/XLSX/CSV/TXT extraction is bounded,
  offline and never evaluates formulas/macros. `WA_DOCUMENT_PYTHON` selects the venv.
- Voice note conversion needs `ffmpeg` and `ffprobe` on PATH. No voice cloning or TTS.
- Transcription and image previews use a dedicated SSH worker. Without
  `WA_MEDIA_SSH_TARGET`, these operations fail closed; they do not contact a fallback
  host. `connector/transcribe-worker.py` is the worker source. Install Pillow,
  faster-whisper and its dependencies separately on that worker, pre-download the
  small model to `WA_WORKER_DIR/model-small` and create the private worker directory.
  Set a restricted forced SSH command for this script; store the dedicated key as
  `media-worker-key` and verified host key as `media-known-hosts` inside connector state.
  Worker dependency versions/model installation are operator-managed and are not
  covered by the base lockfile or synthetic test certification.
- Google Drive requires a separate, explicit `drive.file` consent by the configured
  owner. Slack transfers use a requested signed upload URL and require the client to
  finalize/verify sharing. Those cloud services are optional and separately authorized.
- The Chromium sandbox is enabled by default. `WA_DISABLE_CHROMIUM_SANDBOX=1` is an
  explicit operator exception for an isolated host/container; never run as root.
- `health-monitor.py` is an optional systemd user monitor, not installed automatically.
  It can restart the unit selected by `WA_SYSTEMD_UNIT` after repeated failed probes;
  read its bounded recovery policy before scheduling. It never fixes a memory leak by itself.

Use a dedicated unprivileged service user and distinct units per account. Back up private
state securely outside Git. Stop the owning process before offline profile operations;
never launch two processes with the same profile, copy production sessions into tests,
or restore an old outbound database over new sends. Retention may remove old originals;
pin requested originals or maintain a separate private backup.
