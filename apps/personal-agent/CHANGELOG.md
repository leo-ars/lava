# personal-agent

## 0.1.0

### Minor Changes

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Open the existing `Panama` Telegram bot with separate conversations for other accounts

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Connect Telegram to the private Panama thread for chat, reminders, and scheduled tasks

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - **Breaking:** Require explicit chat commands for public research and alarms

  Use `/search`, `/read`, `/remind`, or `/task`. JSON export now uses version 2 with visible messages, notes, and alarms.

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Schedule work and manage to-dos directly in `Panama` chat

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Add `personal-agent` with a private, persistent chat thread built with Kumo UI

  Assistant replies render Markdown and explain that Gmail is not connected.

  The chat uses blue outgoing bubbles, a compact send arrow, and one menu for conversation actions. The mobile chat stays at a fixed scale while typing and scrolling.

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Control private browser handoff with `/browser` in the linked Telegram chat

- [#1](https://github.com/leo-ars/lava/pull/1) [`99cdae0`](https://github.com/leo-ars/lava/commit/99cdae0939ad8d208e47e1fae1a2911a25b4c645) Thanks [@leo-ars](https://github.com/leo-ars)! - Enable `Workers Logs` and `Workers Issues` for both Lava Workers

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Switch the `personal-agent` chat model to DeepSeek V4.1 Flash 1214

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Save, recall, and forget preferences in the `personal-agent` chat

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Read public pages and report production failures in `personal-agent`

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Search and read public web pages from `Panama` chat, including the public Telegram bot

  Public Telegram chats share a limit of 10 web requests per UTC day. The private assistant can also schedule research.

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Prepare booking and contact forms for approval in private Lava chat

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Review saved memory and schedule reminders or chat tasks in `personal-agent`

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Use `Browser control` to sign in and approve actions in a private Chromium session

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Search the public web with Exa from `personal-agent` chat

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Rename the assistant to Lava

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Set one-time alarms from the `personal-agent` chat

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - **Breaking:** Move Lava chat to Telegram and keep a temporary browser takeover link

### Patch Changes

- [#1](https://github.com/leo-ars/lava/pull/1) [`99cdae0`](https://github.com/leo-ars/lava/commit/99cdae0939ad8d208e47e1fae1a2911a25b4c645) Thanks [@leo-ars](https://github.com/leo-ars)! - Restore `Telegram` replies and explain when the shared guest AI limit resets

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Update dependencies to address security advisories.

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Restore `Telegram` replies after AI requests failed before reaching the model

- [#1](https://github.com/leo-ars/lava/pull/1) [`99cdae0`](https://github.com/leo-ars/lava/commit/99cdae0939ad8d208e47e1fae1a2911a25b4c645) Thanks [@leo-ars](https://github.com/leo-ars)! - Introduce Lava with plain-text `Telegram` replies and prompts to try

  Remove Markdown bold markers from assistant replies before sending them to Telegram.

- [`bdbee8d`](https://github.com/leo-ars/lava/commit/bdbee8dc29d951717b49ef5c38508648cb20c9af) Thanks [@leo-ars](https://github.com/leo-ars)! - Update `hono` to patch request routing and validation advisories
