# Docker Compose installation

Use a fresh checkout and a dedicated Linux host or VM with Docker Engine 28+
and Compose v2.24+ (Linux containers). Run commands from the repository root.
Keep the project name and checkout directory stable. Never mount an existing
WhatsApp profile, share a state volume between writers or link a live account
for tests. Docker administrators can read volumes.

## 1. Build and test without credentials

The build needs network access to download the base images and packages.
The tests use no network, host ports or persistent volumes.

```sh
docker compose config -q
docker compose build --pull personal
docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges whatsapp-connector-mcp:local python scripts/test.py
docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges whatsapp-connector-mcp:local node connector/check-browser.js
```

The last command launches Chromium against an in-memory page. If the host
blocks Chromium's sandbox, stop here. Prefer a host that supports sandboxed
Chromium. Do not grant privileged mode or mount the Docker socket. Only in
a dedicated, isolated VM, if you accept the reduced protection, test the
explicit exception below. The setting must also be present when creating
or recreating the connector containers.

```sh
export WA_DISABLE_CHROMIUM_SANDBOX=1
docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges -e WA_DISABLE_CHROMIUM_SANDBOX whatsapp-connector-mcp:local node connector/check-browser.js
```

## 2. Choose the accounts before starting

Personal is the default. For Personal **and** Work, first run
`export COMPOSE_FILE=compose.yaml:compose.work.yaml` in the Linux shell.
Use the same selection for every later command. Keep ports 5056, 4052
and (for Work) 5057 free. Docker publishes them only on IPv4 loopback.
Do not expose the panel or attach unrelated containers to the Compose network.

```sh
docker compose up -d --wait --no-build --pull never
docker compose ps
docker compose exec personal cat /state/personal/access-key
# Only with the Work overlay:
# docker compose exec work cat /state/work/access-key
```

Read each key privately. Open http://127.0.0.1:5056 for Personal and
http://localhost:5057 for Work. Use different browser profiles or hostnames
because cookies can span ports. For a remote host, forward the same ports
through SSH. A healthy panel can be idle and unlinked. Only request a QR
when ready to link your own account, and use a different number for Work.
Never share a key, QR, profile, OAuth secret or private message.

Sending starts disabled. If desired, grant it separately with
`docker compose exec personal node scripts/set-send-policy.js /state/personal personal enable`
or `docker compose exec work node scripts/set-send-policy.js /state/work work enable`.
Use `disable` to revoke it. Explicit user requests are still required.

## 3. Optional ChatGPT or Claude adapter

Follow [OAuth and reverse proxy setup](SETUP.md#mcp-oauth) for your own
Google web client, exact callback, domain and TLS. Use the commands below in
place of the native Python commands. Replace the first two placeholders.
Keep these variables in the operator shell or a private, ignored Compose
environment file. Never put the client secret in an environment file.

```sh
export WA_MCP_ORIGIN=https://mcp.example.invalid
export WA_OWNER_EMAIL=owner@example.invalid
export WA_MCP_CLIENTS=chatgpt,claude
docker compose --profile mcp run --rm --no-deps mcp python mcp/setup_private.py
docker compose --profile mcp up -d --wait --no-build --pull never
docker compose --profile mcp ps
```

Run setup once, interactively. It writes private keys to the OAuth volume
and refuses to overwrite them. The adapter reads the account volumes
read-only. The services share a network namespace to preserve the adapter's
loopback checks. A TCP relay forwards the host's 127.0.0.1:4052 to the
adapter via internal port 4053. Only proxy the documented OAuth and MCP
routes. Verify an anonymous request to `/whatsapp` returns 401 before
connecting [ChatGPT](CHATGPT.md) or [Claude](CLAUDE.md). The optional
SSH worker and systemd monitor are outside this installation.

## Updates and rollback

Use the same Compose files and project name. Stop all services with
`docker compose --profile mcp down` (never add `-v`). Back up the stopped
project's named volumes privately, including OAuth, before upgrading.
Keep the current source revision and tag the old image with
`docker tag whatsapp-connector-mcp:local whatsapp-connector-mcp:previous`.
Build and test the new version using step 1, then start the selected services
using step 2 or 3. To roll back, stop the stack, recover the previous source
and run `docker tag whatsapp-connector-mcp:previous whatsapp-connector-mcp:local`.
Start again with `--no-build --pull never`. Check data compatibility first.
Never overwrite a newer outbound ledger or run two versions on one profile.
