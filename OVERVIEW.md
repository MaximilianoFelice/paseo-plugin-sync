# Paseo Sync

Keeps your Paseo hosts identical: the same plugins, at the same revision, enabled the same way, with the same settings. If one daemon goes down, any other host you open shows the same sidebar, groups and preferences.

## How it works

Install it on every daemon you use and point all of them at the same **private** Git repository. Every few minutes (and shortly after a settings file changes) each host:

1. pulls the repository,
2. applies what other hosts changed — installs, updates, enables/disables, uninstalls plugins, and writes or deletes their settings files (always backing up the previous file first),
3. publishes what changed locally.

Conflicts are resolved by the most recent change. Uninstalls and deleted settings propagate too. A host joining for the first time adopts what is already in the repository and never deletes anything elsewhere.

## Setup

- Git must be available to the daemon, with non-interactive access to your sync repository (SSH key in an agent the daemon can reach, or a credential helper). The plugin never changes your Git or SSH configuration.
- Open **Settings → Plugins → Paseo Sync**, enter the repository URL and leave **Dry run** on. Check the plan on the **Paseo Sync** screen, then turn Dry run off.

## What it reads and writes

- Reads `paseo plugin ls` and every file under `plugin-settings/` on each daemon. It does not sync `plugin-data/`, agents, projects or daemon configuration.
- Everything is stored in your repository's history, including any secrets plugins keep in their settings. Use a private repository.
- Backups of overwritten or deleted settings go to `plugin-sync/backups/` inside the Paseo home.
- If a single cycle would delete more than half of what is synced, it stops and asks you to confirm on the Paseo Sync screen.

## Limits

- Registry plugins always install the revision the registry has reviewed, so hosts converge on the latest reviewed revision; they cannot be pinned or downgraded.
- Plugins installed from a local directory cannot be reproduced on other hosts; they are reported on the Paseo Sync screen.
- Plugin code runs unsandboxed with the daemon user's access. Requires Paseo 0.18.1 or later.
