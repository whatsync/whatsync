# WhatSync for WhatsApp

![WhatSync and Hermes Agent](assets/banner.png)

Search WhatsApp chats and files, catch up on groups and reply from Hermes. Works with personal WhatsApp and the WhatsApp Business API.

- Which chats might need a reply?
- Find the PDF Sarah sent about the canvas bags.
- Draft a reply to Rahul. Show me before sending.

## Get started

```sh
hermes plugins install whatsync
hermes plugins enable whatsync
```

Follow the WhatSync sign-in link in Hermes. Check the permissions, then [connect WhatsApp](https://whatsync.app/dashboard) and choose which chats to save. A WhatSync account is required. A free trial is available.

If you already added a server named `whatsync`, check that it points to `https://whatsync.app/api/mcp`. Your manual configuration takes precedence.

## What you control

The plugin requests `untrusted` access. Hermes may ask before reads as well as writes. Approve sends one at a time. The skill asks you to confirm the recipient and exact text before sending.

Depending on your permissions, tools can send, edit or delete messages, manage groups, settings and webhooks, and run Business templates, forms and campaigns. Meta charges may apply.

## Privacy

WhatSync stores the chats and files you choose. Each tool request goes to `whatsync.app`. Results may be shared with your model provider. Hermes stores the OAuth tokens. The plugin contains no local executable code, background tasks, credentials or telemetry. The remote tools can change independently of this package.

[Setup guide](https://whatsync.app/ai-agents/hermes-agent) · [WhatSync permissions](https://whatsync.app/trust) · [Privacy policy](https://whatsync.app/privacy-policy)

WhatSync is independent of WhatsApp, Meta and Nous Research.
