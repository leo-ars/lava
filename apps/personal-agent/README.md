# Lava

Lava is a Telegram assistant. Open [@lava_telegram_bot](https://t.me/lava_telegram_bot) and tap **Start**. Each account has a separate chat history, saved notes, work list, and browser session. Use the same Telegram account to keep your existing Lava data. Messages already delivered by another bot stay in that bot’s Telegram chat.

## Chat commands

Send a Telegram voice note (Ogg/Opus, up to 2 minutes and 4 MiB) for a text reply. Lava transcribes it with Workers AI Whisper and keeps the transcript in chat history. Lava does not save the audio. Telegram retains the original. Type slash commands or tap an approval button. Each guest transcription uses one shared model call.

- Say `Remember flights: I prefer direct flights.` Use the same label to update a note. Use `/memory` to list notes and `Forget flights` to remove one.
- Ask for a to-do or reminder in plain language. Use `/alarms` to list reminders and `/cancel` with the alarm ID to cancel one. Scheduled AI work is available to the linked owner.
- Ask Lava to search, read a page, navigate a website, or prepare a form. Review the destination, values, and terms before tapping Confirm or sending the exact approval command. If the result is uncertain, check the site before retrying.
- Use `/export confirm` to receive the conversation, notes, to-dos, and alarms as JSON. Use `/erase` and the confirmation it returns to erase Lava data and close the browser. Telegram retains its own history.

## Personal dashboard

Send `/panel` in a private Telegram chat. The Mini App verifies signed Telegram launch data. Reopen it if authorization expires. Use the dashboard to edit memories, disable automatic preference capture, set the time zone for new schedules (default Europe/Paris), configure quiet notifications and enable the morning briefing.

Try “Je préfère le train. Il faut que je pense à appeler le dentiste demain à 9 heures.” Check saved notes and alarms in the dashboard. For recurring checks, try “Surveille https://example.com tous les jours à 9 h et préviens-moi si la page change.” Use `/missions` to pause, resume or stop checks. Public pages must work without sign-in or query parameters. Checks consume shared guest quotas. A price alert requires one unambiguous price.

The optional vault encrypts logins locally using AES-GCM with a key derived from your passphrase. Only ciphertext and associated metadata go to account storage. Keep the passphrase safe. Lava cannot recover it or sign in automatically. Copy credentials only on a trusted device and clear the clipboard after use. Never send secrets via chat. Enter payment details directly on the merchant site. The vault is excluded from chat exports.

## Browser takeover

Ask Lava to open the site or send `/browser open https://example.com` for a direct status and field count from Chromium. To take control, send `/browser`. Open the one-time link within two minutes and select **Take over browser**. Lava opens Cloudflare Live View. Enter credentials only on the destination site in Live View. Close the tab afterward and send `/browser resume` in Telegram. Use `/browser close` to end the session.

There is no web chat or Telegram Login registration. The link grants access to the current browser session, so keep it private. Browser sessions expire after eight minutes idle or 15 minutes total.

## Deployment

The gateway is `personal-agent`; `panama-public` is reachable only through its service binding. Keep these Worker and Durable Object names when upgrading an existing deployment.

1. Create a bot with [@BotFather](https://t.me/BotFather) and store its token in Cloudflare Secrets Store with the Workers scope. In both Wrangler configs, set `TELEGRAM_BOT_USERNAME` (without `@`) and the `secret_name` to match your bot and store entry. Configure the gateway’s `ACCESS_TEAM_DOMAIN`, `ACCESS_AUDIENCE`, `OWNER_EMAIL`, and a randomly generated `TELEGRAM_WEBHOOK_SECRET` as Worker secrets.
2. Run `pnpm turbo run check-types test build deploy:check --filter=personal-agent`. To build for deployment, set `LAVA_BROWSER_CONTROL_ORIGIN` to the gateway’s HTTPS origin, `LAVA_TELEGRAM_WEBHOOK_ORIGIN` to a separate HTTPS custom domain, and `LAVA_TELEGRAM_STORE_ID` to your Secrets Store ID. Run `pnpm --filter=personal-agent run build:public` and `pnpm --filter=personal-agent run build` with those variables.
3. Deploy the guest Worker from `.cloudflare/public-build/personal_agent/wrangler.json` before the gateway from `dist/personal_agent/wrangler.json`. Record both active versions before upgrading. Keep the guest Worker off public routes, including `workers.dev` and preview URLs.
4. Protect the gateway with Access and an owner-only Allow policy. Add exact public overrides for `/`, `/browser-control`, and `/api/telegram/webhook`. Configure the webhook via owner pairing on a new installation; when switching an already paired deployment to a new bot, register the webhook with Telegram’s `setWebhook` using the new Worker signing secret. Retire the old webhook after cutover.
5. Verify that the root redirects to Telegram, owner pairing requires Access, and an unsigned webhook returns `403`. Use two Telegram accounts with synthetic data to verify conversation isolation, form approval, one-time browser takeover, export, and erasure during active work.

For owner pairing or recovery, `/api/telegram` remains an Access-protected management endpoint. POST on the gateway origin to start pairing, then open the returned Telegram link within five minutes. DELETE disconnects. Keep access limited to the existing owner and preserve the Access audience and subject.

Guest limits are 40 messages and 10 additional privacy commands per account per UTC day. Guests share 100 model calls, 10 research requests, and 10 new browser sessions per UTC day.
