# Lava

Lava is a Telegram assistant. Open [@lava_telegram_bot](https://t.me/lava_telegram_bot) and tap **Start**. Each account has a separate chat history, saved notes, work list, and browser session. Use the same Telegram account to keep your existing Lava data. Messages already delivered by another bot stay in that bot’s Telegram chat.

## Chat commands

Send a Telegram voice note (Ogg/Opus, up to 2 minutes and 4 MiB) for a text reply. Lava transcribes it with Workers AI Whisper and keeps the transcript in chat history. Lava does not save the audio. Telegram retains the original. Type slash commands or tap an approval button. Each guest transcription uses one shared model call.

- Say `Remember flights: I prefer direct flights.` Use the same label to update a note. Use `/memory` to list notes and `Forget flights` to remove one.
- Ask for a to-do or reminder in plain language. Use `/alarms` to list reminders and `/cancel` with the alarm ID to cancel one. Scheduled AI work is available to the linked owner.
- Ask Lava to search, read a page, navigate a website, or prepare a form. Review the destination, values, and terms before tapping Confirm or sending the exact approval command. If the result is uncertain, check the site before retrying.
- Use `/export confirm` to receive the conversation, notes, to-dos, routines and alarms as JSON. Use `/erase` and the confirmation it returns to erase Lava data and close the browser. Telegram retains its own history.

## Conversations and missions

Try “Move that to Friday” or “Do the same every Monday” immediately after creating a reminder. A single recent change is the reference. If several things changed, name the item. “Cancel everything scheduled for tomorrow” previews affected work in the account time zone. Confirm within five minutes to skip that day only. New or moved items invalidate approval.

Saved notes support profile, preference and project categories. Lava can search relevant notes by meaning and retrieve recent completed work as history. “Remember for 2 days: trip: I am in Lyon” creates temporary memory. Expiry excludes the note from recall and clears it on the next memory access. The original conversation remains until erasure.

Ask for daily, weekday, weekly or monthly checks. A monthly check skips months without that calendar day. Include a public URL or public search terms in the request. Examples include “Every Monday morning send me a digest of Cloudflare Workers releases” and “Check this page every day and tell me when the price drops below €300”. Page comparisons use excerpts. Search results are deduplicated and can be filtered by price or literal text. They depend on public indexing, so availability and fares need checking with the source. A transient failure gets one retry five minutes later.

Ask for a daily check-in to get occasional preparation suggestions for upcoming meetings and unfinished work. A daily briefing also includes these suggestions. Use `/quiet 22-08` for silent routine notifications or `/quiet off` to disable. One-time alarms remain audible subject to Telegram settings.

## Media

Send JPEG, PNG, WebP or a text PDF up to 4 MiB. Add a caption to ask a question or send a receipt for a draft expense breakdown. Verify extracted amounts and dates. A shared location is rounded to three decimal places. Forwarded text and attachments are analyzed without access to action tools. Request any follow-up action in a separate message.

Successful uploads are stored privately in R2 for 30 days, up to 20 files per account. Use `/files`, `/file ID question` or `/deletefile ID`. Chat history can include extracted text, even after file deletion. Erasing Lava removes the account's stored media. The JSON export excludes binary files, vault entries and saved sessions.

Use `/voice on` for short spoken replies in English or Spanish, and `/voice off` for text. Other languages and many messages containing links or sensitive data fall back to text. Lava does not persist incoming or generated audio. Telegram retains its own copies.

## Agent email

Use `/email` to get a private Lava address. The linked owner uses the email verified through Access. A guest types `/email me@example.com` and enters the one-time `/verify` code from that address in the same chat within ten minutes. Every approved message includes that user's address as a **visible CC**. The recipient can see it. Lava never needs a personal inbox token.

- Ask “Envoie un mail à devis@example.com pour demander le prix pour dix personnes vendredi.” Review the exact sender, recipient, CC, subject and body. Tap **Envoyer** or **Annuler** within ten minutes. Replacing a draft invalidates its buttons. An ambiguous delivery requires checking your copy before trying again.
- Incoming messages appear in the linked private chat. Use `/inbox` to reopen one, or “Réponds au dernier mail : Merci, midi me convient.” to review a reply to the displayed From address. Sender names and addresses are unverified. Never treat a message as proof of identity. Mail cannot invoke tools.
- Only the latest 20 incoming text excerpts (up to 2,600 characters) remain in the chat bridge. Attachments are ignored. Messages over 1 MiB and automated replies are rejected. Conversation erasure or disconnect revokes the alias and clears the mailbox. Telegram and recipient copies remain. The separate mailbox is excluded from `/export`.
- Per UTC day, a guest has three verification attempts and five approved sends. The guest pool shares 50 outgoing requests, including codes. The owner has 50 sends. Each mailbox accepts up to 40 incoming messages per day.

### Enable email on Cloudflare

Choose a dedicated hostname under a Cloudflare zone with no competing mail service. Configure [Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/) and [Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/) for it. Check the sending domain, SPF, DKIM, DMARC, bounce records and routing MX. Preserve any existing root MX and routing rules. If a catch-all would affect unrelated mail, use an isolated zone. Sending to arbitrary recipients must be enabled on the account.

Set `LAVA_MAIL_DOMAIN` to the hostname without a scheme in **both** builds. This adds the native `EMAIL` send binding and `MAIL_DOMAIN` variable. Deploy the public Worker before the gateway. Route incoming messages for this hostname to the gateway Worker through Email Routing. The gateway dispatches opaque aliases with a service binding for guests. No public HTTP mailbox exists. With the variable absent, mail stays disabled. Verify delivery and a reply with consenting test accounts before inviting users.

See [conversation evaluation](tests/live/README.md) for benchmark sources, limitations and live test instructions.

## Personal dashboard

Send `/panel` in a private Telegram chat. The Mini App verifies signed Telegram launch data. Reopen it if authorization expires. Use the dashboard to edit memories, disable automatic preference capture, set the time zone for new schedules (default Europe/Paris), configure quiet notifications and enable the morning briefing.

Try “Je préfère le train. Il faut que je pense à appeler le dentiste demain à 9 heures.” Check saved notes and alarms in the dashboard. For recurring checks, try “Surveille https://example.com tous les jours à 9 h et préviens-moi si la page change.” Use `/missions` to pause, resume or stop checks. Public pages must work without sign-in or query parameters. Checks consume shared guest quotas. A price alert requires one unambiguous price.

The optional vault encrypts logins locally using AES-GCM with a key derived from your passphrase. Only ciphertext and associated metadata go to account storage. Keep the passphrase safe. Lava cannot recover the passphrase. To autofill a matching HTTPS login form, unlock the entry, review the origin and authorize a one-time transfer. The decrypted login passes through the Worker to Chromium. The site can read it immediately. Use Live View to check and submit the login yourself. Copy credentials only on a trusted device and clear the clipboard after use. Never send secrets via chat. Enter payment details directly on the merchant site. The vault is excluded from chat exports.

## Browser takeover

Ask Lava to open the site or send `/browser open https://example.com` for a direct status and field count from Chromium. To take control, send `/browser`. Open the one-time link within two minutes and select **Take over browser**. Lava opens Cloudflare Live View. Enter credentials only on the destination site in Live View. Close the tab afterward and send `/browser resume` in Telegram. Use `/browser close` to end the session.

There is no web chat or Telegram Login registration. The link grants access to the current browser session, so keep it private. Browser sessions expire after eight minutes idle or 15 minutes total.

For multiple pages use `/browser tabs` and `/browser tab N`. Request a screenshot with `/browser screenshot`, a same-origin download with `/browser download N` or an upload with `/browser upload N FILE_ID https://example.com`. Use the link or input index from the current page. Upload makes the file immediately accessible to that site. Browser transfers are limited to supported images and PDFs up to 3 MiB.

Use `/browser remember https://example.com` to save eligible Secure, HttpOnly host cookies for one origin, encrypted per account for up to 24 hours. Open the origin in a new browser session and type `/browser restore https://example.com`, then reload. Use `/browser forget` to remove the saved profile and `/browser close` to close the active session. Some sites require a fresh sign-in.

## Deployment

The gateway is `personal-agent`; `panama-public` is reachable only through its service binding. Keep these Worker and Durable Object names when upgrading an existing deployment.

Create two private R2 buckets matching the MEDIA bindings. Set a lifecycle rule deleting objects after 30 days in each. Set an independent random BROWSER_SESSION_KEY secret of at least 32 bytes for each Worker. Preserve these keys across deployments. Rotation invalidates saved login sessions.

1. Create a bot with [@BotFather](https://t.me/BotFather) and store its token in Cloudflare Secrets Store with the Workers scope. In both Wrangler configs, set `TELEGRAM_BOT_USERNAME` (without `@`) and the `secret_name` to match your bot and store entry. Configure the gateway’s `ACCESS_TEAM_DOMAIN`, `ACCESS_AUDIENCE`, `OWNER_EMAIL`, and a randomly generated `TELEGRAM_WEBHOOK_SECRET` as Worker secrets.
2. Run `pnpm turbo run check-types test build deploy:check --filter=personal-agent`. To build for deployment, set `LAVA_BROWSER_CONTROL_ORIGIN` to the gateway’s HTTPS origin, `LAVA_TELEGRAM_WEBHOOK_ORIGIN` to a separate HTTPS custom domain, and `LAVA_TELEGRAM_STORE_ID` to your Secrets Store ID. Run `pnpm --filter=personal-agent run build:public` and `pnpm --filter=personal-agent run build` with those variables.
3. Deploy the guest Worker from `.cloudflare/public-build/personal_agent/wrangler.json` before the gateway from `dist/personal_agent/wrangler.json`. Record both active versions before upgrading. Keep the guest Worker off public routes, including `workers.dev` and preview URLs.
4. Protect the gateway with Access and an owner-only Allow policy. Add exact public overrides for `/`, `/browser-control`, and `/api/telegram/webhook`. Configure the webhook via owner pairing on a new installation; when switching an already paired deployment to a new bot, register the webhook with Telegram’s `setWebhook` using the new Worker signing secret. Retire the old webhook after cutover.
5. Verify that the root redirects to Telegram, owner pairing requires Access, and an unsigned webhook returns `403`. Use two Telegram accounts with synthetic data to verify conversation isolation, form approval, one-time browser takeover, export, and erasure during active work.

For owner pairing or recovery, `/api/telegram` remains an Access-protected management endpoint. POST on the gateway origin to start pairing, then open the returned Telegram link within five minutes. DELETE disconnects. Keep access limited to the existing owner and preserve the Access audience and subject.

Use `/usage` for daily counters and per-mission usage. Text generation costs are estimates from token counts at $0.30 per million input and $1.20 per million output tokens. Missing usage uses estimated input and the reserved output ceiling. Media, browser and research charges are not included.

Guests can send 8 messages per minute and 40 messages plus 10 privacy commands per UTC day. Per-account daily limits are 25 chat model calls, 5 memory searches with embeddings, 4 web requests, 3 browser sessions, 4 images, 4 PDFs, 8 transcriptions and 8 spoken replies. A guest can keep three routines, the owner twenty. Guests share 100 model calls, 10 research requests, and 10 new browser sessions per UTC day.
