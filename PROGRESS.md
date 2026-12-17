# Progress

Last updated 2026-12-17. The design and its reasons are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Done

| Part | State |
|---|---|
| Agent loop, storage, encrypted API keys | Built and tested |
| Claude, OpenAI and Chat Completions formats | Built. Each ran a real tool task with a small open model |
| Claude Code, Codex, Grok Build and Antigravity over ACP, for the main chat and for tasks | Built. All four install and start their sign-in on a live server. Claude Code and Codex also ran tasks there |
| Plan usage with reset times | Built. Tested with stand-ins only |
| Automatic choice of model, and moving on when a plan runs out | Built and tested |
| Permission modes and one approval queue | Built and tested |
| No step or time limit, background work, loop detection, optional limits | Built and tested |
| Memory, schedules, shell, MCP servers | Built and tested |
| Web app | Built. Checked in Chromium at desktop and phone sizes |
| One-line installer, setup questions, Caddy with HTTPS, rollback | Built. Run on Ubuntu 26.04 |

53 tests run in the container with the same privileges as production.

## Checked on a live server

With the real Claude Code and Codex programs, over public HTTPS, and a scripted model in place of the vendors' own:

- Both ask through Vantage's queue. Allow and Deny reach them.
- Both use Vantage's tools. A question they ask stays open past their own one-minute limit, and the late answer reaches them.
- A task given to Claude Code by another model asks in the same queue.
- "Approve for me" let a harmless command through and stopped a destructive one.
- "Auto" gave a coding task to Claude Code.
- A slow command went to the background and woke the chat when it ended.
- The server was killed while two questions were open. Both came back. With the model still down, the chat waited, showed why, and went on once it was up.
- A first install on a server without Vantage took under three minutes, questions included.
- A release that cannot start was replaced by the previous one within 40 seconds.

Earlier, with the first version: a server reboot, a frozen process, and a backup with restore.

## Not verified

- **A signed-in subscription.** No vendor account was available. So real plan usage, real used-up limits, and the quality of the automatic choice have never been seen live.
- **Grok Build and Antigravity beyond the sign-in.** They refuse to open a conversation before it.
- **Real Claude, GPT, Grok or Gemini models through an API key.**
- **Debian, and Ubuntu 24.04.** Their Podman versions accept the service files. No full install was run.
- **Safari and real phones.**

## Next

1. Sign in to each plan once, and check the usage display against the vendor's own.
2. A notification when a question is waiting and the app is closed.
3. Browser automation and email, as MCP servers.
4. Trading only with an approval step for real orders.
