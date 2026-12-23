# Connect your installation to ChatGPT

This guide uses the HTTPS/OAuth server from [SETUP.md](SETUP.md). It does not install
services or link WhatsApp for you. Use a separate test installation first.

## Values to use

| Setting | Value for this project |
|---|---|
| Suggested name | WhatsApp - Personal and Work |
| Description | Read my WhatsApp conversations and attachments; send only on my explicit request. |
| MCP server URL | `https://YOUR_MCP_HOST/whatsapp` |
| Authentication | OAuth; server discovery and dynamic client registration |
| MCP process setting | `WA_MCP_CLIENTS=chatgpt` (default), or `chatgpt,claude` |
| Client callback accepted by this adapter | `https://chatgpt.com/connector_platform_oauth_redirect` |

The Google web client's redirect is **different**:
`https://YOUR_MCP_HOST/whatsapp-auth/auth/callback`. Keep its secret on the server;
do not paste the Google client secret, panel access key or WhatsApp QR into ChatGPT.
Only the verified Google identity configured as `WA_OWNER_EMAIL` may use the tools.

## Add and use the connection

In the current ChatGPT interface, open **Plugins**, select **+ > Add custom MCP
server**, enter the name and endpoint above, and choose OAuth. Review the warning,
create the plugin, sign in and inspect the discovered tools. Install it and select
it with `@` in a new conversation. Creation depends on your account and workspace
permissions; ask your administrator if the control is unavailable. Older interfaces
may use **Settings > Apps > Create** and a tool scan. Follow the current official
[connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt)
and [workspace permissions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

## Check the right account before acting

- `whatsapp_*` tools address Personal; `whatsapp_work_*` tools address Work.
- Work appears only when its independent connector and MCP account settings are enabled.
- Ask for account status first. Connected status does not prove messages were refreshed;
  ask for a live recent/context/activity query to check current information.
- Test reads before writes. Test sends only with synthetic transports, or later with
  a dedicated test WhatsApp and an explicitly authorized test recipient/content.
- To send, the assistant resolves the exact recipient, prepares an immutable draft,
  submits that same draft and checks its status. `submitted` means an ID was returned,
  not proof that the recipient received or read the message.

Example requests (replace placeholders deliberately):

> On Personal, summarize the last two hours. Tell me if the live refresh fails.
>
> On Work, find PDFs in the conversation I identify. Do not send anything.
>
> On Work, send the exact text “Test received?” to my identified test contact.

Account send policy and ChatGPT tool permissions are separate gates. Enabling a tool
does not authorize automatic replies, monitoring-triggered sends or bulk messaging.
New files require genuine bytes from a client file/code tool; never invent base64.
If the client cannot provide the bytes, report that limitation. Archived attachments
can be selected by exact message ID. The server's outgoing limit is 20 MiB.

## Create a group

> On Work, preview a group called “Launch team” with my saved contacts Alex and Jo.
> Show me the members without creating the group.

Check the selected account, title and every contact. Resolve ambiguous names before
proceeding. Creating a group can notify participants and expose their numbers to
each other. A preview alone never authorizes creation.

| Step | Personal tool | Work tool |
|---|---|---|
| Preview | `whatsapp_prepare_group_creation` | `whatsapp_work_prepare_group_creation` |
| Create | `whatsapp_create_group` | `whatsapp_work_create_group` |
| Check | `whatsapp_group_creation_status` | `whatsapp_work_group_creation_status` |

1. Enable sending for the intended account. Prepare with a title of 1–100 characters
   and distinct saved WhatsApp contacts as exact `@c.us` IDs. Omit yourself.
2. Only after a direct request to create this exact group, use the same account's
   `draft_id` within 15 minutes, `explicit_user_request=true` and the user's instruction.
3. Check for `created` and a `group_id`. Check each member in `results` separately.
   `private_invite_required` means the person was not added and no invitation was sent.

If creation times out, check the original draft and recent groups on that account.
The connector reuses the original attempt for the same title and members, in any
order. Never retry an uncertain creation under a different name or account.

## Refresh and troubleshooting

After updating **your test server**, open its connection and select **Refresh**;
review tool changes and start a new conversation. A stale chat may retain older
descriptors. See the official [refresh procedure](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata).

| Symptom | Check |
|---|---|
| Cannot discover tools | Use `/whatsapp`, not the panel or issuer URL; check HTTPS and well-known routing. |
| OAuth rejects a callback | Keep the exact ChatGPT callback allowed; do not use wildcard hosts. |
| Sign-in succeeds but access fails | Check verified owner, issuer/origin, clock and Google grant. Never disable owner checks. |
| Temporary identity-provider error | A 503 is temporary; retry later without deleting WhatsApp/OAuth state. |
| Text available but media/groups absent | Refresh metadata, check tool permissions and the connector's reported capabilities. |
| File missing from the AI conversation | Check file access in the client; the connector cannot read arbitrary client paths. |
| Send times out or is uncertain | Query the same draft's status. Do not recreate it or switch to desktop sending. |

For support, share versions, fixed error codes and synthetic reproduction steps.
Do not attach private messages, QR codes, tokens, profiles or raw OAuth logs to an issue.
