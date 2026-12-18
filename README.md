# Vantage

A personal AI agent that runs around the clock on your own server. You talk to it in a web app. It uses the models you already pay for, works on long tasks by itself, and asks when a decision is yours.

- **Your models.** Claude, ChatGPT, Grok and Google AI plans, or API keys from Anthropic, OpenAI, xAI, Google, OpenRouter and any compatible server. Pick one, or let it choose for each chat.
- **One set of permissions.** Ask before you go, Approve for me, or Full access. The same rule covers the main chat and every agent it hands work to.
- **Built for long work.** No step limit and no time limit. It survives outages, restarts and used-up plans, and it notices when it goes in circles.
- **Plan usage in view.** How much of each 5-hour, daily and weekly limit is used and how much is left, with reset times, as each plan reports them.
- **Locked down.** Signing in takes the access token and a code from an authenticator app, and guessing gets slower with every miss. The installer turns on a firewall that lets in SSH and the web only.
- **Tools for making money.** Web search and reading, one mailbox, a real browser, stock trading through Alpaca (play money until you switch), Stripe payments and GitHub. Plus skills for researching opportunities, watching prices and launching a digital product, and the bot saves its own as it learns.
- **It tells you.** By email, webhook or text message, when it waits for your answer, hits an error or gets stuck, and when a watch it runs finds something.
- **Dark or light.** Blue-black or red on white, following your device unless you pick one.

How it works: [ARCHITECTURE.md](ARCHITECTURE.md). What has been tested and what has not: [PROGRESS.md](PROGRESS.md).

## Install

You need a server with Debian 13, Ubuntu 24.04 or newer, and root access. For HTTPS, point a domain at it first and keep ports 80 and 443 free.

```sh
curl -fsSL https://raw.githubusercontent.com/establishmyass/vantage/main/install.sh | sudo bash
```

It asks for the domain, builds the image, gets a certificate through [Caddy](https://caddyserver.com), and asks how much the bot may do by itself and which models to connect. At the end it shows your access token, a QR code for your authenticator app and ten recovery codes. Put them in a password manager. The recovery codes are shown only once.

It also sets up the server: a firewall that lets in SSH, HTTP and HTTPS only, automatic security updates, and kernel settings that ignore redirects and source routing. Rules you already had stay, and it lists them. SSH is left as it is. If it takes passwords, the installer says so, and the firewall turns away an address that keeps trying. Set `VANTAGE_FIREWALL=off` if you manage the firewall yourself.

Run the same line again to update. Your data and settings stay, and if the new version does not start, the previous one is put back. To install without questions, set `VANTAGE_DOMAIN` first. The top of [install.sh](install.sh) lists the other settings.

Without a domain, Vantage listens on the server itself only. Open a tunnel and go to <http://127.0.0.1:8787>:

```sh
ssh -N -L 8787:127.0.0.1:8787 root@your-server
```

## Connect models

Under Settings, Models, or in the setup questions.

**Subscriptions** run through the maker's own program: Claude Code, Codex, Grok Build or Antigravity. Install it with one press, then sign in through the link it shows. Vantage never sees your password. For Claude plan usage it reads the login Claude Code saved, without changing it, the way [Orca](https://github.com/stablyai/orca) does. Read your plan's terms before you rely on this, above all if other people will use your server. [What each maker allows](ARCHITECTURE.md#subscription-plans) differs.

**API keys** are stored encrypted.

## Alerts

Under Settings, Alerts. Each channel has a button to send a test.

- **Email** through any mail server. Many providers want an app password here.
- **Webhook**: a POST with JSON to any address. Slack and Discord show it as a message.
- **Text message** through [Twilio](https://www.twilio.com), with your Account SID, auth token and numbers.

An alert says what happened and links to the chat. Questions and approvals can include the command in question, so pick channels you trust with that.

## Run it

All on the server. `as-vantage` runs a command as the user that owns the containers.

```sh
as-vantage podman exec -it vantage node src/setup.ts --credentials     # the access token, and two-step sign-in if it is not set up
as-vantage podman exec -it vantage node src/setup.ts --new-2fa         # a new phone, or new recovery codes
as-vantage podman exec -it vantage node src/setup.ts                   # the setup questions again
as-vantage podman logs -f vantage
as-vantage systemctl --user restart vantage
```

### A new access token

If the token got out, replace it. Every browser has to sign in again.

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

- **Web search** works without a key by reading Bing's results page, which can turn a server away. A [Brave Search API](https://brave.com/search/api/) key makes it dependable. Pages come back as Markdown. Addresses on the server itself and its private network are refused, so a web page cannot point the bot at them.
- **Email**: one mailbox over IMAP and SMTP. Reading and searching run freely. Sending, moving and marking mail ask first unless the chat has full access. Many providers want an app password here.
- **Add-ons**, each a form instead of JSON:
  - **Browser**: [Playwright MCP](https://github.com/microsoft/playwright-mcp) with the Chromium in the image, for pages that need JavaScript, clicks or a login.
  - **Stock trading**: [Alpaca's MCP server](https://github.com/alpacahq/alpaca-mcp-server). It trades with play money. To trade real money, set `ALPACA_PAPER_TRADE` to `false` in the MCP configuration, knowing what that means.
  - **Payments**: [Stripe's MCP server](https://docs.stripe.com/mcp), with a restricted key.
  - **GitHub**: [GitHub's MCP server](https://github.com/github/github-mcp-server), with a personal access token.
- **Skills** in the [Agent Skills](https://agentskills.io/specification) format: a folder with a `SKILL.md`. Four come with Vantage. The bot saves its own in `/data/skills` when it works out a better way, and loads one before a task it fits.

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
