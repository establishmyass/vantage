# Progress

Last updated 2026-12-17. The design and its reasons are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Done

| Part | State |
|---|---|
| Agent loop, storage, encrypted API keys | Built and tested |
| Claude, OpenAI and Chat Completions formats | Built. Each ran a real tool task with a small open model |
| Claude Code, Codex, Grok Build and Antigravity over ACP, for the main chat and for tasks | Built. All four install and start their sign-in on a live server. Claude Code and Codex also ran tasks there |
| Plan usage with reset times | Built. Tested with stand-ins only. Claude's is now read from Anthropic directly |
| Automatic choice of model, and moving on when a plan runs out | Built and tested |
| Permission modes and one approval queue | Built and tested |
| No step or time limit, background work, loop detection, optional limits | Built and tested |
| Memory, schedules, shell, MCP servers | Built and tested |
| Web app, dark (blue-black) and light (red on white) | Built. Checked in Chromium at desktop and phone sizes, with every text at WCAG AA contrast or better |
| Sign-in with the access token and a code from an authenticator app, recovery codes, slower guessing | Built and tested |
| Alerts by email, webhook and text message | Built and tested. Text messages with a stand-in for Twilio only |
| One-line installer, setup questions, Caddy with HTTPS, rollback | Built. Run on Ubuntu 26.04 |
| Firewall, kernel network settings and automatic security updates from the installer | Built. Run on Ubuntu 26.04 |

56 tests run in the container with the same privileges as production.

## Checked on a live server

The installer, run again as an update in a real terminal:

- It turned on the firewall with SSH, HTTP and HTTPS only, and listed the one older rule it kept. From outside, only ports 22, 80 and 443 answered.
- It showed the access token, a QR code, the key and ten recovery codes, then asked for a code to check the app was set up.
- A second run showed the token and the number of recovery codes left, and no secrets.

Then over public HTTPS:

- The token alone, or with a wrong code, was turned away. With a code it got in, and the cookie was Secure, HttpOnly and SameSite=Strict. A recovery code worked once.
- After five misses from one address, that address had to wait. A made-up `X-Forwarded-For` header did not get around it.
- The token with a wrong code sent a security alert with the real public address of the browser.
- A question, an error and a refusal each sent an alert by webhook and by email (to a mail server on the same machine), with a link to the chat.
- Both themes, at desktop and phone size.

Before that, with the real Claude Code and Codex programs, over public HTTPS, and a scripted model in place of the vendors' own:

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

- **A signed-in subscription.** No vendor account was available. So real plan usage, real used-up limits, and the quality of the automatic choice have never been seen live. Claude's usage was read from a recorded answer only.
- **A real mail provider and a real Twilio account.**
- **Grok Build and Antigravity beyond the sign-in.** They refuse to open a conversation before it.
- **Real Claude, GPT, Grok or Gemini models through an API key.**
- **Debian, and Ubuntu 24.04.** Their Podman versions accept the service files. No full install was run, so Caddy on its own network (pasta) has run only with Podman 5.
- **Safari and real phones.**

## Next

1. Sign in to each plan once, and check the usage display against the vendor's own.
2. Passkeys, as a second way to sign in.
3. Browser automation and email, as MCP servers.
4. Trading only with an approval step for real orders.
