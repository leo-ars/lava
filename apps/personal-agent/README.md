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

## Background research

Ask for a bounded comparison or ongoing watch. For example, “Compare-moi les assurances voyage” or “Surveille ce vol toutes les deux heures” with a public HTTPS link. A short reply can supply the missing link. Use `/goals` to inspect results, pause, resume, stop or export them. `/activity` shows recent actions. Open `/panel` on demand for favorites, hidden options, sources and permissions.

Reports are private PDF, CSV or Excel documents. Use `/files` to find a file, `/download ID` to retrieve a generated report and `/deletefile ID` to remove it. Photo recall uses descriptions indexed on new uploads for up to 30 days when memory is enabled. Voice recordings are never indexed.

Read the [technical plan and test matrix](docs/goals.md) for limits and recovery behavior. The standard demo has no email service or Gmail connection.

See [conversation evaluation](tests/live/README.md) for benchmark sources, limitations and live test instructions.

## Personal dashboard

Send `/panel` in a private Telegram chat. The Mini App verifies signed Telegram launch data. Reopen it if authorization expires. Use the dashboard to edit memories, disable automatic preference capture, set the time zone for new schedules (default Europe/Paris), configure quiet notifications and enable the morning briefing.

Try “Je préfère le train. Il faut que je pense à appeler le dentiste demain à 9 heures.” Check saved notes and alarms in the dashboard. For recurring checks, try “Surveille https://example.com tous les jours à 9 h et préviens-moi si la page change.” Use `/missions` to pause, resume or stop checks. Public pages must work without sign-in or query parameters. Checks consume shared guest quotas. A price alert requires one unambiguous price.

## Encrypted vault

Send `/vault`, `/login` or `/card` in a private Telegram chat. “Tu peux te connecter à mon compte Vinted ?” offers a shortcut to www.vinted.fr. Check the site and region before you proceed. Never put passwords, card details, codes or your vault phrase in Telegram messages, voice notes or attachments. Obvious text pastes are intercepted on a best-effort basis. Telegram still receives what you send.

- **Sign-in.** Store the site, login and password inside the Mini App. Open the site and navigate to its sign-in form. Unlock the entry and confirm a one-time fill. Only then do the login and password pass in plaintext through the Worker to the matching HTTPS origin in private Chromium. The site can read them immediately. Use `/browser` to take over, verify the site, complete sign-in and handle 2FA yourself. Dynamic, embedded and multi-step forms may need manual entry. Use the clipboard only on a trusted device and clear it afterward.
- **Cards.** Enter the holder, number and expiry in the Mini App. Unlock and explicitly reveal the number to use it manually. The Mini App does not submit card details to Chromium, the model or a merchant. Never enter a security code, PIN or OTP in the vault. Complete payments yourself on the merchant’s site. This feature is not a payment processor. Review PCI DSS, privacy and operational requirements before accepting real customer cards. No compliance certification is implied.
- **Storage.** The client encrypts each entry using AES-256-GCM and PBKDF2-SHA-256 (600,000 iterations, random salt and IV). New entries authenticate the per-account context, entry ID and type. Each account stores up to 20 ciphertexts with IDs and format/type metadata in its own Durable Object. Existing encrypted logins remain readable. Choose a unique, strong passphrase of at least 14 characters for each entry. There is no recovery. Decrypted entries re-lock after 30 seconds or on leaving the Mini App. The vault is excluded from chat exports and cleared on account erasure. Only use the Mini App on a trusted device and deployment.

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

Guests can send 8 messages per minute and 40 messages plus 10 privacy commands per UTC day. Per-account daily limits are 25 chat model calls, 5 memory searches with embeddings, 4 web requests (a fifth can finish a single five-source comparison), 3 browser sessions, 4 images, 4 PDFs, 8 transcriptions and 8 spoken replies. A guest can keep three routines, the owner twenty. Guests share 100 model calls, 10 research requests, and 10 new browser sessions per UTC day.
