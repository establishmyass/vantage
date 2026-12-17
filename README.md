# Vantage

A personal AI agent that runs around the clock on your own server. You talk to it in a web app. It uses the models you already pay for, works on long tasks by itself, and asks when a decision is yours.

- **Your models.** Claude, ChatGPT, Grok and Google AI plans, or API keys from Anthropic, OpenAI, xAI, Google, OpenRouter and any compatible server. Pick one, or let it choose for each chat.
- **One set of permissions.** Ask before you go, Approve for me, or Full access. The same rule covers the main chat and every agent it hands work to.
- **Built for long work.** No step limit and no time limit. It survives outages, restarts and used-up plans, and it notices when it goes in circles.
- **Plan usage in view.** 5-hour, daily and weekly limits with their reset times, as each plan reports them.

How it works: [ARCHITECTURE.md](ARCHITECTURE.md). What has been tested and what has not: [PROGRESS.md](PROGRESS.md).

## Install

You need a server with Debian 13, Ubuntu 24.04 or newer, and root access. For HTTPS, point a domain at it first and keep ports 80 and 443 free.

```sh
curl -fsSL https://raw.githubusercontent.com/establishmyass/vantage/main/install.sh | sudo bash
```

It asks for the domain, builds the image, gets a certificate through [Caddy](https://caddyserver.com), and asks how much the bot may do by itself and which models to connect. At the end it prints the address and your access token.

Run the same line again to update. Your data and settings stay, and if the new version does not start, the previous one is put back. To install without questions, set `VANTAGE_DOMAIN` first. The top of [install.sh](install.sh) lists the other settings.

Without a domain, Vantage listens on the server itself only. Open a tunnel and go to <http://127.0.0.1:8787>:

```sh
ssh -N -L 8787:127.0.0.1:8787 root@your-server
```

## Connect models

Under Settings, Models, or in the setup questions.

**Subscriptions** run through the maker's own program: Claude Code, Codex, Grok Build or Antigravity. Install it with one press, then sign in through the link it shows. Vantage never reads the password or the token. Read your plan's terms before you rely on this, above all if other people will use your server. [What each maker allows](ARCHITECTURE.md#subscription-plans) differs.

**API keys** are stored encrypted.

## Run it

All on the server. `as-vantage` runs a command as the user that owns the containers.

```sh
as-vantage podman exec vantage cat /run/secrets/vantage-access-token   # show the access token
as-vantage podman exec -it vantage node src/setup.ts                   # the setup questions again
as-vantage podman logs -f vantage
as-vantage systemctl --user restart vantage
```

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
```

## Add tools

Paste an MCP configuration under Settings, Plugins. For a plugin, copy a folder with an `index.ts` to the server, then install it:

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

[Apache 2.0](LICENSE)
