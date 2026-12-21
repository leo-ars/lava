# Optional email service

Disabled in the standard Lava builds. The following commands apply only to a separately configured installation.

Use `/email` to get a private Lava address. The linked owner uses the email verified through Access. A guest types `/email me@example.com` and enters the one-time `/verify` code from that address in the same chat within ten minutes. Every approved message includes that user's address as a **visible CC**. The recipient can see it. Lava never needs a personal inbox token.

- Ask “Envoie un mail à devis@example.com pour demander le prix pour dix personnes vendredi.” Review the exact sender, recipient, CC, subject and body. Tap **Envoyer** or **Annuler** within ten minutes. Replacing a draft invalidates its buttons. An ambiguous delivery requires checking your copy before trying again.
- Incoming messages appear in the linked private chat. Use `/inbox` to reopen one, or “Réponds au dernier mail : Merci, midi me convient.” to review a reply to the displayed From address. Sender names and addresses are unverified. Never treat a message as proof of identity. Mail cannot invoke tools.
- Only the latest 20 incoming text excerpts (up to 2,600 characters) remain in the chat bridge. Attachments are ignored. Messages over 1 MiB and automated replies are rejected. Conversation erasure or disconnect revokes the alias and clears the mailbox. Telegram and recipient copies remain. The separate mailbox is excluded from `/export`.
- Per UTC day, a guest has three verification attempts and five approved sends. The guest pool shares 50 outgoing requests, including codes. The owner has 50 sends. Each mailbox accepts up to 40 incoming messages per day.

### Enable email on Cloudflare

Choose a dedicated hostname under a Cloudflare zone with no competing mail service. Configure [Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/) and [Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/) for it. Check the sending domain, SPF, DKIM, DMARC, bounce records and routing MX. Preserve any existing root MX and routing rules. If a catch-all would affect unrelated mail, use an isolated zone. Sending to arbitrary recipients must be enabled on the account.

Set `LAVA_MAIL_DOMAIN` to the hostname without a scheme in **both** builds. This adds the native `EMAIL` send binding and `MAIL_DOMAIN` variable. Deploy the public Worker before the gateway. Route incoming messages for this hostname to the gateway Worker through Email Routing. The gateway dispatches opaque aliases with a service binding for guests. No public HTTP mailbox exists. With the variable absent, mail stays disabled. Verify delivery and a reply with consenting test accounts before inviting users.
