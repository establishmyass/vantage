# Progress

Last updated 2026-12-22. The design and its reasons are in [ARCHITECTURE.md](ARCHITECTURE.md).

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
| Web app, near-black or white, its own typeface, a face for each bot that shows its state, a start page that reports | Built. Checked in Chromium at desktop and phone sizes in both themes, with every text at WCAG AA contrast or better |
| Web search and reading, one mailbox, skills, alerts from the bot | Built and tested. Each ran on a live server with a local model |
| Add-ons: browser, Alpaca trading, Stripe, GitHub | Built. Browser and trading ran on a live server. Stripe and GitHub only as configuration |
| Sign-in with the access token and a code from an authenticator app, recovery codes, slower guessing | Built and tested |
| Each MCP server as a user of its own, so none reads another's keys | Built and tested, with the real browser add-on in the production image |
| Alerts by email, webhook and text message | Built and tested. Text messages with a stand-in for Twilio only |
| One-line installer, setup questions, Caddy with HTTPS, rollback | Built. Run on Ubuntu 26.04 |
| Firewall, kernel network settings and automatic security updates from the installer | Built. Run on Ubuntu 26.04 |
| Routines started by a schedule, a changed page, new mail or a webhook | Built and tested. Webhook keys as a bearer token, `?key=` and a GitHub signature |
| Files and pictures in a chat, and downloads of what the bot makes | Built and tested. Checked in Chromium |
| Secrets the bot uses without seeing them | Built and tested |
| One browser that keeps its logins, a live view, take over and hand back. It opens no port and runs as a user of its own, so neither the bot's shell nor an MCP server can reach it except through the add-on | Built and tested against real Chromium in the production image. Checked in the app at desktop and phone size |
| The bot signs in by itself: saved passwords, codes from an authenticator key, and reCAPTCHA v2, v3 and Turnstile through 2Captcha, CapSolver or Anti-Captcha | Built. Tested against real Chromium with stand-in CAPTCHA pages and a stand-in solving service |
| Apps that need a sign-in: Linear, Notion, Sentry, Vercel, Supabase, or any by address, also those that want a client registered by hand | Built. Tested against stand-in sign-in servers only |
| Telegram, Slack and Discord: chat, pictures, files, voice, cards with buttons, alerts | Built. Tested against stand-ins for each app's API only |
| Voice in the app, and replies read aloud in the app and in the chat apps | Built. Tested with a stand-in speech service and Chromium's fake microphone |
| Rules in the user's own words for Approve for me | Built. Tested with a scripted reviewer only |
| Workflows: a chore saved once runs again step by step without a model | Built. Tested with a scripted model only |
| Several bots, each with its own character, model, permissions, tools and memory, that hand work to each other | Built. Tested with scripted models only |
| Passkeys as a second way to sign in | Built. Tested with a software authenticator and Chromium's virtual one |
| Sight of the shared browser: pictures, and mouse and keyboard tied to the picture they were decided on | Built. Tested against real Chromium in the production image, and live with a real model |
| Goals: done only when tool results prove every requirement and a separate reviewer agrees | Built and tested, and live with a real model |
| Two-step sign-in can be turned off, and on again, by a command on the server | Built and tested |

156 tests run in a container with the same privileges as production, with the real Chromium.

## Checked with a real model

On 2026-12-22, on a live server through the web app, with `deepseek-flash`:

- **By sight.** It filled in and sent a public form, also after the browser was taken from it halfway and handed back. It found a train on a rail company's own site.
- **Goals.** Work done by sight passed. A goal with an impossible part ended as not done, with 2 of 4 requirements met.
- **Files, routines, memory, Stop.** It added up an uploaded table, named the faults planted in it, and gave a file to download. A routine ran once at its time. A preference from one chat was used in another. Stop worked while it was thinking.

Found this way and fixed:

- The reviewer could not see pictures or the answer, so it refused correct work.
- The bot could soften an impossible requirement, and the goal then counted as done.
- Bing's page gave the server unrelated results. Search now reads DuckDuckGo's.
- On a page that needs JavaScript, the bot took the site's scripts apart and used a key it found there. It now opens the page in the browser. The same kind of question went from 69 tool calls to 20, one run each.
- The bot turned "use the browser for this, not curl" into a lasting rule about the user. In three such situations, ten runs each, the old rules saved a false preference in 18 of 30 runs and the new ones in none. Real preferences were saved every time with both.

## Checked on a live server

The release of 2026-12-22, installed with the one-line installer on a fresh Ubuntu 26.04:

- It built and started in about three minutes, healthy, with a certificate, and with no warning or error in its log.
- With two-step sign-in off, the page asked for the access token alone. A wrong token was refused. Chats, bots, settings, secrets, pictures, the live view and the event stream all refused a visitor who was not signed in, and an unknown webhook got 404.
- Signed in, the app answered. Its Chromium started inside the read-only container as a user of its own, opened a page after taking control, and showed it in the live view. After signing out, the same login was refused.
- Not checked live: goals and what the bot does with a picture, since both need a model.

The release before it, installed over an older one:

- The update kept the settings and two-step sign-in. The persona picked at setup became the first bot.
- Over public HTTPS, speech in both directions, passkeys, workflows and the CAPTCHA settings refused a visitor who was not signed in. Passkey sign-in offered the site's own name as the one its passkeys belong to.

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
- **The real APIs of Telegram, Slack and Discord, real sign-ins to Linear, Notion, Sentry, Vercel or Supabase, a real speech service, and a real CAPTCHA service.** Each was tested against a stand-in that follows the published protocol. A real CAPTCHA on a real site was never solved.
- **Passkeys on a real phone or security key.** Only a software authenticator and Chromium's virtual one were used.
- **Some of what a real model has to decide.** Whether one follows the rules for Approve for me, saves a useful workflow, or hands work to another bot well is untested. The tests check the plumbing with scripted models. Only one model, `deepseek-flash`, has been tried on the rest.
- **Pictures with the vendors' own services.** The formats were checked against stand-ins only.

## Known limits

- **Search without a key is not dependable.** After a burst of test searches, DuckDuckGo turned the live server away for at least an hour, and no search by the bot has succeeded there since the change. Requests at a slow pace worked before that. A Brave Search key avoids it.
- **An alert that a page opens by itself, some time after an action.** Without the browser add-on, the bot cannot see or clear it, and the live view stands still. Take control and open another address. With the add-on on, the bot clears it.
- **Sight compares the row of a target, not the whole page.** See Sight in ARCHITECTURE.md.

## Next

The general-purpose platform comes first. Work on making money waits until it is solid.

1. Run the model-driven parts against a real model: sight, goals, rules, workflows, bots asking bots, and CAPTCHAs.
2. Sign in to each plan once, and check the usage display against the vendor's own.

Not planned: a smaller image that fetches Chromium on first use. The browser is part of the core, so nearly every install would fetch it anyway, and a download at first use is one more way for it to fail.
