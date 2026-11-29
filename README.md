# paseo-sync

A [Paseo](https://paseo.sh) plugin that keeps installed plugins and all plugin settings identical across your Paseo daemons, using a private Git repository as the meeting point. See [OVERVIEW.md](OVERVIEW.md) for what it does from a user's point of view.

## Install

On each daemon:

```sh
paseo plugin add github:MaximilianoFelice/paseo-plugin-sync --ref v0.1.0
```

Then set the sync repository URL in **Settings → Plugins → Paseo Sync** and review the dry-run plan on the **Paseo Sync** screen before turning dry run off.

## Development

Tooling is pinned in `mise.toml`.

```sh
mise install
npm ci
npm run typecheck
npm test
```

Design and plan live in `docs/superpowers/`. Observed Paseo CLI behaviour is recorded in `docs/superpowers/notes/live-checks.md`.

## License

MIT
