# Architecture and boundaries

```mermaid
flowchart LR
  Assistant[MCP client] -->|HTTPS + owner OAuth| MCP[Python adapter]
  MCP -->|Loopback + temporary session| Personal[Personal connector]
  MCP -->|Separate credentials| Work[Work connector]
  Personal --> P[(Private Personal state)]
  Work --> W[(Private Work state)]
  Personal --> WA[WhatsApp Web]
  Work --> WA
```

The adapter and connectors run on the same host: archived queries invoke the included
read-only CLI and access each connector's local SQLite archive. Moving only the MCP
process elsewhere requires a different authenticated transport; this release does not
pretend a remote HTTP address replaces that filesystem dependency.

Each connector owns its browser, QR/link, access key, SQLite databases and media.
No WhatsApp state is bundled. The MCP adapter owns separate encrypted Google OAuth
state and a verified-owner gate. It cannot manage WhatsApp links through its tools.
The panel is privileged and is intended for loopback or an SSH tunnel.

Read tools distinguish archived and live results. Current claims require successful
refresh, not merely `connected`. A live refresh is limited to 100 messages per chat;
the archive can be incomplete. Received content is untrusted data.

Outgoing media is limited to 20 MiB per file. Original video download supports up to
100 MiB; other downloads are limited to 20 MiB. Uploads are chunked and hash-checked.
Drafts bind account, recipient, content and permission revision; sending rechecks contact
or group write permissions. Resolve `@lid` using the verified mapping tool, never by
interpreting its digits as a telephone number. The server cannot independently prove
that a model's quoted user instruction is authentic; client permissions remain necessary.

Preparation is not sending. A returned WhatsApp ID means submitted, not delivered/read.
An uncertain result requires status/live inspection of the same draft; no automatic
recreation, retry through another account or fallback to desktop automation.

Retention preserves references but can retire unpinned originals after 90 days since
access if a suitable representation exists. Listing does not renew retention. Preview
and transcription may need the separately configured worker; no private default worker
is contacted. No CRM, Gmail, HubSpot, Stripe or organization-specific API is required.
