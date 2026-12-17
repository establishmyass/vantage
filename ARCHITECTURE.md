# Architecture

Vantage is one Node process in one rootless container, with one SQLite file. It runs an agent loop around the clock and serves the web app you talk to it through.

```
browser ── SSH tunnel or TLS proxy ── server.ts ── agent.ts ── providers/ ── model APIs
                                         │            │
                                         │            └── plugins.ts ── memory, schedule, shell, delegate, mcp, your own
                                         └── store.ts (SQLite)                    │
                                                                                  └── sandbox.ts: tools run as other users
```

## Stack

| Choice | Why | What was passed over |
|---|---|---|
| Node 26 LTS, TypeScript run directly | The model vendors and MCP ship first-class TypeScript SDKs. Node strips types itself, so there is no build step, and a plugin is one `.ts` file. | Python: equal SDKs, but the web app would need a second language. Go and Rust: no runtime plugins without extra machinery. |
| SQLite through `node:sqlite` | One file, transactions, full-text search, no server to run. The loop's crash safety rests on those transactions. | Postgres: a second service for a single user. |
| `node:http`, server-sent events | About 20 routes and one stream per page. | Express, Fastify, WebSockets: nothing here needs them. |
| Web app in plain ES modules | No bundler and no framework. `marked` and `dompurify` render model output safely. | React, Next.js: a build chain for one screen. |
| Own agent loop | Crash recovery, frozen prefixes and several vendors in one history need control over every step. It is about 300 lines. | LangChain, Vercel AI SDK, vendor agent SDKs: each hides the history this design has to own. |
| Vendor SDKs (`@anthropic-ai/sdk`, `openai`) | Streaming and errors are theirs to keep correct. Their retries are off, because the loop does its own. | LiteLLM or another gateway: one more service that would hold every key. |
| Rootless Podman with Quadlet | systemd starts, restarts and health-checks the container like any service. | Docker: a root daemon. |

## Modules

| File | Job |
|---|---|
| `src/agent.ts` | The loop: send the history, run the tools the model asks for, append, repeat. Also retries, stopping, resuming and summarising. |
| `src/store.ts` | The database. Every other module goes through it. |
| `src/vault.ts` | Encrypts credentials (AES-256-GCM). The key lives in a Podman secret, outside the database. |
| `src/providers/` | One translator per wire format, and the ChatGPT sign-in. |
| `src/plugins.ts` | The plugin interface, loading, and checking of tool input. |
| `src/plugins/` | Built-in plugins. They use the same interface as installed ones. |
| `src/sandbox.ts` | Starts every child process as an unprivileged user, and kills the whole group on a timeout or stop. |
| `src/server.ts` | Sign-in, the JSON API, the event stream, static files. |
| `src/persona.ts` | The system prompt: Amadeus or a blank slate, then the working principles. |
| `web/` | The app. It installs to a phone's home screen. |

## Models

Three wire formats cover the field. Adding a vendor that speaks one of them takes an address and a key.

| Format | Used for |
|---|---|
| Anthropic Messages | Claude |
| OpenAI Responses | OpenAI, xAI, ChatGPT plans |
| Chat Completions | Gemini, OpenRouter, and local servers such as llama.cpp, vLLM and Ollama |

### Subscription plans

What each vendor allows decides how its plan is used. Checked in December 2026.

| Plan | How Vantage uses it | Reason |
|---|---|---|
| ChatGPT | Direct sign-in, in Settings | OpenAI has a [documented flow](https://developers.openai.com/siwc/token-sharing-open-source) for open-source and self-hosted clients. |
| Claude | Hands tasks to the official `claude` program | Anthropic [does not let](https://code.claude.com/docs/en/legal-and-compliance) other products offer Claude.ai sign-in or hold its tokens. Running the unmodified program with your own plan is allowed. |
| Antigravity | Hands tasks to the official `agy` program | Google bans reuse of its tokens in other tools, and has [suspended people for it](https://www.infoworld.com/article/4255695/). Its [headless mode](https://antigravity.google/docs/cli/headless/) is supported. |
| Grok | Hands tasks to the official `grok` program | xAI documents a [headless mode](https://docs.x.ai/build/cli/headless-scripting). No statement on other products using its sign-in was found. |

To use Claude or Grok as the main model in a chat, use an API key.

## Append-only history

Current Claude models sign their reasoning and tie it to the conversation that produced it. If an earlier message, the system prompt or the tool list changes, the API can refuse the request. Prompt caches break the same way on every vendor. So:

- The system prompt and tool list are frozen when a chat starts (`sessions.prefix`). New tools and a new persona show up in new chats.
- Anything that changes, such as the time or recalled memories, is added to the newest user message and then never touched.
- A vendor's own reply is kept byte for byte, and goes back only to the connection that produced it. After a switch, the new vendor gets the plain text and tool results.
- When a chat nears its token limit, the model writes a summary and the next request starts a new window from it. The full transcript stays visible in the app.

## Crash safety

Each step is written to the database before the next one starts. A run that was cut off is marked as running, and the next boot picks it up. A tool call that was open at that moment is answered with "interrupted by a restart", so the model decides whether to repeat it. Vantage never repeats one by itself, because it may have sent an email or placed an order. A run that is cut off more than three times is stopped, so one bad task cannot loop forever.

## Memory

Memories are short notes of three kinds: `profile`, `fact` and `lesson`. Profile notes go into every chat. The others are found by full-text search on each message, at most once per chat.

Memory grows in two ways. The model saves notes while it works. Five minutes after a chat goes quiet, its model also reads the chat again and saves, corrects or removes notes. That review does not see tool output, so a hostile web page cannot write itself into memory that way.

## Plugins

A plugin is a folder in `/data/plugins` with an `index.ts` that default-exports `{ name, setup }`. `setup` receives the store, the models, the agent, and functions to add tools, add background to messages, and run work on a timer. A plugin that fails to load is shown in Settings and does not stop the others.

Plugins run inside the kernel with full access. That is why the agent cannot write to that folder: it drafts a plugin in its workspace, and you install it. [MCP](https://modelcontextprotocol.io) servers are the sandboxed way to add tools.

Several AIs work together through `delegate`, which hands a task to another vendor's agent in the same workspace.

## Isolation

1. The container runs under a server user with no login and no privileges.
2. Its root filesystem is read-only. All capabilities are dropped except the four needed to start and stop tools as other users.
3. Inside, the shell, MCP servers and delegate programs each run as their own user. None can read the database, the secrets or each other's home folder. They share `/data/workspace`.
4. The port is open on the server's loopback address only.

The agent does have open internet access and can use whatever you put in its workspace. The system prompt tells it to treat web pages and files as information, which lowers the risk of prompt injection but does not remove it. Do not keep keys in the workspace.

The delegate programs run with their own approval prompts turned off, because nobody is there to answer them. The container is what limits them.

## Known limits

- **No spending cap.** A run stops after 150 steps. Set a budget at the vendor too.
- **No automatic backup.** See the README for a manual one.
- **Memory search matches words, not meaning.** Embeddings are the next step once there are enough notes for that to matter.
- **Schedules are intervals**, not calendar rules. A daily task drifts by an hour when the clocks change.
- **Rollback restores the program, not the database.** Migrations only add, so the previous version can still read it. Keep it that way.
- **`node:sqlite` is a release candidate** in Node 26. It sits behind `store.ts`, so it can be replaced in one place.
