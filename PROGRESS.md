# Progress

Last updated 2026-12-17. The design and its reasons are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Running on the dev VPS

- Vantage, as the systemd user service `vantage` of the server user `vantage`. Healthy, no data in it, no model connected.
- It listens on `127.0.0.1:8787` only. [README.md](README.md) has the tunnel command and how to print the access token.
- Changes made to the server: installed `podman`, `passt` and `uidmap`. Added the user `vantage` and `/usr/local/bin/as-vantage`. Rebooted once, to test.

## Done

| Part | State |
|---|---|
| Agent loop, storage, encrypted credentials | Built and tested |
| Claude, OpenAI and Chat Completions formats | Built. Each ran a real tool task on the VPS with a small open model |
| ChatGPT plan sign-in | Built. Tested against a fake sign-in server only |
| Memory, schedules, shell, MCP servers | Built and tested. All but MCP also used live by the model |
| Handing tasks to Claude Code, Codex, Grok, Antigravity | Built. **Never run** |
| Web app | Built. Checked in Chromium at desktop and phone sizes |
| Container, deploy script with rollback | Built. Run against the VPS |

30 tests run in the container with the same privileges as production.

Measured on the VPS:

- Killed in the middle of a command: it restarted, continued the same task, and told the model the command was cut off.
- A release that cannot start: the script put the previous version back and exited with an error.
- A frozen process: replaced after 124 seconds.
- A server reboot: healthy again with no help.
- Backup, wipe and restore: all chats and memories came back.
- The agent's shell cannot read the database, the secrets or other tools' folders.

## Not verified

- **Real Claude, GPT, Grok or Gemini models.** No keys were available. Signed reasoning, ChatGPT plan limits and Gemini's signatures are tested only against imitations.
- **The four delegate programs.** Claude Code and Codex install and start in the container. The Grok and Antigravity flags come from their documentation. No task was run through any of them.
- **Safari and real phones.**

## Needs your decision

1. **Connect a model.** Settings, Models: a ChatGPT sign-in or an API key. Nothing works before this.
2. **Public access.** Today it takes an SSH tunnel. A phone needs a domain with HTTPS. Which domain?
3. **Delegate programs.** They run with their own approval prompts off, limited only by the container. Install them only if you accept that.
4. **`CLAUDE.md` is not committed.** It holds the server address and the path of your key. Commit it only if this repository stays private.
5. **Git identity.** Commits use a placeholder name. Set your own before you publish.

## Trade-offs made

- Claude and Antigravity plans cannot power the main chat, because both vendors forbid it and Google has suspended people for it.
- The agent cannot install plugins itself. It drafts one and you install it. Plugins see every secret, so one poisoned web page could otherwise take over the kernel.
- Claude requests let Anthropic pass a declined request to another Claude model (`fallbacks: "default"`).
- The system prompt has the agent mention legal or financial exposure once and leave the choice to you. It also has it speak up before steps that cannot be undone or that cost real money, unless you asked for that exact step.

## Next

1. Run each vendor's real model once, after a key is in.
2. A spending cap per day.
3. Browser automation and email, as MCP servers.
4. Trading only after the spending cap, and with an approval step for real orders.
