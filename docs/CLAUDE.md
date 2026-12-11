# Prepare a Claude remote connector

**Status: prepared and tested at the protocol level in isolation.** These tests do
not certify a successful sign-in inside the real Claude application. No live
WhatsApp account or real Google grant is used in the regression suite.

## Enable explicitly on your test installation

Complete [SETUP.md](SETUP.md) with fresh private state and your own HTTPS endpoint.
Set this for the **MCP process** before starting that test process:

```sh
export WA_MCP_CLIENTS=chatgpt,claude
```

Use `claude` for a Claude-only instance. The default remains `chatgpt`; empty,
unknown and wildcard values fail closed. The hosted Claude callback is exactly
`https://claude.ai/api/mcp/auth_callback`. This does not change Google's separate
redirect: `https://YOUR_MCP_HOST/whatsapp-auth/auth/callback`.

Only the configured verified Google owner is authorized. Claude does not receive
the Google client secret or WhatsApp panel key. Keep CIMD disabled for this profile;
the implemented flow uses Dynamic Client Registration (DCR), S256 PKCE and refresh
token rotation. No extra dependency or WhatsApp session is needed to select a client.

## Connect from Claude

In **Customize > Connectors**, add a custom connector with
`https://YOUR_MCP_HOST/whatsapp`. Select **OAuth > Automatic registration (DCR)**,
authenticate as the configured owner and enable it in a conversation. Organization
policies may require an owner to add it. Claude's hosted connectors need a reachable
HTTPS endpoint on port 443, including discovery/auth routes; localhost alone is not
reachable from the hosted client. See the official
[connection guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
and [OAuth requirements](https://claude.com/docs/connectors/building/authentication).

Start with account status and a read-only query. Personal uses `whatsapp_*`; Work
uses `whatsapp_work_*`. Explicit send authorization, group membership checks,
immutable drafts and uncertain-send handling are the same as in
[ChatGPT](CHATGPT.md#check-the-right-account-before-acting).

## Validation and limits

The synthetic suite exercises both hosted callback profiles through real local
OAuth/MCP handlers: discovery, registration, consent-page routing, PKCE code
exchange, refresh rotation, initialization, tool discovery and a fake status call.
It also checks malicious callbacks, wrong clients/verifiers/redirects, replay,
owner rejection and unauthorized sends. Upstream Google sign-in is simulated.

Queries have a bounded result budget and disclose truncation. Binary reads use
48 KiB chunks; follow `next_offset` until `eof` and verify the complete-file SHA-256.
Reducing chunk size does not reduce the supported original-file size. Use matching
MCP and connector source versions; older connectors may ignore the chunk limit.

Claude's attachment UI does not by itself hand file bytes to this custom connector.
Its beta native file-transfer protocol is not implemented here. New multimedia
uploads require a client tool that can supply real bytes; archived media remains
addressable by exact message ID. Do not claim arbitrary chat attachments can be sent.

Claude Code's native loopback OAuth/stdio configuration is not enabled by this
hosted profile. Do not add arbitrary localhost callbacks to make it pass. No
directory listing, official certification, or real-client media test is claimed.

## Remaining real-client acceptance test

Use a separate test domain, Google OAuth client/owner and empty state directories.
If testing real WhatsApp, use a dedicated test number; never copy an existing profile.
Check sign-in, status, Personal/Work separation, renewal after expiry and reconnect
without relinking WhatsApp. Test real sends only after a specific user request to a
test recipient with synthetic text/files. Record client versions, errors and results
without private content. This step has not been executed by the synthetic suite.

Rollback: revert the source commit in the isolated checkout. For a test process,
reset `WA_MCP_CLIENTS=chatgpt` and restart only that process to disable new Claude
registrations. This setting is not token revocation: remove the Claude connection
and revoke its grant through the appropriate authorization controls if required.
Do not delete shared OAuth state or unlink WhatsApp as a rollback procedure.
