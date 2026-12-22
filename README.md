# Vantage

A personal AI agent that runs around the clock on your own server. You talk to it in a web app. It uses the models you already pay for, works on long tasks by itself, and asks when a decision is yours.

- **Your models.** Claude, ChatGPT, Grok and Google AI plans, or API keys from Anthropic, OpenAI, xAI, Google, OpenRouter and any compatible server. Pick one, or let it choose for each chat.
- **One set of permissions.** Ask before you go, Approve for me, or Full access. The same rule covers the main chat and every agent it hands work to. Approve for me follows rules you write in your own words.
- **Several bots.** Each with its own name, character, instructions, model, permissions, tools and memory. They share what they learn about you, and hand work to each other.
- **Built for long work.** No step limit and no time limit. It survives outages, restarts and used-up plans, and it notices when it goes in circles.
- **Done means proven.** For a job with several requirements the bot sets a goal, and the chat shows it. The goal counts as done only when tool results prove every requirement and a separate reviewer agrees. A bot that stops too early is reminded of what is left. The idea comes from [NVIDIA NOCA](https://github.com/NVIDIA/NOCA).
- **Plan usage in view.** How much of each 5-hour, daily and weekly limit is used and how much is left, with reset times, as each plan reports them.
- **Locked down.** Signing in takes the access token and a code from an authenticator app, or a passkey, and guessing gets slower with every miss. The installer turns on a firewall that lets in SSH and the web only.
- **Routines.** Standing work that starts on a schedule, when a web page changes, when mail arrives, or when another service calls its address. Quiet checks cost no model call.
- **Workflows.** A chore the bot did once runs again without a model: the same steps every time, at no cost, by hand or from a routine.
- **A browser you can watch.** One Chromium that keeps its logins. The bot signs in with your saved passwords and authenticator codes, and gets past CAPTCHAs through a solving service if you set one up. Take over for a passkey or a code sent to your phone, and hand it back.
- **It sees the page.** Where text is not enough, such as a map, a chart or a drawn button, the bot looks at a picture and uses the mouse and keyboard. If the page has changed there since it looked, nothing is clicked. Open a step to see what it saw and where it clicked.
- **Your apps.** Linear, Notion, Sentry, Vercel, Supabase or any MCP server, with a Sign in button for apps that ask. Web search and reading, one mailbox, GitHub, Stripe, and stock trading through Alpaca (play money until you switch).
- **From anywhere.** The web app installs on a phone. Telegram, Slack and Discord work like the app, with buttons for every question. Speak instead of typing, in any of them, and hear the answer.
- **Files and secrets.** Attach files and pictures, and download what the bot makes. It uses passwords and keys without seeing them.
- **Skills.** Four ship with it, and the bot saves its own as it learns.
- **It tells you.** By Telegram, Slack, Discord, email, webhook or text message, when it waits for your answer, hits an error or gets stuck, and when a routine finds something.
- **Dark or light.** A calm messenger, near-black or white, following your device unless you pick one. Each bot has a face of its own, and its eyes show how it is doing: looking about at work, wide open when it waits for you, closed when all is quiet.

How it works: [ARCHITECTURE.md](ARCHITECTURE.md). What has been tested and what has not: [PROGRESS.md](PROGRESS.md).

## Install

You need a server with Debian 13, Ubuntu 24.04 or newer, and root access. For HTTPS, point a domain at it first and keep ports 80 and 443 free.

```sh
curl -fsSL https://raw.githubusercontent.com/establishmyass/vantage/main/install.sh | sudo bash
```

It asks for the domain, builds the image, gets a certificate through [Caddy](https://caddyserver.com), and asks how much the bot may do by itself and which models to connect. At the end it shows your access token, a QR code for your authenticator app and ten recovery codes. Put them in a password manager. The recovery codes are shown only once.

Once signed in, add a passkey under Settings, Account, and sign in with your fingerprint, face or screen lock from then on. Adding one asks for a code from the authenticator app.

To sign in with the access token alone, set `VANTAGE_2FA=off` for the first install, or turn two-step sign-in off later with the command under [Run it](#run-it). Anyone who gets the token then gets in, so turn it back on when you can.

It also sets up the server: a firewall that lets in SSH, HTTP and HTTPS only, automatic security updates, and kernel settings that ignore redirects and source routing. Rules you already had stay, and it lists them. SSH is left as it is. If it takes passwords, the installer says so, and the firewall turns away an address that keeps trying. Set `VANTAGE_FIREWALL=off` if you manage the firewall yourself.

Run the same line again to update. Your data and settings stay, and if the new version does not start, the previous one is put back. To install without questions, set `VANTAGE_DOMAIN` first. The top of [install.sh](install.sh) lists the other settings.

Without a domain, Vantage listens on the server itself only. Open a tunnel and go to <http://127.0.0.1:8787>:

```sh
ssh -N -L 8787:127.0.0.1:8787 root@your-server
```

Passkeys need a name rather than an IP address, so for them go to <http://vantage.localhost:8787> instead.

## Connect models

Under Settings, Models, or in the setup questions.

**Subscriptions** run through the maker's own program: Claude Code, Codex, Grok Build or Antigravity. Install it with one press, then sign in through the link it shows. Vantage never sees your password. For Claude plan usage it reads the login Claude Code saved, without changing it, the way [Orca](https://github.com/stablyai/orca) does. Read your plan's terms before you rely on this, above all if other people will use your server. [What each maker allows](ARCHITECTURE.md#subscription-plans) differs.

**API keys** are stored encrypted.

**Thinking effort** is next to the model under the message box, for models that say which levels they have. Each chat keeps its own. Chats where you picked none follow Settings, Behaviour.

## Alerts

Under Settings, Alerts. Each channel has a button to send a test.

- **Email** through any mail server. Many providers want an app password here.
- **Webhook**: a POST with JSON to any address. Slack and Discord show it as a message.
- **Text message** through [Twilio](https://www.twilio.com), with your Account SID, auth token and numbers.
- **Telegram**: make a bot with [@BotFather](https://t.me/BotFather) and paste its token. Then open the link Vantage shows, which pairs your account. Only that account can use the bot, and anyone else gets no answer. From then on you can chat there too: messages, pictures, files and voice notes go to one chat, `/new` starts another, and `/stop` stops it. Questions and approvals arrive with buttons. A password is never asked for there.
- **Slack** works the same way, in a direct message to an app of your own. Vantage connects out to Slack, so your server needs no address Slack can reach. Make the app:
  1. At [api.slack.com/apps](https://api.slack.com/apps), press Create New App, then From a manifest. Pick your workspace and paste the manifest below.
  2. Under Basic Information, App-Level Tokens, make a token with the `connections:write` scope. It starts with `xapp-`.
  3. Under Install App, install it to the workspace and copy the Bot User OAuth Token. It starts with `xoxb-`.
  4. Paste both tokens in Vantage, then send the app the code Vantage shows, in a direct message.

  ```yaml
  display_information:
    name: Vantage
  features:
    app_home:
      messages_tab_enabled: true
      messages_tab_read_only_enabled: false
    bot_user:
      display_name: Vantage
      always_online: true
    slash_commands:
      - command: /new
        description: Start a new chat with Vantage
      - command: /stop
        description: Stop Vantage in this chat
  oauth_config:
    scopes:
      bot: [chat:write, im:history, files:read, files:write, commands]
  settings:
    event_subscriptions:
      bot_events: [message.im]
    interactivity:
      is_enabled: true
    socket_mode_enabled: true
  ```
- **Discord** works the same way, in a direct message to a bot of your own:
  1. At [discord.com/developers/applications](https://discord.com/developers/applications), press New Application.
  2. Under Bot, turn on Message Content Intent. Leave the other two privileged intents off. Press Reset Token and copy the token.
  3. Paste it in Vantage, then open the link Vantage shows to add the bot to a server of yours. One with only you in it will do: Discord lets you write to a bot only when you share a server.
  4. Send the bot the code Vantage shows, in a direct message.

An alert says what happened and links to the chat. Questions and approvals can include the command in question, so pick channels you trust with that.

## Run it

All on the server. `as-vantage` runs a command as the user that owns the containers.

```sh
as-vantage podman exec -it vantage node src/setup.ts --credentials     # the access token, and two-step sign-in if it is not set up
as-vantage podman exec -it vantage node src/setup.ts --new-2fa         # a new phone, new recovery codes, or two-step sign-in on again
as-vantage podman exec -it vantage node src/setup.ts --no-2fa          # two-step sign-in off: the access token alone signs in
as-vantage podman exec -it vantage node src/setup.ts                   # the setup questions again
as-vantage podman logs -f vantage
as-vantage systemctl --user restart vantage
```

### A new access token

If the token got out, replace it. Every browser has to sign in again. Passkeys stay: under Settings, Account, remove any you do not know, which also signs out every other browser.

```sh
openssl rand -hex 32 | tr -d '\n' | as-vantage podman secret create --replace vantage-access-token -
as-vantage systemctl --user restart vantage
as-vantage podman exec -it vantage node src/setup.ts --credentials
```

### Back up

Back up while stopped. The archive holds your chats and the sign-ins of your subscriptions, so keep it private. It is of no use without the master key, so keep that too, somewhere else.

```sh
as-vantage systemctl --user stop vantage
as-vantage podman volume export vantage-data | gzip > vantage-data.tar.gz
as-vantage podman secret inspect --showsecret --format '{{.SecretData}}' vantage-master-key
as-vantage systemctl --user start vantage
```

Restoring replaces everything Vantage holds now:

```sh
as-vantage systemctl --user stop vantage
as-vantage podman volume rm vantage-data && as-vantage podman volume create vantage-data
gunzip -c vantage-data.tar.gz | as-vantage podman volume import vantage-data -
as-vantage systemctl --user start vantage
```

On a new server, also recreate the `vantage-master-key` secret from your copy. Without it, saved API keys cannot be read.

To remove Vantage and everything it holds:

```sh
as-vantage systemctl --user stop vantage caddy
loginctl disable-linger vantage && loginctl terminate-user vantage
userdel -r vantage
rm -f /usr/local/bin/as-vantage /etc/sysctl.d/90-vantage.conf
ufw delete allow 80/tcp && ufw delete allow 443/tcp && ufw delete allow 443/udp   # the firewall itself stays on
```

## Tools

Under Settings, Tools.

- **Web search** works without a key by reading DuckDuckGo's results page, at most one search every three seconds. It can still turn a server away. A [Brave Search API](https://brave.com/search/api/) key makes it dependable. Pages come back as Markdown. Addresses on the server itself and its private network are refused, so a web page cannot point the bot at them.
- **Email**: one mailbox over IMAP and SMTP. Reading and searching run freely. Sending, moving and marking mail ask first unless the chat has full access. Many providers want an app password here.
- **Add-ons**, each a form instead of JSON:
  - **Browser**: [Playwright MCP](https://github.com/microsoft/playwright-mcp), joined to one Chromium that keeps its logins between tasks. The Browser button shows it live. Take control to click, type or sign in, then hand it back. While you hold it, the bot waits. It signs in by itself with your secrets, and hands the browser to you for a passkey, a code that only reaches your phone, or a CAPTCHA it cannot solve.

    The bot can also look at the page as a picture and act on it with the mouse and keyboard, with or without this add-on. Looking never asks. Acting asks first unless the chat has full access, and the question lists every click and every word. This needs a model that takes pictures. Others go on with text. The method follows [NVIDIA NOCA](https://github.com/NVIDIA/NOCA).
  - **Linear, Notion, Sentry, Vercel and Supabase**, through each maker's own MCP server. Press Sign in, approve Vantage on the app's page, and it connects. Add any other app by its `https://` address under Other apps. A few apps want Vantage registered with them first: register it there as an OAuth app, with `https://<your address>/connectors/callback` as its return address, and fill in the client ID and secret it gives you.
  - **Stock trading**: [Alpaca's MCP server](https://github.com/alpacahq/alpaca-mcp-server). It trades with play money. To trade real money, set `ALPACA_PAPER_TRADE` to `false` in the MCP configuration, knowing what that means.
  - **Payments**: [Stripe's MCP server](https://docs.stripe.com/mcp), with a restricted key.
  - **GitHub**: [GitHub's MCP server](https://github.com/github/github-mcp-server), with a personal access token.
- **Secrets**: passwords and keys the bot can use but never sees. When it needs one, it puts a masked field in the chat. It writes `{{secret:NAME}}` in a tool's input, the value goes in only as the tool runs, and it is masked again in what comes back. Add-on settings can name secrets the same way. For a site that wants a code from an authenticator app, save the text key it shows under "Can't scan the QR code?" (or the `otpauth://` address in the QR code) as a secret. The bot writes `{{totp:NAME}}`, which becomes the current code and is masked the same way. Codes sent by email it reads from the mailbox.
- **CAPTCHAs**: pick [2Captcha](https://2captcha.com), [CapSolver](https://www.capsolver.com) or [Anti-Captcha](https://anti-captcha.com) and paste its API key. The bot then answers reCAPTCHA v2 and v3 and Cloudflare Turnstile on the browser's page by itself. Each answer costs a little at the service. hCaptcha, reCAPTCHA Enterprise and Cloudflare's full-page checks still go to you. Some sites forbid automated solving in their terms, and the services set limits of their own in theirs. Read both. Whether to use one is your decision.
- **Voice**: any speech-to-text service with OpenAI's API, such as OpenAI, Groq or a Whisper server of your own. Then a microphone shows next to the message box, and voice notes work in Telegram and Discord, and audio clips in Slack.
- **Reading aloud**: any text-to-speech service with OpenAI's API, such as [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) on a server of your own, or OpenAI until it [retires its speech models](https://developers.openai.com/api/docs/deprecations) on 6 January 2027. Name a model and a voice. When it is the same address as speech to text, it uses the same key. Then each reply has a Listen button. The answer to something you said out loud plays by itself, and a tap stops it. Something said in Telegram, Slack or Discord gets a spoken reply after the written one: a voice note in Telegram, an audio file in the other two. Code is left out, links are read by their text, and a long reply stops after about 4,000 characters.
- **Skills** in the [Agent Skills](https://agentskills.io/specification) format: a folder with a `SKILL.md`. Four come with Vantage. The bot saves its own in `/data/skills` when it works out a better way, and loads one before a task it fits.

## Routines

Ask for one in a chat ("every morning at 8, sum up my inbox", "tell me when this page changes"), or see them under Settings, Routines. Each one runs in the chat where you asked for it. The page lists its last runs and why each started, and can run, pause or delete it.

- **On a schedule**, once or every so many minutes.
- **When a page changes.** Vantage reads the page itself, every 5 minutes or more, and wakes the chat only with what changed.
- **When mail arrives** in the bot's mailbox, from anyone or from the senders you name.
- **When another service calls.** The routine gets its own address and key, shown under Settings, Routines:

```sh
curl -X POST https://your.domain/hooks/7 -H "Authorization: Bearer <key>" -d '{"order": 1042}'
```

The key also works as `?key=`, or as a GitHub webhook secret. What a page, mail or caller sends reaches the chat apart from your prompt, so Approve for me never mistakes it for your wish.

### Workflows

Once the bot has done a chore you will want again, ask it to save it as a workflow. It keeps the exact steps it took, and turns what changes from run to run, such as a name or a date, into blanks to fill in. A workflow runs step by step with no model, so it costs nothing and goes the same way every time.

Ask the bot to run one, have a routine run one ("run the backup workflow every night at 2"), or run one under Settings, Routines, Workflows, where you can also see its steps and delete it. Each step asks for permission like any other action. When a step fails during a routine, the chat wakes with what went wrong so the bot can finish the job, and you get an alert. Passwords and keys stay as their names, so a workflow never holds one.

## Bots

Under Settings, Bots. Each bot has its own name, personality, standing instructions, model for new chats, permissions and tools, and keeps its own facts and lessons. What one of them learns about you, all of them know. To start a chat with one, tap its face in the sidebar or pick it under the message box. Telegram, Slack and Discord talk to the first bot.

A bot hands a task to another with `bot_ask`. The other bot works on it in a chat of its own, which you can open and follow, and its answer wakes the chat that asked. A task passes from bot to bot three times at most, one chat asks other bots ten times an hour at most, and the chat a task lands in never has more freedom than the one that asked.

Deleting a bot moves its chats to the first bot that is left, and what it learned stays, for every bot. The last bot cannot be deleted.

## Add your own tools

Paste an MCP configuration under Settings, Tools, Advanced. For a plugin, copy a folder with an `index.ts` to the server, then install it:

```ts
export default {
  name: 'hello',
  setup({ setTools }) {
    setTools([{
      name: 'hello',
      description: 'Greet someone',
      safe: true, // runs without asking. Leave it out for anything that changes something.
      input: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      run: async ({ name }) => `Hello, ${name}`,
    }]);
  },
};
```

```sh
as-vantage podman cp /tmp/hello vantage:/data/plugins/   # full path, readable by everyone
as-vantage systemctl --user restart vantage
```

To ship plugins as part of a product, build an image on top of this one and put them in `/app/extensions`. Nothing in this repository has to change.

## Develop

```sh
npm ci
podman build -f deploy/Containerfile --target test -t vantage-test . && podman run --rm vantage-test
```

Run the tests in the container. The isolation and agent tests need its users, and they are skipped elsewhere. `deploy/deploy.sh` tests and builds on your machine, then installs the result on a server.

## License

[Apache 2.0](LICENSE). The typeface in `web/fonts` is a trimmed copy of [Mona Sans](https://github.com/github/mona-sans), renamed Vantage Sans as its [license](web/fonts/OFL.txt) asks of modified versions.
