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
                                    └── store.ts (SQLite)        sandbox.ts: every tool and agent runs as another user
```

## Stack

| Choice | Why | What was passed over |
|---|---|---|
| Node 26 LTS, TypeScript run directly | The model vendors and MCP ship first-class TypeScript SDKs. Node strips types itself, so there is no build step, and a plugin is one `.ts` file. | Python: equal SDKs, but the web app would need a second language. Go and Rust: no runtime plugins without extra machinery. |
| SQLite through `node:sqlite` | One file, transactions, full-text search, no server to run. The loop's crash safety rests on those transactions. | Postgres: a second service for a single user. |
| `node:http`, server-sent events | About 20 routes and one stream per page. | Express, Fastify, WebSockets: nothing here needs them. |
| Web app in plain ES modules | No bundler and no framework. `marked` and `dompurify` render model output safely. | React, Next.js: a build chain for one screen. |
| Own agent loop | Crash recovery, frozen prefixes and several vendors in one history need control over every step. It stays small enough to read in one sitting. | LangChain, Vercel AI SDK, vendor agent SDKs: each hides the history this design has to own. |
| [Agent Client Protocol](https://agentclientprotocol.com) for subscriptions | One protocol drives all four vendors' agents, and its permission requests are what lets them share one approval queue. | Headless modes: each has its own flags and output, and no way to ask. |
| Caddy | Gets and renews certificates with no setup. | nginx with certbot: two programs and a timer. |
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
| `src/persona.ts` | The system prompt: Amadeus or a blank slate, then the working principles. |
| `src/setup.ts` | The setup questions in the terminal. |
| `install.sh`, `deploy/` | Installing, updating and rolling back. |
| `web/` | The app. It installs to a phone's home screen. |

## Models

Three wire formats cover the field. Adding a vendor that speaks one of them takes an address and a key.

| Format | Used for |
|---|---|
| Anthropic Messages | Claude |
| OpenAI Responses | OpenAI, xAI, ChatGPT plans |
| Chat Completions | Gemini, OpenRouter, and local servers such as llama.cpp, vLLM and Ollama |

### Subscription plans

Claude Code, Codex, Grok Build and Antigravity run as their vendors ship them, signed in by you through the vendor's own sign-in. Vantage talks to them over the Agent Client Protocol and never reads the stored tokens. An agent can power a chat from start to finish, or take a task from another model. Checked in December 2026:

| Plan | What the vendor says |
|---|---|
| ChatGPT | OpenAI also has a [documented flow](https://developers.openai.com/siwc/token-sharing-open-source) for open-source and self-hosted clients, which Vantage offers as a direct connection without Codex. |
| Claude | Anthropic [does not let](https://code.claude.com/docs/en/legal-and-compliance) other products offer Claude.ai sign-in or hold its tokens. Signing in to the unmodified Claude Code program with your own plan is allowed, and that is what happens here. |
| Antigravity | Google bans reuse of its tokens in other tools, and has [suspended people for it](https://www.infoworld.com/article/4255695/). Its own program supports [other clients](https://antigravity.google/docs/cli/headless/). |
| Grok | xAI documents [use by other programs](https://docs.x.ai/build/cli/headless-scripting). No statement on products built around it was found. |

This reading covers your own plan on your own server. A product that serves other people should use API keys, or ask the vendor.

**Plan usage** comes from each program, never from a private endpoint. Claude Code and Codex report it over the protocol, Grok and Antigravity through their `usage` commands. The direct ChatGPT connection has no supported way to read it, so the app links to OpenAI's page.

### Choosing a model

Nothing about which model is good at what is written in the code, because it would be out of date in weeks. On "Auto", the model used last sees the list of everything connected, with the descriptions the vendors give and how much of each plan is used up, and picks one for the first message. The bot can look at the same list later, hand its chat to another model, or give a part of the work to one with `delegate`. When a plan runs out, an "Auto" chat moves on to another model. A chat where you picked the model waits for the reset.

## Permissions

| Mode | What happens |
|---|---|
| Ask before you go | Each action becomes a question in the queue. "Always in this chat" covers that one tool in that one chat. |
| Approve for me | A model sees your own words and the action, and nothing else. Only a clear yes goes ahead. A no, a doubt or an error goes to you. |
| Full access | Actions run. This is the default. |

Every action passes through one function, `Permissions.allow`, whoever wants to take it: the main model, an agent that powers a chat, or one that was given a task. Agents always run in their own asking mode, whatever the mode of the chat, and Vantage answers for you. It only ever answers "once", so no agent collects standing permissions of its own.

Questions are stored. After a restart they are still there, and the action runs once you answer.

Two things do not ask. Tools marked `safe` only touch Vantage's own notes, schedules and questions. And each agent decides what counts as just looking: Claude Code and Codex read files and run harmless commands without a request.

`ask_user` lets the bot put a question in the queue in any mode, when a decision is yours.

## Long runs

There is no limit on steps, time or tokens unless you set one. What usually ends a long run is treated as a fault in the harness:

| Problem | What happens |
|---|---|
| A slow command or tool | After a wait it moves to the background. The chat goes on, and is woken when the work ends. |
| Agents that give up on a slow tool after a minute | Vantage answers after 45 seconds that the work continues in the background. |
| The vendor is down, or limits the rate | Waited out, with up to five minutes between tries, for as long as it lasts. The chat shows the reason and a countdown. |
| A connection that goes silent | Dropped after 15 minutes, and each time with twice the patience. |
| A plan that is used up | Another model, or a wait until the reset. |
| A model repeating itself | After the same calls with the same results three times it is told. After six, the run pauses and asks you. Repeats with something new in between do not count. |
| An agent that crashes | Started again in the same conversation. After five crashes in a row without progress, the chat stops with the reason. |
| A restart | Described under Crash safety. |

Limits you set pause the run and ask. They do not end it.

## Append-only history

Current Claude models sign their reasoning and tie it to the conversation that produced it. If an earlier message, the system prompt or the tool list changes, the API can refuse the request. Prompt caches break the same way on every vendor. So:

- The system prompt and tool list are frozen when a chat starts (`sessions.prefix`). New tools and a new persona show up in new chats.
- Anything that changes, such as the time or recalled memories, is added to the newest user message and then never touched.
- An agent keeps its own copy of a conversation. When a chat moves between an agent and another model, the newcomer gets the history as a transcript, with tool results marked as information.
- A vendor's own reply is kept byte for byte, and goes back only to the connection that produced it. After a switch, the new vendor gets the plain text and tool results.
- When a chat nears its token limit, the model writes a summary and the next request starts a new window from it. The full transcript stays visible in the app.

## Crash safety

Each step is written to the database before the next one starts. A run that was cut off is marked as running, and the next boot picks it up. A call that was still waiting for your answer is asked again. Any other tool call that was open at that moment is answered with "interrupted by a restart", so the model decides whether to repeat it. Vantage never repeats one by itself, because it may have sent an email or placed an order. A run that is cut off more than three times without any progress is stopped, so a task that crashes the server cannot do so forever. Background work ends with the process, and the chat that started it is told.

## Memory

Memories are short notes of three kinds: `profile`, `fact` and `lesson`. Profile notes go into every chat. The others are found by full-text search on each message, at most once per chat.

Memory grows in two ways. The model saves notes while it works. Five minutes after a chat goes quiet, its model also reads the chat again and saves, corrects or removes notes. That review does not see tool output, so a hostile web page cannot write itself into memory that way.

## Plugins

A plugin is a folder in `/data/plugins` (yours) or `/app/extensions` (part of an image built on top of this one) with an `index.ts` that default-exports `{ name, setup }`. `setup` receives the store, the models, the agent, the permissions, the background tasks, and functions to add tools, add background to messages, and run work on a timer. A plugin that fails to load is shown in Settings and does not stop the others.

Plugins run inside the kernel with full access. That is why the agent cannot write to that folder: it drafts a plugin in its workspace, and you install it. [MCP](https://modelcontextprotocol.io) servers are the sandboxed way to add tools.

A closed edition can live outside this repository in that second folder. The core never has to know about it, and Apache 2.0 allows it.

## Isolation

1. The container runs under a server user with no login and no privileges.
2. Its root filesystem is read-only. All capabilities are dropped except the four needed to start and stop tools as other users.
3. Inside, the shell, the MCP servers and the vendors' agents run as three separate users. None can read the database, the secrets or another user's home folder. The four agents share one user, so they can read each other's sign-ins. They share `/data/workspace`.
4. Vantage's port is open on the server's loopback address only. The internet reaches it through Caddy, over HTTPS, and everything but the sign-in page needs the access token.
5. Caddy runs in its own container, with no access to Vantage's data or secrets.

The agent does have open internet access and can use whatever you put in its workspace. The system prompt tells it to treat web pages and files as information, which lowers the risk of prompt injection but does not remove it. Do not keep keys in the workspace.

## Known limits

- **No spending cap by default.** Set one under Settings, Permissions, or at the vendor.
- **A folder in the workspace can change how an agent behaves.** Claude Code and others read project settings from it. Writing such a file needs permission like anything else, but in Full access nobody is asked.
- **No notification when a question is waiting** and the app is closed. The browser tab shows a count.
- **No automatic backup.** See the README for a manual one.
- **Memory search matches words, not meaning.** Embeddings are the next step once there are enough notes for that to matter.
- **Schedules are intervals**, not calendar rules. A daily task drifts by an hour when the clocks change.
- **Rollback restores the program, not the database.** Migrations only add, so the previous version can still read it. Keep it that way.
- **`node:sqlite` is a release candidate** in Node 26. It sits behind `store.ts`, so it can be replaced in one place.
