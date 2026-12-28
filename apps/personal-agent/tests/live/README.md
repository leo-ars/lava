# Lava conversation checks

Run the deterministic scheduling, storage, privacy and mail tests with `pnpm test` in this app. The live suite adds 37 synthetic conversations (50 user turns) and two checks of scheduling and scoped reading against Workers AI using the public agent configuration. Model calls consume Cloudflare quota. The test uses isolated Durable Objects. It never needs a Telegram token.

## Where the scenarios come from

These are adaptations of public examples and advertised workflows, with invented names, amounts, locations and URLs. They measure Lava's behavior. They do not establish competitor accuracy or cover external accounts.

| Public example                                                                                                                                             | Checks in this repo                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [Twin ideas](https://twin.so/ideas/) includes shopping comparisons, trips and meal plans                                                                   | Compare totals, respect a trip budget, combine a shopping list and handle a price threshold follow-up               |
| [Instinct](https://instinct.com/) describes changing dentist appointments, bills, flights and reservations                                                 | Move a reminder with a pronoun, keep local time, watch for DELAYED and prepare a quote request                      |
| [Muse](https://muse.ai/) describes shopping, personalization and pre-send approval                                                                         | Recall travel preferences, change a threshold and require explicit approval for external delivery in the mail tests |
| [Kin](https://mykin.ai/) describes remembering context and checking on goals                                                                               | Correct a city, respect a declined memory and schedule check-ins                                                    |
| [ChatGPT scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt) describes one-time tasks, repeats and change monitoring | Daily briefings, weekday searches, monthly bills, delayed package or flight style page watches                      |

[Dot's publisher](https://new.computer/) announced a shutdown. No live Dot comparison is implied. A page watch here checks the stored URL and condition. Mission tests exercise the actual comparison and rescheduling logic with fixtures. Receipt text is simulated after extraction. No bank, Gmail, booking, or purchase is connected.

## Rerun on Cloudflare

1. Run `pnpm eval:build`. It prints a new isolated name and writes `.cloudflare/lava-eval/personal_agent/wrangler.json` containing AI, fresh SQLite namespaces and a same-name queue consumer. Never substitute either production config.
2. Create a temporary Queue with that name. Deploy only the isolated config. Keep HTTP routes and workers.dev disabled. Send nine JSON messages to this Queue, one for each integer from 0 through 8 in the field `batch`, e.g. `{"batch":0}`.
3. In Workers Logs collect one EVAL record for each batch. Results contain case ID, verdict and counts of notes, upcoming alarms, routines and unscheduled work. Require 45 passing turns across batches 0–5 plus five in batch 7, two passing verdicts in batch 6 and three in batch 8. A failed check, missing batch or timeout needs investigation. The live suite is separate from CI because model output varies.
4. Remove the temporary Worker, its isolated storage and the temporary queue after checking the verdicts.

Each clear turn gets one submission and no retries for quality. A reminder with no time must leave state untouched and ask for timing. The next turn supplies only the missing time. A question mark flags possible friction except on that clarification and inside an email draft, where optional follow-up offers are checked separately. Text checks are proxies for useful answers and cannot grade every factual claim. No prompts, replies or private identifiers go into the test logs.

The build injects a fixed public result into the new goal runner only. Batch 6 sends the same objective concurrently, waits nine seconds and verifies three completed branches, one deduplicated item, its price and a future wake on the real Agents scheduler. A read-only follow-up must retrieve the fixture price without creating more work. Batch 7 switches from an old ferry form to a trip and a housing search, then checks both a generic progress request and an explicit correction. The probe exercises Flue, SQLite and alarms without sending Telegram messages. Provider ranking, real stock, payment, browser checkout and third-party delivery are outside this test.

## Vault checks

Run `CHROMIUM_PATH=/usr/bin/chromium pnpm test:vault` from the app with a local Chromium executable. The mobile browser test intercepts all requests. It exercises encryption, wrong phrases, old entries, tenant binding, site confirmation, card validation, masking, locking on page exit and deletion using synthetic data. No Telegram account or merchant is involved.

Batch 8 runs separately on the isolated Worker and checks Durable Object isolation, export exclusion, entry deletion and conversation erasure using an opaque fixture. It does not need a model call.
