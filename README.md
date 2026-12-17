# Vantage

A personal AI agent that runs around the clock on your own server. How it works: [ARCHITECTURE.md](ARCHITECTURE.md). Where it stands: [PROGRESS.md](PROGRESS.md).

## Deploy

You need Podman on your machine and root SSH access to a Debian or Ubuntu server.

```sh
VANTAGE_SSH='ssh -i ~/.ssh/key root@server' deploy/deploy.sh
```

This tests and builds locally, then installs or upgrades. If a new version does not become healthy, the previous one is put back.

## Open it

Vantage listens only on the server itself. Open a tunnel, then go to <http://127.0.0.1:18788>. Any free local port works.

```sh
ssh -i ~/.ssh/key -N -L 127.0.0.1:18788:127.0.0.1:8787 root@server
```

Print the access token on the server:

```sh
as-vantage podman secret inspect --showsecret --format '{{.SecretData}}' vantage-access-token
```

For access without a tunnel, point a domain at the server, put a TLS proxy such as Caddy in front of port 8787, and add `Environment=VANTAGE_ORIGIN=https://your.domain` to `deploy/vantage.container`. ChatGPT sign-in still returns to a `127.0.0.1` address. If that page does not load, paste its address into Settings.

## Run it

All on the server. `as-vantage` runs a command as the user that owns the container.

```sh
as-vantage podman logs -f vantage
as-vantage systemctl --user restart vantage
```

Back up while stopped. The archive holds your chats, and it is of no use without the master key, so keep that too, somewhere else.

```sh
as-vantage systemctl --user stop vantage
as-vantage podman volume export vantage-data | gzip > vantage-data.tar.gz
as-vantage systemctl --user start vantage
as-vantage podman secret inspect --showsecret --format '{{.SecretData}}' vantage-master-key
```

Restoring replaces everything Vantage holds now:

```sh
as-vantage systemctl --user stop vantage
as-vantage podman volume rm vantage-data && as-vantage podman volume create vantage-data
gunzip -c vantage-data.tar.gz | as-vantage podman volume import vantage-data -
as-vantage systemctl --user start vantage
```

On a new server, also recreate the `vantage-master-key` secret from your copy. Without it, saved credentials cannot be read.

## Use a Claude, Codex, Grok or Antigravity plan

Vantage can hand tasks to these vendors' own programs. Open a shell as the user that runs them:

```sh
as-vantage podman exec -it -u delegate -w /data/home/delegate -e HOME=/data/home/delegate \
  -e NPM_CONFIG_PREFIX=/data/home/delegate/.npm-global \
  -e PATH=/data/home/delegate/.local/bin:/data/home/delegate/.npm-global/bin:/usr/local/bin:/usr/bin:/bin \
  vantage bash
```

Install the ones you want and sign in:

```sh
npm install -g @anthropic-ai/claude-code && claude
npm install -g @openai/codex && codex login --device-auth
npm install -g @xai-official/grok && grok login --device-auth
curl -fsSL https://antigravity.google/cli/install.sh | bash && agy
```

Vantage notices within a minute, and new chats get a `delegate` tool. These programs then run with their approval prompts turned off, inside the container. They survive upgrades.

## Add tools

Paste an MCP configuration under Settings, Plugins. For a plugin, copy a folder with an `index.ts` to the server, then install it:

```ts
export default {
  name: 'hello',
  setup({ setTools }) {
    setTools([{
      name: 'hello',
      description: 'Greet someone',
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

## Develop

```sh
npm ci
podman build -f deploy/Containerfile --target test -t vantage-test . && podman run --rm vantage-test
```

Run the tests in the container. The isolation tests need its users, and they are skipped elsewhere.
