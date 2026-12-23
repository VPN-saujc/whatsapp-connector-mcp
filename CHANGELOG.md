# Changelog

## [1.1.0] – 2026-12-23

### Create WhatsApp groups from an MCP client

- Preview a new group with a title and saved contacts on Personal or optional Work.
  Create it only on an explicit request for that account, title and participant list.
- Check the group ID and each participant's result separately. If a member requires
  a private invitation, the connector reports it without sending one.
- Recheck the account, contacts and send permissions before creation. A preview
  expires after 15 minutes. The same title and member set reuse the original
  attempt, even after a restart or an uncertain WhatsApp response.

Upgrade both the connector and MCP server, keep existing state volumes, then
[refresh the client tools](docs/CHATGPT.md#refresh-and-troubleshooting).
Send permissions remain opt-in. See the [group workflow](docs/CHATGPT.md#create-a-group).

## 2026-12-19

- Added [Docker Compose installation](https://github.com/VPN-saujc/whatsapp-connector-mcp/pull/4)
  for Personal, optional Work and the MCP server.
- Added [late send reconciliation and account-specific notices](https://github.com/VPN-saujc/whatsapp-connector-mcp/pull/5)
  so clients can check uncertain submissions without resending.

## 2026-12-12

- [Clarified Linux installation and port conflict handling](https://github.com/VPN-saujc/whatsapp-connector-mcp/pull/3)
  and documented the supported Python version.
