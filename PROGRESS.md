# Progress

Last updated 2026-12-18. The design and its reasons are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Done

| Part | State |
|---|---|
| Agent loop, storage, encrypted API keys | Built and tested |
| Claude, OpenAI and Chat Completions formats | Built. Each ran a real tool task with a small open model |
| Claude Code, Codex, Grok Build and Antigravity over ACP, for the main chat and for tasks | Built. All four install and start their sign-in on a live server. Claude Code and Codex also ran tasks there |
| Plan usage: used, left and reset times | Built. Tested with stand-ins only. Claude's is read from Anthropic directly |
| Automatic choice of model, and moving on when a plan runs out | Built and tested |
| Permission modes and one approval queue | Built and tested |
| No step or time limit, background work, loop detection, optional limits | Built and tested |
| Memory, schedules, shell, MCP servers | Built and tested |
| Web app, dark (blue-black) and light (red on white), its own typeface, a start page that reports | Built. Checked in Chromium at desktop and phone sizes, with every text at WCAG AA contrast or better |
| Web search and reading, one mailbox, skills, alerts from the bot | Built and tested. Each ran on a live server with a local model |
| Add-ons: browser, Alpaca trading, Stripe, GitHub | Built. Browser and trading ran on a live server. Stripe and GitHub only as configuration |
| Sign-in with the access token and a code from an authenticator app, recovery codes, slower guessing | Built and tested |
| Alerts by email, webhook and text message | Built and tested. Text messages with a stand-in for Twilio only |
| One-line installer, setup questions, Caddy with HTTPS, rollback | Built. Run on Ubuntu 26.04 |
| Firewall, kernel network settings and automatic security updates from the installer | Built. Run on Ubuntu 26.04 |
| Routines started by a schedule, a changed page, new mail or a webhook | Built and tested. Webhook keys as a bearer token, `?key=` and a GitHub signature |
| Files and pictures in a chat, and downloads of what the bot makes | Built and tested. Checked in Chromium |
| Secrets the bot uses without seeing them | Built and tested |
| One browser that keeps its logins, a live view, take over and hand back | Built and tested against real Chromium in the production image. Checked in the app at desktop and phone size |
| Apps that need a sign-in: Linear, Notion, Sentry, Vercel, Supabase, or any by address | Built. Tested against a stand-in sign-in server only |
| Telegram: chat, pictures, files, voice notes, cards with buttons, alerts | Built. Tested against a stand-in for Telegram's API only |
| Voice in the app | Built. Tested with a stand-in speech service and Chromium's fake microphone |
| Rules in the user's own words for Approve for me | Built. Tested with a scripted reviewer only |

80 tests run in the container with the same privileges as production. One drives the real Chromium in the image.

## Checked on a live server

The latest release, installed over the previous one with the one-line installer on Ubuntu 26.04:

- The update kept the data, the token and two-step sign-in, and the service came back healthy with no errors in its log.
- In a container from the image it built, with production's privileges, all 80 tests passed and none were skipped. That includes the real browser: a login that survives a restart, typing into a page, the bot reading the page through the add-on, and the bot turned away while the user holds the browser.
- Over public HTTPS, the browser's live view and speech to text refused a visitor who was not signed in. A forged sign-in return from an app got the "Not connected" page.
- Not checked live: anything that needs a model, since none was reachable for this run, and anything behind the owner's own sign-in.

With a local open model (Qwen4 35B-A3B, reached through an SSH tunnel) driving a throwaway instance built from the image the installer builds:

- **Tools.** It searched the web without a key and read a page as Markdown. It loaded a shipped skill and saved one of its own, which the settings page then listed. `notify_user` reached a webhook.
- **Email**, against a mail server in the same network. It listed the inbox, read the one message and named the sender and the offer. Its reply arrived in the sender's inbox, threaded to the original, and it marked the original read.
- **Browser.** Chromium ran inside the read-only container as the MCP user. It opened a page and read its text and link.
- **Trading.** `uvx` fetched Alpaca's server, which offered 72 tools. A made-up key failed with 401, and the bot said so.
- **Refusals.** `web_fetch` refused the server's own address. The mail settings refused a self-signed certificate.
- Found and fixed: some sites, Read the Docs and Reddit among them, turn away Node's HTTP client whatever it calls itself, while curl gets through. The error now points the bot to the browser or the shell. Bing's page answers `site:` searches with unrelated results, so the tool asks for plain words.
- An earlier run covered the rest:
  - The main chat answered in under a second.
  - Allow ran a command as the agent user, and Deny ran nothing.
  - A question card took an answer. Full access asked nothing, and "Approve for me" let a harmless command through.
  - It made two tool calls in one turn and saved a memory.
  - A 20-second background job woke the chat 24 seconds later.
  - With the model stopped and started again, the chat went on by itself, though up to a minute late because of the retry wait.
- The page no longer scrolls as a whole in a long chat. Only the conversation does, and the message box stays in place.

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
- **Stripe and GitHub add-ons, a Brave Search key, and real Alpaca keys.** Their configuration is tested, not a live call.
- **Grok Build and Antigravity beyond the sign-in.** They refuse to open a conversation before it.
- **Real Claude, GPT, Grok or Gemini models through an API key.**
- **Debian, and Ubuntu 24.04.** Their Podman versions accept the service files. No full install was run, so Caddy on its own network (pasta) has run only with Podman 5.
- **Safari and real phones.**
- **Telegram's real API, real sign-ins to Linear, Notion, Sentry, Vercel or Supabase, and a real speech service.** Each was tested against a stand-in that follows the published protocol.
- **Whether a real model follows the rules for Approve for me.** The test checks that the rules reach the reviewer, with a scripted reply.

## Next

The general-purpose platform comes first. Work on making money waits until it is solid.

1. Sign in to each plan once, and check the usage display against the vendor's own.
2. Several bots, each with its own persona, memory, tools and permissions, that can hand work to one another.
3. Close the browser's DevTools port to the bot's shell, for example with a pipe in place of a port.
4. Workflows that the bot records once and Vantage replays without a model, for chores that do not change.
5. Slack and Discord as chat surfaces, the way Telegram works now. Spoken replies.
6. Passkeys, as a second way to sign in.
7. A smaller image: Chromium makes it 1.3 GB instead of 0.5 GB.
