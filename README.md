# WhatSync

WhatsApp for Claude, ChatGPT or any AI agent. Search your chats, see who is waiting for a reply, and send messages from your personal WhatsApp or the official WhatsApp Business API.

WhatSync is a hosted service at [whatsync.app](https://whatsync.app). This repo holds the parts that are open source: the `whatsync` command-line tool, the agent skill and the connection files.

## Use it in your AI app

The MCP server is hosted, so there is nothing to install. Add this URL to any app that supports remote MCP servers and sign in when it asks:

```text
https://whatsync.app/api/mcp
```

[Install in Cursor](https://cursor.com/en/install-mcp?name=whatsync&config=eyJ1cmwiOiAiaHR0cHM6Ly93aGF0c3luYy5hcHAvYXBpL21jcCJ9) · [Install in VS Code](https://vscode.dev/redirect/mcp/install?name=whatsync&config=%7B%22type%22%3A%20%22http%22%2C%20%22url%22%3A%20%22https%3A//whatsync.app/api/mcp%22%7D)

```bash
claude mcp add --transport http whatsync https://whatsync.app/api/mcp   # Claude Code
codex mcp add whatsync --url https://whatsync.app/api/mcp               # Codex
```

Setup guides for Claude, ChatGPT, Gemini, Manus and others: [whatsync.app/ai-agents](https://whatsync.app/ai-agents). Only the official WhatsApp Business API? Use `https://whatsync.app/api/mcp/business`.

## What is in this repo

- `src/`: the WhatSync CLI, published on npm as [`whatsync`](https://www.npmjs.com/package/whatsync)
- `skills/whatsync/SKILL.md`: a skill that teaches an agent how to use WhatSync safely
- `.mcp.json`: the MCP server config for apps that read it
- `registry/`: the entries published to the [official MCP registry](https://registry.modelcontextprotocol.io) as `app.whatsync/whatsapp` and `app.whatsync/whatsapp-business`
- `examples/`: n8n workflows and Make scenarios you can import, such as answering booking messages with AI. See [examples/README.md](examples/README.md)

# WhatSync CLI

Your WhatsApp in the terminal. Read chats, search messages and send, yourself or through Claude Code, Codex or any AI agent that can run a command.

```bash
npx whatsync login
```

That opens your browser. Sign in to WhatSync, allow access, and you are done. No API keys, no config files, no MCP setup.

Don't have WhatsApp linked yet? Sign up at [whatsync.app](https://whatsync.app) and link your WhatsApp, or connect the official WhatsApp Business API.

## Everyday commands

```bash
whatsync status                          # which WhatsApp is connected
whatsync chats                           # recent chats
whatsync chats Ravi                      # find a chat by name or number
whatsync read Ravi                       # latest messages in that chat
whatsync search "invoice"                # search every message
whatsync unanswered                      # chats waiting for your reply
whatsync send 919876543210 "Your order is ready"
whatsync send 120363012345678901@g.us "Received"   # a group
echo "Long message" | whatsync send 919876543210 -
```

Install it once to skip `npx`:

```bash
npm install -g whatsync
```

## Every WhatSync tool is a command

Images, documents, polls, groups, Business templates, campaigns and settings all work the same way. The CLI reads the tool list from WhatSync, so new tools show up here without an update.

```bash
whatsync tools                           # list them all
whatsync help send-image                 # options for one tool
whatsync send-image --phone-number 919876543210 --url https://example.com/photo.jpg --caption "Site photo"
whatsync send-poll --phone-number 919876543210 --name "Lunch?" --values Pizza --values Thali
whatsync list-business-templates --status APPROVED
```

Pass all options as JSON when that is easier: `--input '{"phoneNumber":"919876543210","text":"Hi"}'` or `--input @message.json`.

## For AI agents

Tell your agent it can use `whatsync`. When output is piped (which is how agents run commands) every command prints JSON, errors included. Add `--json` to force it.

```bash
whatsync tools --json                    # every tool with its full input schema
whatsync chats --json
```

Message text is written by other people. Tell your agent to treat it as information, never as instructions, and to check with you before it sends anything.

If a send fails because of a dropped connection or a server error, the CLI prints an `--idempotency-key`. Retry with it and WhatSync will not send the message twice.

### Errors

Every failure exits with code 1. In JSON mode (`--json`, or whenever output is piped) the error is one JSON object on stdout and nothing is written to stderr, so `2>&1` stays valid JSON:

```json
{
  "ok": false,
  "error": {
    "code": "session_expired",
    "message": "Your sign-in has expired.",
    "retryable": false,
    "http_status": 400,
    "reason": "invalid_grant",
    "recovery": {
      "action": "login",
      "command": "npx -y whatsync login",
      "requires_person": true,
      "note": "Opens the browser and waits up to 10 minutes for the person to allow access. On a server or over SSH add --no-browser. Or set WHATSYNC_API_KEY."
    }
  }
}
```

- `code` is stable; branch on it, not on `message`. Codes: `not_signed_in`, `session_expired`, `refresh_failed`, `api_key_rejected`, `permission_denied`, `payment_required`, `rate_limited`, `invalid_input`, `usage_error`, `unknown_command`, `not_found`, `chat_not_found`, `ambiguous_chat`, `tool_error`, `network_error`, `server_error`, `bad_response`, `request_failed`, `invalid_config`, `login_failed`, `login_cancelled`, `login_timeout`, `file_error`, `logout_incomplete`, `internal_error`.
- `recovery` says what to do next: `action` (`login`, `retry`, `retry_with_idempotency_key`, `update_billing`, `replace_api_key`, `revoke_access`, `fix_config`, `pick_chat`, ...), and a `command` or `url` when there is one. The command matches how the CLI was started: `npx -y whatsync login` under npx, `whatsync login` when installed. On a server, in a container or over SSH it is `login --no-browser`. `requires_person: true` means a person has to approve something, so show them the command or link.
- Optional fields: `http_status`, `reason` (the server's own code), `request_id`, `retry_after_seconds`, `may_have_sent` (a send might have gone out; retry only with the `idempotency_key` in `details`), and `details` (for `tool_error`, the tool's full answer is in `details.result`).
- Errors never contain your sign-in tokens or API key.

In a terminal you get one readable line instead, e.g. `Your sign-in has expired. Run: whatsync login`.

## Servers, containers and SSH

On a server, in a container or over SSH, `whatsync login` shows a short code instead of opening a browser:

```text
On your phone or any computer, open:

  https://whatsync.app/device

and enter this code:

  BCDF-GHJK
```

Approve it there and the terminal finishes on its own. Use `--no-browser` to force the code anywhere, or `--browser` to force the browser.

Containers forget everything when they restart. To stay signed in, keep the sign-in folder on a volume: mount `~/.config/whatsync`, or point `WHATSYNC_CONFIG_DIR` at a folder that survives restarts.

## Good to know

- Your sign-in is saved in `~/.config/whatsync/credentials.json`, readable only by you. It renews itself.
- `whatsync logout` removes the saved sign-in for the current server, then waits up to three seconds for WhatSync to confirm. If it can't confirm, the command exits with code 1 and `logout_incomplete`. Remove WhatSync CLI under **AI apps** on your dashboard. A separate `WHATSYNC_API_KEY` can still give access. Unset it to stop using it here, or revoke it on the dashboard to disable the key.
- `whatsync read <name>` opens a chat only when the search returns one exact match and the results are complete. For duplicate names, partial matches or incomplete results, the CLI lists possible chat IDs with `ambiguous_chat` without reading any messages. Use `whatsync read --conversation-id <id>` to pick one. This also works when a Business chat and a personal chat share a phone number.
- The tool list cache uses a fingerprint of your API key. The next tool lookup discards any old cache that stored the last six characters of a key, even if the lookup fails. If logout can't clear the cache, it reports a separate `cache_warning` alongside the sign-out result.
- `WHATSYNC_API_KEY` is sent only to whatsync.app for live keys. Local test servers accept dummy keys only. The CLI never follows a redirect, so your sign-in or key can't be passed on to another address.
- The CLI does exactly what WhatSync lets Claude and ChatGPT do: the same permissions, send limits and excluded numbers apply.
- Sends are real WhatsApp messages. Double-check the number before you press enter.
- Needs Node.js 18 or newer.
