# WhatSync automation examples

Workflows for [n8n](https://n8n.io) and scenarios for [Make](https://www.make.com) that run WhatsApp through the WhatSync API: a message comes in, your workflow decides, and WhatSync sends the reply exactly once.

Each one has a step-by-step guide at [whatsync.app/docs/guides](https://whatsync.app/docs/guides). You need a WhatSync account on the Max plan or higher (API keys and webhooks are part of Max) with your WhatsApp linked or a WhatsApp Business API number connected.

## n8n

Import **safe send** first and publish it. Every workflow that sends a message calls it. Setup (API key credential, webhook, signing secret) is in [WhatsApp workflows in n8n](https://whatsync.app/docs/guides/n8n).

| File | What it does | Guide |
| --- | --- | --- |
| [n8n/safe-send.json](n8n/safe-send.json) | Sub-workflow. Sends one message exactly once: same key on a retry, waits out rate limits, checks delivery, and reports `sent`, `delivered`, `not_sent`, `undelivered` or `unknown`. | [Safe send](https://whatsync.app/docs/guides/safe-send) |
| [n8n/ai-booking-replies.json](n8n/ai-booking-replies.json) | A customer asks for a table or a slot. AI turns the message into a form. Fixed rules check your booking system, book, reply, and tell a person when they cannot finish. | [Answer bookings with AI](https://whatsync.app/docs/guides/ai-booking-replies) |
| [n8n/human-approved-replies.json](n8n/human-approved-replies.json) | AI drafts a reply. A person gets it with a Send and a Skip link. Nothing is sent without the click. | [AI drafts, a person approves](https://whatsync.app/docs/guides/human-approved-replies) |
| [n8n/group-message-alert.json](n8n/group-message-alert.json) | Posts each group message to Slack or email and answers "Received" in the group. | [Group message alert](https://whatsync.app/docs/guides/group-message-alert) |
| [n8n/appointment-reminders.json](n8n/appointment-reminders.json) | Sends tomorrow's appointments a reminder with an approved Business API template, once per appointment. | [Appointment reminders](https://whatsync.app/docs/guides/appointment-reminders) |
| [n8n/daily-unanswered-digest.json](n8n/daily-unanswered-digest.json) | Every morning, lists the chats still waiting for a reply. Read only. | [Daily unanswered digest](https://whatsync.app/docs/guides/daily-unanswered-digest) |
| [n8n/log-messages-to-google-sheets.json](n8n/log-messages-to-google-sheets.json) | One Google Sheets row per message received or sent. Read only. | [Log messages to Google Sheets](https://whatsync.app/docs/guides/log-messages-to-google-sheets) |
| [n8n/disconnect-alert.json](n8n/disconnect-alert.json) | Tells a person when a number needs linking again. | [Disconnect alert](https://whatsync.app/docs/guides/disconnect-alert) |
| [n8n/error-alert.json](n8n/error-alert.json) | Tells a person when any workflow fails. Set it as each workflow's Error workflow. | [Running unattended](https://whatsync.app/docs/guides/running-unattended#n8n-errors) |

The two files ending in `-whatsync-node.json` start from the WhatSync Trigger of the community node [`n8n-nodes-whatsync`](https://www.npmjs.com/package/n8n-nodes-whatsync) (self-hosted n8n). The others use only n8n's built-in nodes and also run on n8n Cloud.

Every workflow is imported inactive, with placeholders where your own values go: the signing secret (`whsec_PASTE_YOUR_SIGNING_SECRET`), your alert address, and your credentials. No file contains a key.

## Make

| File | What it does | Guide |
| --- | --- | --- |
| [make/safe-reply.json](make/safe-reply.json) | Replies to an incoming message with an idempotency key, then routes on the answer: wait and retry, look the send up, or tell a person. | [WhatsApp scenarios in Make](https://whatsync.app/docs/guides/make) |
| [make/ai-booking-replies.json](make/ai-booking-replies.json) | AI reads a booking message, routers check your booking system and reply. | [WhatsApp scenarios in Make](https://whatsync.app/docs/guides/make#ai) |

Import with **Import blueprint** in a new scenario, then paste your keys into the Authorization headers. These use only Make's built-in Webhooks, HTTP, Flow control, Tools and JSON modules.

## How these were tested

The n8n workflows were imported into n8n 2.49 and run end to end against the WhatSync API with stand-ins for the phone connection, Meta, OpenAI, the booking system and the alert channel. The Google Sheets step was not run, because it needs a Google sign-in. The Make blueprints were checked for shape and their logic was run against the same API with a stand-in for Make; they were not imported into a Make account.

Before relying on any of them, read [Running WhatsApp unattended](https://whatsync.app/docs/guides/running-unattended): idempotency, timeouts, every error code and the sending limits.
