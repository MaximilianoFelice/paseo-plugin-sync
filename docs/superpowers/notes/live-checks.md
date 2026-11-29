# Live checks (WSL daemon, Paseo 0.18.1, 2026-11-29)

## Installs without a TTY
- `paseo plugin add <owner/slug> </dev/null` installs without prompting. It prints a trust notice on stderr and a table on stdout. Exit 0.

## Registry plugins cannot be pinned
- `paseo plugin add finly/sidebar-plus --ref <sha>` →
  `Registry installs pin the reviewed revision. Drop --ref, or install from an explicit github:owner/repository source to choose a revision.` (exit 1)
- `paseo plugin update sidebar-plus --ref <sha>` → `Registry updates use only the reviewed registry pin` (exit 1)
- Same for npm registry plugins: `paseo plugin update mermaid --version 0.5.2` → same error.
- `paseo plugin update <id> --check` works: `up to date (<rev>)` or shows the target.
- A fresh registry install lands on the registry's current pin (sidebar-plus 5c95921…, mermaid 0.5.2, same as Windows today).

## Directory installs
- `paseo plugin install <dir>` → `installation.identity = { kind: "directory", path: "<dir>" }`, `source: null`, no `currentRevision`.
- `paseo plugin remove <id>` on a directory install keeps the directory.

## Settings files
- `plugin-settings/<plugin>/` does not exist until the plugin first saves; installing Sidebar+ alone did not create it.
- Copied Windows `groups.json`/`display.json` into WSL (backup in `~/.paseo/plugin-sync/backups/livecheck-*`). Hot pickup / reload: PENDING user check on the phone.
- Result: Sidebar+ did NOT pick up the copied files hot (app showed no groups). After `paseo plugin reload sidebar-plus` it showed them; the reload did not rewrite the files (hashes unchanged).
- Side effect seen: right after installing Sidebar+ on WSL, Windows `display.json` was rewritten (same content as the 02:29 snapshot). Cause unknown; likely the app saving cached values. Lesson: back up all hosts before any live step.

## Multi-host rendering (docs)
- "an item renders from the host of the screen the app shows. Off a host's screens, it uses the host last picked ... else the first host." So the sidebar switches host with the screen you look at; all instances need identical settings.
