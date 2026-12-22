# Architecture

Vantage is one Node process in one rootless container, with one SQLite file. It runs an agent loop around the clock and serves the web app you talk to it through. A second container, Caddy, puts it on the internet over HTTPS.

```
browser ── Caddy ── server.ts ── agent.ts ──┬── providers/ ── model APIs
                                    │       └── agents.ts ─── Claude Code, Codex, Grok Build, Antigravity
                                    │                              │ their actions          │ Vantage's tools
                                    ├── permissions.ts ◄───────────┘                        ▼
                                    │        ▲                                          bridge.ts
                                    │        └── plugins.ts ── control, memory, schedule, shell, delegate, mcp, your own
                                    ├── tasks.ts (work in the background)
                                    ├── notify.ts ── email, webhook, text message
                                    ├── surface.ts ── Telegram, Slack, Discord
                                    └── store.ts (SQLite)        sandbox.ts: every tool and agent runs as another user
```

## Stack

| Choice | Why | What was passed over |
|---|---|---|
| Node 26 LTS, TypeScript run directly | The model vendors and MCP ship first-class TypeScript SDKs. Node strips types itself, so there is no build step, and a plugin is one `.ts` file. | Python: equal SDKs, but the web app would need a second language. Go and Rust: no runtime plugins without extra machinery. |
| SQLite through `node:sqlite` | One file, transactions, full-text search, no server to run. The loop's crash safety rests on those transactions. | Postgres: a second service for a single user. |
| `node:http`, server-sent events | About 20 routes and one stream per page. | Express, Fastify, a WebSocket library: nothing here needs them. The browser add-on speaks DevTools over a WebSocket, and `websocket.ts` serves it in one small module. |
| Web app in plain ES modules | No bundler and no framework. `marked` and `dompurify` render model output safely. | React, Next.js: a build chain for one screen. |
| Own agent loop | Crash recovery, frozen prefixes and several vendors in one history need control over every step. It stays small enough to read in one sitting. | LangChain, Vercel AI SDK, vendor agent SDKs: each hides the history this design has to own. |
| [Agent Client Protocol](https://agentclientprotocol.com) for subscriptions | One protocol drives all four vendors' agents, and its permission requests are what lets them share one approval queue. | Headless modes: each has its own flags and output, and no way to ask. |
| Caddy | Gets and renews certificates with no setup. | nginx with certbot: two programs and a timer. |
| `nodemailer` for email, `uqr` for the QR code | Neither has dependencies of its own. | Writing SMTP by hand: TLS upgrades and odd servers are where mail breaks. |
| Codes from an authenticator app (TOTP) | Works offline with any authenticator and any password manager, in about 40 lines. | Passkeys alone: they need a name rather than an IP address and a browser for the first one, which the setup in a terminal does not have. |
| Passkeys (WebAuthn) without a library | With attestation "none" the browser hands over the public key itself, so checking a sign-in is byte slicing and `node:crypto`, with no CBOR. | SimpleWebAuthn: a dependency for about 100 lines. Attestation: it proves the maker of the device, which a single owner does not need. |
| Vendor SDKs (`@anthropic-ai/sdk`, `openai`) | Streaming and errors are theirs to keep correct. Their retries are off, because the loop does its own. | LiteLLM or another gateway: one more service that would hold every key. |
| Rootless Podman with Quadlet | systemd starts, restarts and health-checks the container like any service. | Docker: a root daemon. |

## Modules

| File | Job |
|---|---|
| `src/agent.ts` | The loop: send the history, run the tools the model asks for, append, repeat. Also waiting out problems, resuming, summarising, and choosing models. |
| `src/agents.ts` | Installs, signs in and drives the vendors' agents, and reads their plan usage. |
| `src/permissions.ts` | Decides whether an action may run, and holds the queue of questions for the user. |
| `src/tasks.ts` | Background work: starts it, shows it, and wakes the chat when it ends. |
| `src/repeats.ts` | Notices a run going in circles. |
| `src/bridge.ts` | Lends Vantage's own tools to an agent, as an MCP server for one conversation. |
| `src/store.ts` | The database. Every other module goes through it. |
| `src/vault.ts` | Encrypts credentials (AES-256-GCM). The key lives in a Podman secret, outside the database. |
| `src/providers/` | One translator per wire format, and the ChatGPT sign-in. |
| `src/plugins.ts` | The plugin interface, loading, and checking of tool input. |
| `src/plugins/` | Built-in plugins. They use the same interface as installed ones. |
| `src/sandbox.ts` | Starts every child process as an unprivileged user, and kills the whole group when it is stopped. |
| `src/server.ts` | Sign-in, the JSON API, the event stream, static files. |
| `src/security.ts` | Codes from the authenticator app, recovery codes, and slowing down guessing. |
| `src/passkeys.ts` | Passkeys: one-time challenges, adding one, and checking a sign-in with it. |
| `src/notify.ts` | Alerts by email, webhook and text message, and the bot's own `notify_user`. |
| `src/addons.ts` | Ready-made MCP servers (browser, Linear, Notion, Sentry, Vercel, Supabase, trading, payments, GitHub), set up with a form. |
| `src/browser.ts` | The one Chromium: starts it, streams its screen, passes the user's input, decides who holds it, and lets the browser add-on in. |
| `src/screen.ts` | The bot's sight of that browser, and mouse and keyboard tied to what it saw. |
| `src/keys.ts` | Turns text and key names into the key events Chromium expects. |
| `src/png.ts` | Reads and writes PNG pictures, enlarges a part, and finds what differs between two. |
| `src/pictures.ts` | Which pictures from tools a model can be shown, and how many fit in a chat. |
| `src/websocket.ts` | The server end of a WebSocket, small enough to read, for local programs that speak one. |
| `src/captcha.ts` | CAPTCHAs on the browser's page, answered by 2Captcha, CapSolver or Anti-Captcha. |
| `src/surface.ts` | What every chat app shares: one chat and `/new`, typing, replies and files, cards with buttons, pairing, alerts. |
| `src/telegram.ts` | Telegram's side of that, over its Bot API and long polling. |
| `src/slack.ts` | Slack's side of that, over Socket Mode and the Web API. |
| `src/discord.ts` | Discord's side of that, over the Gateway and REST. |
| `src/voice.ts` | Speech to text and back through any service with OpenAI's audio API, and the sound of the last 200 replies read aloud. |
| `src/files.ts` | Uploads into the workspace and downloads from it, as the agent's user. |
| `src/secrets.ts` | Passwords and keys the bot uses by name, filled in as a tool runs and masked in what comes back. Also the current code of an authenticator key. |
| `skills/` | Skills that ship with Vantage, in the Agent Skills format. |
| `src/persona.ts` | The system prompt: a bot's character (Amadeus or a blank slate), the other bots, the working principles, then its standing instructions. |
| `src/setup.ts` | The setup questions in the terminal, then the access token and two-step sign-in. |
| `install.sh`, `deploy/` | Installing, updating and rolling back. |
| `web/` | The app. It installs to a phone's home screen. |
| `web/faces.js` | The bots' faces, drawn from each bot's id, so nothing is stored or uploaded. |

## Models

Three wire formats cover the field. Adding a vendor that speaks one of them takes an address and a key.

| Format | Used for |
|---|---|
| Anthropic Messages | Claude |
| OpenAI Responses | OpenAI, xAI, ChatGPT plans |
| Chat Completions | Gemini, OpenRouter, and local servers such as llama.cpp, vLLM and Ollama |

### Subscription plans

Claude Code, Codex, Grok Build and Antigravity run as their vendors ship them, signed in by you through the vendor's own sign-in. Vantage talks to them over the Agent Client Protocol. The one token it reads is Claude's, for plan usage. An agent can power a chat from start to finish, or take a task from another model. Checked in December 2026:

| Plan | What the vendor says |
|---|---|
| ChatGPT | OpenAI also has a [documented flow](https://developers.openai.com/siwc/token-sharing-open-source) for open-source and self-hosted clients, which Vantage offers as a direct connection without Codex. |
| Claude | Anthropic [does not let](https://code.claude.com/docs/en/legal-and-compliance) other products offer Claude.ai sign-in or hold its tokens. Signing in to the unmodified Claude Code program with your own plan is allowed, and that is what happens here. |
| Antigravity | Google bans reuse of its tokens in other tools, and has [suspended people for it](https://www.infoworld.com/article/4255695/). Its own program supports [other clients](https://antigravity.google/docs/cli/headless/). |
| Grok | xAI documents [use by other programs](https://docs.x.ai/build/cli/headless-scripting). No statement on products built around it was found. |

This reading covers your own plan on your own server. A product that serves other people should use API keys, or ask the vendor.

**Plan usage.** Codex reports it over the protocol, and Grok and Antigravity through their `usage` commands. Claude Code reports it over the protocol only once a conversation has run, so Vantage asks Anthropic directly, as [Orca](https://github.com/stablyai/orca) does: it reads the login Claude Code saved, as the agents' user and with `cat`, which cannot change it, and sends the access token to the usage page Claude Code itself uses (`api.anthropic.com/api/oauth/usage`). The token stays in memory for that one request. It is never stored, logged or refreshed. An expired one is not sent, and the meters come back once Claude Code renews it. That page is not a published API, and Anthropic's terms say other products may not hold Claude.ai tokens. So it may change without notice, and a product for other people should leave it out. The direct ChatGPT connection has no supported way to read usage, so the app links to OpenAI's page.

### Choosing a model

Nothing about which model is good at what is written in the code, because it would be out of date in weeks. On "Auto", the model used last sees the list of everything connected, with the descriptions the vendors give and how much of each plan is used up, and picks one for the first message. The bot can look at the same list later, hand its chat to another model, or give a part of the work to one with `delegate`. When a plan runs out, an "Auto" chat moves on to another model. A chat where you picked the model waits for the reset.

**Effort.** A provider's model list says which levels of thinking a model has. DeepSeek and Anthropic publish them. OpenAI does not, so its reasoning models are known by name. A chat keeps the level the user picked, or follows the setting, and the request gets the nearest one the model has. A model that lists none is not sent one, because a server that does not know the field may refuse the request.

## Permissions

| Mode | What happens |
|---|---|
| Ask before you go | Each action becomes a question in the queue. "Always in this chat" covers that one tool in that one chat. |
| Approve for me | A model sees your own words and the action, and nothing else. Only a clear yes goes ahead. A no, a doubt or an error goes to you. |
| Full access | Actions run. This is the default. |

A chat's own mode comes first, then its bot's, then the one under Settings, Permissions.

Every action passes through one function, `Permissions.allow`, whoever wants to take it: the main model, an agent that powers a chat, or one that was given a task. Agents always run in their own asking mode, whatever the mode of the chat, and Vantage answers for you. It only ever answers "once", so no agent collects standing permissions of its own.

Questions are stored. After a restart they are still there, and the action runs once you answer.

Two things do not ask. Tools marked `safe` only touch Vantage's own notes, schedules and questions. And each agent decides what counts as just looking: Claude Code and Codex read files and run harmless commands without a request.

`ask_user` lets the bot put a question in the queue in any mode, when a decision is yours.

**Rules for Approve for me.** The user can write up to 20 rules of each kind, in their own words: what may go ahead without asking, and what must always be asked first. The reviewer reads them before its own guidance. When both kinds fit an action, asking first wins. Rules steer a model, so they are advice it follows, not a lock.

**Guards.** A plugin can turn a tool call away before the permission check, with a reason the model reads. The browser uses one: while the user holds it, the bot's browser tools, sight included, are refused, and the bot hears when it comes back.

**Secrets.** A tool input names a secret as `{{secret:NAME}}`. The person approving the call sees the name. The value goes in only as the tool runs, and in the result the value, URL-encoded or in base64, turns back into the name. So the model never reads it, and neither does the reviewer. A secret that holds an authenticator key, in base32 or as an `otpauth://` address with its digits, period and algorithm, also works as `{{totp:NAME}}`: the current code goes in, and it is masked in results for five minutes, by which time it no longer works.

## Long runs

There is no limit on steps, time or tokens unless you set one. What usually ends a long run is treated as a fault in the harness:

| Problem | What happens |
|---|---|
| A slow command or tool | After a wait it moves to the background. The chat goes on, and is woken when the work ends. |
| Agents that give up on a slow tool after a minute | Vantage answers after 45 seconds that the work continues in the background. |
| The vendor is down, or limits the rate | Waited out, with up to five minutes between tries, for as long as it lasts. The chat shows the reason and a countdown. |
| A connection that goes silent | Dropped after 15 minutes, and each time with twice the patience. |
| A plan that is used up | Another model, or a wait until the reset. |
| A bot that stops before the job is done | It is reminded once of what its goal still needs. Described under When a job is done. |
| A model repeating itself | After the same calls with the same results three times it is told. After six, the run pauses and asks you. Repeats with something new in between do not count. |
| An agent that crashes | Started again in the same conversation. After five crashes in a row without progress, the chat stops with the reason. |
| Pictures that would outgrow a request | The chat is summarised at 80 pictures or 18 MB of them, however few tokens they are. |
| A model that cannot see | A request that fails with pictures and works without them shows it. From then on that model gets words in their place, in that chat. |
| A restart | Described under Crash safety. |

Limits you set pause the run and ask. They do not end it.

## When a job is done

A model that ends its turn has not shown that the job is done. So for work with several requirements or real consequences, the bot sets a goal: one sentence, and 1 to 12 requirements in the user's own terms. Each requirement is open, met or unmet, with the reason and the calls that prove it. The goal is open, done or dropped, and a chat has one open goal at a time. The app shows it above the message box. The idea comes from [NVIDIA NOCA](https://github.com/NVIDIA/NOCA), a computer-use agent. The code and the prompts here are Vantage's own.

`goal_check` has two steps. The bot cannot skip either, and only the second can make the goal done:

1. **Code checks the claim.** Every requirement is covered once. Every call named as proof is in this chat, was made after the goal was set, succeeded, and is not a goal tool. Otherwise the bot hears exactly what to correct, and no model is asked.
2. **A reviewer judges the proof.** It is a new conversation with the chat's model, without tools. It sees the user's words, the requirements, what the named calls returned, up to 12 of their pictures, and a list of everything done from the first of them on. So proof that a later action made out of date does not count. It also sees what the bot wrote to the user, which counts only for a requirement about the answer itself, such as "a table with the prices", and the facts in it still have to agree with the calls. It does not see the bot's own conclusion. What tools returned stands between tags with a random code and is marked as information, never instructions. Only a plain yes counts. If the reviewer fails or its answer cannot be read, nothing changes, and the bot is told that nothing was checked.

The reviewer also compares the requirements with the user's own words. What the bot left out, or weakened to something like "if possible", is added as a requirement that is not met, so a goal does not look done when part of the job was not. That happens once per goal, for up to three things, so a goal cannot grow with every check.

The bot names calls by number, counted from the chat's first call, without the goal tools. `goal_show` lists them. Ids would not work everywhere: an agent does not see the ids Vantage keeps, and some services use the same id twice.

A bot that ends its turn while the goal is open is reminded of what is left, and carries on. That waits until nothing is pending: no question, background task, other bot or message. It happens once, and again only after another requirement was met or the user wrote, so it cannot go on forever. After Stop there is no reminder until the user writes. The reminder and the record of it are saved together, so a restart neither repeats it nor loses it.

## Append-only history

Current Claude models sign their reasoning and tie it to the conversation that produced it. If an earlier message, the system prompt or the tool list changes, the API can refuse the request. Prompt caches break the same way on every vendor. So:

- The system prompt and tool list are frozen when a chat starts (`sessions.prefix`). New tools, new bots and changes to a bot show up in new chats. A tool taken from a bot stops at once all the same, because every call is checked against the bot's list.
- Anything that changes, such as the time or recalled memories, is added to the newest user message and then never touched.
- An agent keeps its own copy of a conversation. When a chat moves between an agent and another model, the newcomer gets the history as a transcript, with tool results marked as information.
- A vendor's own reply is kept byte for byte, and goes back only to the connection that produced it. After a switch, the new vendor gets the plain text and tool results.
- Pictures from tools stay in the history like everything else. Their bytes lie in a table of their own, so a long chat opens quickly, and the app loads a picture when its step is opened.
- When a chat nears its token limit, the model writes a summary and the next request starts a new window from it. The full transcript stays visible in the app.

## Crash safety

Each step is written to the database before the next one starts. A run that was cut off is marked as running, and the next boot picks it up. A call that was still waiting for your answer is asked again. Any other tool call that was open at that moment is answered with "interrupted by a restart", so the model decides whether to repeat it. Vantage never repeats one by itself, because it may have sent an email or placed an order. A run that is cut off more than three times without any progress is stopped, so a task that crashes the server cannot do so forever. Background work ends with the process, and the chat that started it is told.

## Memory

Memories are short notes of three kinds: `profile`, `fact` and `lesson`. Profile notes are about the user, so every bot shares them, and they go into every chat. Facts and lessons belong to the bot that saved them, and are found by full-text search on each message, at most once per chat. A bot cannot see, search or forget another bot's.

Memory grows in two ways. The model saves notes while it works. Five minutes after a chat goes quiet, its model also reads the chat again and saves, corrects or removes notes. That review does not see tool output, so a hostile web page cannot write itself into memory that way.

## Plugins

A plugin is a folder in `/data/plugins` (yours) or `/app/extensions` (part of an image built on top of this one) with an `index.ts` that default-exports `{ name, setup }`. `setup` receives the store, the models, the agent, the permissions, the background tasks, and functions to add tools, add background to messages, have a chat carry on when its turn ends (`onTurnEnd`), and run work on a timer. A plugin that fails to load is shown in Settings and does not stop the others.

Plugins run inside the kernel with full access. That is why the agent cannot write to that folder: it drafts a plugin in its workspace, and you install it. [MCP](https://modelcontextprotocol.io) servers are the sandboxed way to add tools.

A closed edition can live outside this repository in that second folder. The core never has to know about it, and Apache 2.0 allows it.

The built-in plugins, beyond the loop's own tools:

| Plugin | Tools | Asks first |
|---|---|---|
| `web` | `web_search` (Brave with a key, else DuckDuckGo's results page), `web_fetch` (Readability, then Markdown) | No. They only read, and never this server or its private network |
| `email` | `email_list`, `email_read`, `email_send`, `email_update` | Sending and changing mail |
| `skills` | `skill`, `skill_save` | No. A skill is text the bot reads, and saving one is how it learns |
| `notify` | `notify_user` | No. It goes through the channels the user set up, at most once in two minutes per chat |
| `routines` | `routine_create`, `routine_list`, `routine_update`, `routine_delete` | No. A routine only puts a prompt in the chat it belongs to, or starts a workflow, and each run asks like any other |
| `goals` | `goal_set`, `goal_show`, `goal_check`, `goal_drop` | No. They only touch the chat's own goal |
| `workflows` | `workflow_save`, `workflow_list`, `workflow_run` | Each step asks for itself, like any call |
| `secrets` | `secret_request`, `secret_list` | No. A request shows a masked field, and the bot learns only that it was saved |
| `computer` | `screen_look`, `screen_act`, `browser_handoff` | Only `screen_act`. The others look, or give the browser to the user and wait |
| `captcha` | `browser_captcha` | Yes. It spends money at the solving service and acts on a site |
| `telegram`, `slack`, `discord` | None. They carry a chat to the app and back | |
| `bots` | `bot_ask` | No. The task runs in a chat of the other bot, which asks like any other chat and is never freer than the one that asked |

**Routines.** A routine is a prompt and what starts it: a time, a changed page, new mail, or a call to `/hooks/<id>`. Vantage checks pages and the inbox itself, so a quiet check costs no model call. What a page, mail or caller sent enters the chat as context next to the prompt, never as the user's words, so the reviewer does not take it for the user's wish. A webhook's key is a bearer token, `?key=`, or a GitHub signature of the body, compared in constant time. The model never sees it.

**Bots.** A bot is a row in `bots`: name, personality, standing instructions, and an optional permission mode, model and list of plugins and add-ons. Every chat belongs to one (`sessions.bot_id`). Its character, instructions, the other bots and its tools go into the chat's frozen prefix, and its model is where a new chat starts. The loop's own tools (`ask_user`, `task_output`, `task_stop`) come with every bot. The first bot, the oldest, takes new chats that name none, Telegram, and the chats of a bot that is deleted. A deleted bot's facts and lessons lose their owner and are shared from then on. The upgrade made the first bot from the settings that described the one bot before, and gave it every chat and note.

`bot_ask` opens a chat with the other bot, puts the task in it as context (Approve for me reads it as the request), and returns at once. The new chat's mode is set to the asking chat's when that one is stricter. When the new chat has nothing left to wait for (no input, no background task, no bot it asked in turn), its last words go back to the asking chat as context, once, and wake it. Both chats and the link are in the database, so an answer still arrives after a restart. Each chat records how far down the line it is, and the third bot in a row cannot pass the task on. A chat that asks again each time it hears back is not deeper, so each chat may also ask only ten times an hour.

**Workflows.** `workflow_save` names tool calls by their ids, and Vantage copies their input from the stored transcript, so nothing is retyped and nothing is made up. Only calls that succeeded and that used one of Vantage's own tools can be steps. Each literal value the bot names becomes `{{param}}` everywhere it appears, longest first. `{{secret:NAME}}` is left as it is, and a secret's value typed out in a call is saved as its name. `workflow_run` fills in the arguments and hands each step to `PluginHost.run`, so it passes the same guards and the same `Permissions.allow` as any call, with "Workflow" as the one asking. Steps wait for each other however long they take, and the first failure ends the run. A routine that runs a workflow puts it in `workflow_queue` in the same transaction that records the run, and the plugin starts it within a second. Its chat is not woken unless a step fails. Then the chat gets what happened, apart from the routine's own words as with a webhook's body, and the user gets an alert. A run cut off by a restart is reported the same way, never run again, since some of its steps may have taken effect.

**The browser.** One Chromium runs as a user of its own, with a profile in that user's home, so logins last and no MCP server can read them. A profile left in the MCP user's home by an older release moves there on the first start, with its owner changed file by file, since the kernel may change owners but not read other users' folders. It opens no port. It speaks DevTools over a pipe that only the kernel holds, and the kernel lets the browser add-on in at a WebSocket address of its own: the loopback, a random port, and a random 256-bit path. The address reaches the add-on in its environment, which other users cannot read, and never in its arguments, which they can. So the shell can find the port but cannot get in, and nothing drives the browser past the guard that pauses the bot while the user holds it. Each connection works in a session of its own on the browser, so its commands, sessions and events never mix with the kernel's, and when it leaves, what it set up goes with it. While the user holds the browser, the kernel also turns away the add-on's typing, clicks and page loads. Another MCP server can join the same browser by naming `{{browser}}` as a value in its `env`. The app's view is a screencast of JPEG frames over server-sent events. Clicks, scrolls and keys go back as DevTools input events, and only while the user holds the browser. Chromium is closed over DevTools before it is killed, so its cookies reach the disk, and it starts again on the next call after a crash.

**Sight.** The browser add-on reads a page as text, which is quick and enough for most pages. For a canvas, a chart, a map or a control that ignores the add-on, the bot looks. `screen_look` returns a picture of the tab in front with an id. `screen_act` takes that id, a reason in plain words, and up to 20 actions: click, move, drag, scroll, type, press keys, wait, and open an address. The person asked to allow it reads the reason and every action, not JSON.

An action holds only for the picture it was decided on. Before anything happens, Vantage takes a new picture and compares: the same tab, address, size and scroll position, the same pixels at the height of every target over the full width of the page, and for typing the same field in focus. If something differs, nothing is done, and the bot gets the reason with a fresh picture. A blinking text cursor and what lights up under the pointer do not count. Afterwards Vantage waits until the page stands still, returns a new picture, and says what changed, or that nothing visible did. Two things it cannot notice: a change further up or down, such as another column heading, and one in the quarter second the pointer rests on the target before the click. Later targets of a batch are compared only once, before the first action. A batch stops where an action fails, the page moves to another address, another tab comes to the front or the user takes over, and the bot hears which actions ran. Nothing is ever repeated by itself. A question from the page, such as "Are you sure?", is answered with Cancel unless the bot said otherwise beforehand.

`screen_look` can also enlarge a part of a picture it already gave. That uses the pixels kept in memory, so the page is not touched, and coordinates always mean the first picture's pixels. The last six pictures are kept this way. A look that shows nothing new returns the same picture with the same id, so a bot going in circles is still noticed.

Tying actions to an observed state, checking them against fresh pixels, looking closer without a new capture and keeping history append-only come from [NVIDIA NOCA](https://github.com/NVIDIA/NOCA) (Apache 2.0), an agent for whole desktops. The code here is Vantage's own.

**Pictures from tools.** Any tool can return pictures with its text, MCP servers included. Anthropic and the Responses API take them inside the tool's result. Chat Completions takes only text there, so they follow in a message that says they come from the tool. Agents get them over the bridge. A picture over 5 MB or 3,000 pixels on a side, or of a kind models do not take, is left out, and the text says so, because one a vendor turns down would block the chat for good.

**CAPTCHAs.** `browser_captcha` finds the site key on the bot's page over DevTools: a `data-sitekey` attribute, the address of the widget's frame, or the `render=` key of reCAPTCHA v3. It sends the key and the page's address to the service the user picked, through the createTask and getTaskResult JSON API the three share, and asks every five seconds for up to three minutes. The answer goes into `g-recaptcha-response` or `cf-turnstile-response`, and the widget's callback runs, named by `data-callback` or found in reCAPTCHA's own settings. For v3 the page's next `grecaptcha.execute` returns it. The service's key is sealed in the vault. Without a service, or when it fails, the tool says so and the bot hands the browser over.

**Apps that need a sign-in.** For a remote MCP server that answers 401, Vantage follows the MCP authorization spec: it finds the app's sign-in server, registers itself there (Dynamic Client Registration), and sends the user to sign in with PKCE. A server that lets no app register itself gets the client the user registered there by hand, named in the server's `oauth` entry with its secret, which may be a `{{secret:NAME}}`. The tokens are sealed in the vault for that server and address. The app sends the browser back to `/connectors/callback`. That page needs no session, because the cookie is SameSite=Strict and does not come along on a trip from another site. A one-time `state` stands in for it, compared in constant time.

Add-ons are entries in the MCP configuration and nothing more. Removing one removes its entry. The trading add-on starts with `ALPACA_PAPER_TRADE=true`. Python servers run through `uvx`, which fetches them on first use into the server's own home.

## Isolation

From outside in:

1. The firewall lets in SSH, HTTP and HTTPS. Nothing else on the server can be reached.
2. Signing in takes the access token (256 random bits) and a 6-digit code from an authenticator app. Each code works once. Ten recovery codes, stored hashed, stand in for a lost phone. A browser stays signed in for 30 days, in a cookie that scripts cannot read and other sites cannot send. A new access token or a new authenticator key signs every browser out. The code can be turned off, only by a command on the server. The access token and the slower guessing stay, and adding a passkey then takes the token again.
3. A passkey signs in by itself. The device must check that it is the user (fingerprint, face or PIN), the passkey works for Vantage's own address only, each challenge works once and for 5 minutes, and a passkey whose count goes backwards is refused as a copy. Adding one takes a signed-in browser and a fresh code from the authenticator app, so a stolen cookie cannot leave a way back in, and the owner gets an alert. Passkeys stay when the token or the authenticator key changes. Settings, Account lists them, and removing one signs out every other browser.
4. Each address gets five tries, then waits 1, 2, 4 minutes and longer between them, up to a day. Failed passkeys count too. Once someone has the token but keeps getting the code wrong, everyone waits, and the owner gets an alert with their address. Passkeys are not held up by that, so the owner can still get in. Caddy runs on its own network (pasta), which keeps each visitor's real address, and sets `X-Forwarded-For` itself, dropping any the visitor sent.

Then inside:

1. The container runs under a server user with no login and no privileges.
2. Its root filesystem is read-only. All capabilities are dropped except the four needed to start and stop tools as other users.
3. Inside, the shell, the vendors' agents and the browser each run as a user of their own, and so does each MCP server, with an id kept for its name from 3000 up. None can read the database, the secrets, another user's home folder, or another's environment, where an MCP server keeps its keys. The four agents share one user, so they can read each other's sign-ins. They share `/data/workspace`.
4. Vantage's port is open on the server's loopback address only. The internet reaches it through Caddy, over HTTPS, and everything but the sign-in page needs a signed-in browser.
5. Caddy runs in its own container, with no access to Vantage's data or secrets. Of the server's loopback ports, its network reaches Vantage's only.
6. Passwords and tokens for alerts are stored encrypted, like API keys, and never sent back to the browser. Only the webhook's host is shown.
7. A file the bot links to is served as a download unless it is a picture, so a page the bot wrote never runs as this site. Reads and writes of the workspace run as the agent's user.
8. A chat app answers only the account that sent its one-time pairing code, which Telegram takes as a link. Taps on buttons from anyone else are ignored, and no card asks for a secret there.

The agent does have open internet access and can use whatever you put in its workspace. The system prompt tells it to treat web pages and files as information, which lowers the risk of prompt injection but does not remove it. Do not keep keys in the workspace.

## Known limits

- **No spending cap by default.** Set one under Settings, Permissions, or at the vendor.
- **A folder in the workspace can change how an agent behaves.** Claude Code and others read project settings from it. Writing such a file needs permission like anything else, but in Full access nobody is asked.
- **Text messages through Twilio only.** Other services work through the webhook.
- **Keyless search reads DuckDuckGo's results page.** It can change or turn a server away, searches wait three seconds for each other, and after a refusal they stay off for ten minutes. A Brave key avoids all of that. Bing's page was used before, until a live check showed that it gives a server unrelated results instead of turning it away.
- **`web_fetch` checks an address before it connects.** A name that resolves to a public address and then, a moment later, to a private one gets through. The shell can reach those anyway, but asks first.
- **Real-money trading is one setting away.** Alpaca's server places orders when asked. The `trading-with-guardrails` skill asks before each real order, but a skill is advice to the model, not a lock. Keep live trading off unless you watch it.
- **Guessing limits are kept in memory.** A restart clears them, which only the server's owner can cause.
- **Passkey challenges are kept in memory, up to 10,000.** A flood of sign-in attempts can push out the owner's before it is used. The token and code still work.
- **Passkeys need a name.** Browsers refuse them on an IP address. Through a tunnel, use `vantage.localhost` instead of `127.0.0.1`.
- **Any passkey is taken.** Without attestation nothing proves which device or password manager holds the key.
- **No automatic backup.** See the README for a manual one.
- **Memory search matches words, not meaning.** Embeddings are the next step once there are enough notes for that to matter.
- **Schedules are intervals**, not calendar rules. A daily task drifts by an hour when the clocks change.
- **On a phone the browser shows at desktop width.** It scrolls sideways.
- **Sight has been used by one real model so far**, DeepSeek Flash, on a few public pages. How well others aim is still to be seen.
- **Secrets are masked in text, not in pictures.** One typed into a field that shows its text can be read in the next picture.
- **Pictures stay in the database until their chat is deleted.** A look usually takes less than half a megabyte.
- **On a page that never stands still, the moving parts are not compared.** A click on a playing video goes through whatever it shows by then.
- **Sight needs the browser add-on to switch tabs.** It follows the tab in front, and cannot choose another by itself.
- **Some CAPTCHAs still go to the user.** hCaptcha, which none of the three services lists any more, reCAPTCHA Enterprise, Cloudflare's full-page check, and widgets inside another site's frame. reCAPTCHA v3 is solved without the page's action name and at a score of 0.7, which a strict site may turn down.
- **Sign-in codes are time-based only.** Counter-based (HOTP) keys and Steam's codes do not work.
- **Apps without Dynamic Client Registration take one more step.** The user registers Vantage there by hand and fills in the client ID it gives.
- **Telegram and Discord show tables as aligned text.** Neither has tables, so they come as a block in a fixed-width font. Wide letters, such as Chinese, push their row out of line.
- **Discord bots take direct messages only from people who share a server with them.** So the user adds the bot to a server of their own first.
- **Long replies are cut into pieces** of 4,000 characters in Telegram, 12,000 in Slack and 2,000 in Discord. A code block or table cut in two loses its formatting.
- **Slack shows no typing.** Its typing status works only in the threads of AI apps.
- **A Slack connection that dies without closing** is noticed at the next hourly reconnect. Slack's own refreshes come every few hours, and Node's WebSocket client, like a browser's, cannot send pings.
- **Reading aloud stops after about 4,000 characters**, at the end of a sentence, and leaves code out. The rest is only in the text.
- **A reply plays by itself only after a tap.** Browsers, and phones most of all, allow sound only once the page was tapped. So the app starts its player, silent, when you tap the microphone or send. It has not been tried on a phone yet.
- **A bot's tool list covers Vantage's own tools.** A subscription agent such as Claude Code brings its own, a shell among them, which the list cannot take away.
- **A bot answers once.** If it ends its turn waiting on something Vantage does not track, such as a routine, that turn's words are its answer.
- **Rollback restores the program, not the database.** Migrations only add, so the previous version can still read it. Keep it that way.
- **The bot writes its goal's requirements.** The reviewer adds what it left out, but only when some requirement is claimed to be met, only once, and only if the reviewer notices.
- **A goal's reviewer is the chat's own model in a new conversation.** It can share that model's blind spots. Long output reaches it with the middle cut out.
- **What a helper did shows as one call.** For `delegate` and `bot_ask`, a goal's reviewer sees the report and not the steps behind it.
- **A reviewer that runs on a subscription agent gets no pictures.** It is told that they are missing, so work that only a picture proves needs proof in text there.
- **Each goal check costs a model call.** Only a step limit you set keeps a bot from asking again and again.
- **Chat apps do not show the goal.** In Telegram, Slack and Discord you see only what the bot says about it.
- **Workflow parameters are text.** A number or a true/false in a step stays as it was saved.
- **A routine's workflow does not see what started it.** A changed page, new mail or a webhook's body reach prompt routines only.
- **In Approve for me, the model checks each workflow step that needs permission**, so such a run is not free.
- **Only an agent's calls of Vantage's tools can be saved as steps.** Its own tools, such as Claude Code's, run inside the agent.
- **`node:sqlite` is a release candidate** in Node 26. It sits behind `store.ts`, so it can be replaced in one place.
