# Paseo Plugin Sync — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Un plugin de Paseo de servidor (más una pantalla de settings mínima) que mantiene idénticos, entre daemons, los plugins instalados (fuente, revisión, habilitado) y todos sus settings, usando un repo Git privado como punto de encuentro.

**Architecture:** Cada ciclo: fetch del repo de sync → inventario local (CLI `paseo plugin ls --json` + archivos de `plugin-settings/`) → reconciliación pura contra la última instantánea del host (detecta cambios locales vs remotos, LWW) → aplicar remoto con backups vía CLI y fs → publicar local con commit+push. El núcleo (`reconcile`) es puro y concentra los tests; git, CLI y fs van detrás de interfaces inyectables.

**Tech Stack:** TypeScript, `@getpaseo/plugin` 0.18.1 (server: `execCommand`, `registerSettings`; client: `addSettingsScreen`, `useSettings`, `@getpaseo/plugin/client/ui`), zod 4, vitest, Node 26.13.0 vía `mise.toml` del proyecto, git CLI.

**Spec:** `docs/superpowers/specs/2026-11-29-paseo-plugin-sync-design.md`

## Global Constraints

- Principio: los entornos tienen que ser idénticos; ante la duda, se propaga. Sin lista de exclusión configurable.
- Únicas exclusiones: el propio plugin (`id` = `paseo-sync`) y `plugin-data/`.
- Manifest: `"requirements": { "paseo": ">=0.18.1" }`.
- Nunca reiniciar el daemon; solo `paseo plugin reload <id>`.
- Toda sobrescritura o borrado de settings y toda desinstalación hace backup previo en `<PASEO_HOME>/plugin-sync/backups/<timestamp>/<plugin>/…`.
- Escrituras de settings atómicas (tmp + rename).
- No tocar `~/.ssh`, git config global, claves ni auth. Git se invoca con `-c user.name=paseo-sync -c user.email=paseo-sync@<serverId>.local` por comando, sin escribir config.
- No tocar la imagen ni el compose de la Raspi.
- Todo comando `paseo` lleva `--home <PASEO_HOME>`.
- `dryRun` default `true`: con `dryRun` se calcula y loguea el plan, sin aplicar, sin push, sin escribir instantánea.
- Repos: código `paseo-plugin-sync` **público** (sin datos personales en código ni fixtures); sync `paseo-sync-state` **privado**, rama `main`.
- Cualquier instalación en un daemon, creación de repo o cambio fuera del proyecto: pedir OK explícito a la persona en ese momento.
- Antes de cualquier paso en vivo que pueda afectar a un host (instalar, recargar, escribir settings), backup de `plugin-settings/` de **todos** los hosts, no solo del que se toca. La app reacciona a cambios en otros hosts.
- Después de escribir settings de un plugin hay que `paseo plugin reload <id>`: Sidebar+ no toma en caliente un archivo cambiado (verificado).

## Review Focus

1. **Host nuevo con `plugin-settings/` vacío se suma** → no debe borrar nada en los demás (sin instantánea no se publican ausencias). Test en Task 4: `first boot never emits tombstones`.
2. **El propio sync escribe un settings doc y `fs.watch` dispara otro ciclo** → el ciclo siguiente produce un plan vacío (sin loop). Test en Task 4: `applied remote changes are not republished`.
3. **Falla una instalación o una escritura** (sin red, fuente privada sin acceso) → no se marca como sincronizada, se reintenta el próximo ciclo, no genera lápida y no hace que la revisión vieja del host le gane al remoto. Test en Task 4: `failed items keep previous snapshot`.
4. **Rutas de Windows** (`sidebar-plus\groups.json`) → las claves se normalizan a `/` y el mismo doc tiene la misma clave en todos los hosts. Test en Task 3: `normalizes windows separators`.
5. **Dos hosts empujan a la vez** → el push rechazado reintenta desde fetch (máx. 3) y no pierde el cambio local. Test en Task 7: `retries on rejected push`.

---

### Task 1: Scaffold del proyecto y verificaciones en vivo

**Files:**
- Create: `mise.toml`, `package.json`, `tsconfig.json`, `paseo-plugin.json`, `.gitignore`, `vitest.config.ts`, `index.server.ts` (stub), `index.client.tsx` (stub), `docs/superpowers/notes/live-checks.md`, `test/fixtures/ls-windows.json`

**Interfaces:**
- Produces: proyecto que typechequea (`npm run typecheck`) y corre tests (`npm test`).

- [ ] **Step 1:** `git init`; `mise.toml` con `[tools] node = "26.13.0"`. Base de `paseo plugin init` (tsconfig con `types: ["react","node"]`); `id` `paseo-sync`, `name` `"Paseo Sync"`, `requirements.paseo` `>=0.18.1`. devDeps `vitest`, `@types/node`; scripts `"test": "vitest run"`, `"typecheck": "tsc --noEmit"`. Fixture: salida real de `paseo --host localhost:6767 plugin ls --json` con el nombre de usuario reemplazado por `user`.
- [ ] **Step 2:** `mise exec -- npm install` y `mise exec -- npm run typecheck`. Expected: sin errores.
- [ ] **Step 3: Verificaciones en vivo (con OK de la persona).** Registrar resultados en `docs/superpowers/notes/live-checks.md`:
  - `paseo plugin add finly/sidebar-plus --ref 5c95921928eb4e3e7a01f23114a7fa3281bdcba6` sin TTY: ¿pide confirmación o instala? ¿Qué devuelve `ls --json`?
  - Para un plugin npm de registro: ¿`add owner/slug` + `update <id> --version <v>` deja la revisión exacta?
  - Con Sidebar+ corriendo: backup, copiar `groups.json`/`display.json` de Windows a `~/.paseo/plugin-settings/sidebar-plus/`, ver si la app lo refleja; luego `paseo plugin reload sidebar-plus`. ¿El plugin reescribe el archivo con su estado en memoria?
  - Qué `identity.kind` reporta una instalación desde directorio (instalar el stub, luego `paseo plugin remove paseo-sync`).
  - Si los resultados contradicen el diseño, parar y consultar a la persona.
- [ ] **Step 4:** Commit `chore: scaffold paseo-sync plugin`.

### Task 2: Entorno y wrapper del CLI

**Files:**
- Create: `server/env.ts`, `server/cli.ts`, `server/exec.ts`
- Test: `test/env.test.ts`, `test/cli.test.ts`

**Interfaces:**
- Produces:
  - `type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>` y `realExec: Exec` (sobre `execCommand` de `@getpaseo/plugin/server`).
  - `resolvePaseoHome(env: NodeJS.ProcessEnv, moduleDir: string, homedir: string): string` — `env.PASEO_HOME`; si no, el dir padre de `plugins` en `moduleDir` (`<home>/plugins/<id>/…`); si no, `<homedir>/.paseo`.
  - `readServerId(home: string): Promise<string>` — contenido de `<home>/server-id`, trim.
  - `class PaseoCli { constructor(exec: Exec, bin: string, home: string); ls(): Promise<unknown[]>; add(source: string, ref?: string): Promise<void>; update(id: string, t: { ref?: string; version?: string } | "latest"): Promise<void>; remove(id: string): Promise<void>; enable(id: string): Promise<void>; disable(id: string): Promise<void>; reload(id: string): Promise<void> }` — todos con `--home <home>`; `ls` usa `plugin ls --json`; `update(id, "latest")` usa `plugin update <id> --yes`; stdin cerrado (sin TTY). Flags exactos según `docs/superpowers/notes/live-checks.md`.

- [ ] **Step 1: Tests:** `resolvePaseoHome` prioriza `PASEO_HOME`; `moduleDir = "/h/.paseo/plugins/paseo-sync/abc/checkout/server"` → `/h/.paseo`; `C:\Users\m\.paseo\plugins\paseo-sync\x\checkout` → `C:\Users\m\.paseo`; sin match → `<homedir>/.paseo`. `PaseoCli` con `Exec` falso: `update("x",{ref:"abc"})` invoca `["--home", H, "plugin", "update", "x", "--ref", "abc"]` (orden según live-checks); `ls()` parsea el JSON de stdout.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS. Commit `feat: env discovery and paseo cli wrapper`.

### Task 3: Inventario local y formato del repo

**Files:**
- Create: `server/model.ts`, `server/inventory.ts`, `server/repo-files.ts`
- Test: `test/inventory.test.ts`, `test/repo-files.test.ts` (fixture `test/fixtures/ls-windows.json` de Task 1)

**Interfaces:**
- Produces (`server/model.ts`):
  ```ts
  type PluginSource = { kind: "git" | "npm"; registry?: { url: string; id: string }; remote?: string; packageName?: string; pluginPath: string };
  type LivePlugin = { source: PluginSource; revision: string; enabled: boolean };
  type PluginEntry = ((LivePlugin & { removed?: false }) | { removed: true }) & { updatedAt: string; updatedBy: string };
  type PluginsFile = { plugins: Record<string, PluginEntry> };
  type SettingsKey = string;               // "<plugin>/<doc>.json", siempre con "/"
  type LocalDoc = { hash: string; mtimeMs: number; bytes: Buffer };
  type SettingsIndexEntry = ({ hash: string; deleted?: false } | { deleted: true }) & { updatedAt: string; updatedBy: string };
  type SettingsIndex = Record<SettingsKey, SettingsIndexEntry>;
  type LocalInventory = { plugins: Record<string, LivePlugin>; unreproducible: Record<string, string>; settings: Record<SettingsKey, LocalDoc> };
  const SELF_ID = "paseo-sync";
  ```
  - `parsePluginList(json: unknown[]): Pick<LocalInventory, "plugins" | "unreproducible">` — usa `installation.identity` y `installation.currentRevision`; `kind` distinto de git/npm, o git sin `remote`, o npm sin `packageName` → `unreproducible[id] = "<motivo legible>"`; omite `SELF_ID`.
  - `scanSettings(home: string): Promise<Record<SettingsKey, LocalDoc>>` — recorre `<home>/plugin-settings/*/*.json`, omite `paseo-sync/`, sha256 hex de los bytes, claves con `/`; dir ausente → `{}`.
  - `sourceSpec(s: PluginSource): string` — registro → `registry.id`; git → `git:<remote>` + `:<pluginPath>` si `pluginPath !== "."`; npm → `npm:<packageName>`.
  - `isSafeKey(key: string): boolean` — exactamente `<segmento>/<segmento>.json`, sin `..`, sin separadores extra, no absoluta.
  - `repo-files.ts`: `readRepoState(dir): Promise<{ plugins: PluginsFile; index: SettingsIndex }>` (archivos ausentes → vacíos; JSON inválido → error que nombra el archivo); `writeRepoState(dir, plugins, index)`; `readRepoDoc(dir, key): Promise<Buffer>`; `writeRepoDoc(dir, key, bytes)`; `deleteRepoDoc(dir, key)` (idempotente). Las funciones con `key` tiran si `!isSafeKey(key)`. Layout: `plugins.json`, `settings-index.json`, `settings/<key>`, `hosts/<serverId>.json`.

- [ ] **Step 1: Tests:** con el fixture, `parsePluginList` devuelve 6 plugins, `sidebar-plus.revision === "5c95921928eb4e3e7a01f23114a7fa3281bdcba6"`, `mermaid.source.kind === "npm"` con `packageName "paseo-plugin-mermaid"`; entrada `kind: "directory"` → `unreproducible`; `paseo-sync` omitido. `scanSettings` en tmpdir con `sidebar-plus/groups.json` y `paseo-sync/config.json` → solo `sidebar-plus/groups.json`. `normalizes windows separators`: claves sin `\`. `isSafeKey` rechaza `../x/y.json`, `a/b/c.json`, `/a/b.json`, `a\\b.json`; `writeRepoDoc` con clave insegura tira. Round-trip de `writeRepoState`/`readRepoState`.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS. Commit `feat: local inventory and repo file layout`.

### Task 4: Reconciliación (núcleo puro)

**Files:**
- Create: `server/snapshot.ts`, `server/reconcile.ts`
- Test: `test/reconcile.test.ts`

**Interfaces:**
- Consumes: tipos de `server/model.ts`.
- Produces:
  ```ts
  type Snapshot = { plugins: Record<string, LivePlugin>; settings: Record<SettingsKey, string /* hash */> };
  type Action =
    | { type: "install"; id: string; plugin: LivePlugin }
    | { type: "update"; id: string; plugin: LivePlugin }
    | { type: "setEnabled"; id: string; enabled: boolean }
    | { type: "writeSettings"; key: SettingsKey; hash: string }
    | { type: "deleteSettings"; key: SettingsKey }
    | { type: "remove"; id: string };
  type Plan = { actions: Action[]; plugins: PluginsFile; index: SettingsIndex; publish: SettingsKey[]; unpublish: SettingsKey[]; base: Snapshot; nextSnapshot: Snapshot; changed: boolean };
  function reconcile(i: { snapshot: Snapshot | null; local: LocalInventory; remote: { plugins: PluginsFile; index: SettingsIndex }; now: string; serverId: string }): Plan;
  function finalizeSnapshot(plan: Plan, failed: Action[]): Snapshot;
  // snapshot.ts
  function readSnapshot(home: string): Promise<Snapshot | null>;   // <home>/plugin-sync/last-synced.json
  function writeSnapshot(home: string, s: Snapshot): Promise<void>;
  ```
- Reglas, por cada plugin id y cada settings key, excluyendo `SELF_ID`:
  - `localChanged`: con instantánea, el estado local difiere del de la instantánea (incluye ausencia local de algo que estaba → lápida / `deleted`). Sin instantánea: solo si existe local y el remoto no lo tiene (nunca ausencias).
  - `remoteChanged`: el remoto difiere de la instantánea (sin instantánea: siempre que difiera del local).
  - Solo local → publicar con `updatedAt = now` (plugins) o mtime ISO (settings). Solo remoto → acción de aplicar. Ambos → gana el `updatedAt` mayor; empate → gana el `serverId` mayor lexicográficamente. Sin instantánea y ambos presentes distintos → gana remoto.
  - Plugin con lápida remota → `remove` + `deleteSettings` de sus keys; plugin borrado localmente → lápida en `plugins` y `deleted` para sus keys en `index`.
  - `install` lleva `plugin.enabled`; la aplicación (Task 5) lo respeta sin una `setEnabled` aparte.
  - Orden de `actions`: install, update, setEnabled, writeSettings, deleteSettings, remove.
  - `base` = estado local de este host al empezar el ciclo (en forma de Snapshot). `nextSnapshot` = estado convergido esperado. `finalizeSnapshot` toma `nextSnapshot` y, para cada acción fallida, pone el valor de `base` de esa clave (ausente si no existía). Así el siguiente ciclo ve "remoto distinto de la instantánea, local igual" y reintenta, en vez de que el valor viejo del host parezca un cambio local y le gane al remoto.
  - `changed` = hay algo para publicar (plugins/index distintos del remoto o `publish`/`unpublish` no vacíos).

- [ ] **Step 1: Tests** (nombres exactos):
  - `first boot never emits tombstones` — snapshot null, local vacío, remoto con sidebar-plus y `sidebar-plus/groups.json` → `install` + `writeSettings`, ninguna lápida, `changed === false`.
  - `first boot seeds empty remote` — snapshot null, remoto vacío, local con 6 plugins y 2 docs → `plugins` con 6 entradas `updatedBy = serverId`, `publish` con 2 keys, `actions` vacío.
  - `local settings edit is published` / `remote settings edit is applied`.
  - `settings deletion propagates` — doc en snapshot, ausente en local → `index[key].deleted === true`, `unpublish` contiene key. Simétrico: `deleted` remoto → `deleteSettings`.
  - `uninstall propagates` — local sin `mermaid` que estaba en snapshot → `plugins.mermaid.removed === true`; remoto con lápida → `remove`.
  - `last writer wins` — ambos cambian `groups.json`; mtime local `2026-11-29T10:00Z`, remoto `11:00Z` → `writeSettings`; invertido → `publish`. Empate → decide `serverId`.
  - `downgrade applies` — remoto npm `0.5.1` más nuevo que local `0.5.2` → `update` a `0.5.1`.
  - `applied remote changes are not republished` — tras aplicar un plan, `reconcile` con `nextSnapshot` y el local resultante → `actions` vacío, `changed === false`.
  - `failed items keep previous snapshot` — `finalizeSnapshot` con un `install` fallido → el id no aparece en el snapshot; el siguiente `reconcile` vuelve a emitir `install` y no lápida. Igual con un `update` fallido en primer arranque: el siguiente ciclo vuelve a emitir `update` y no publica la revisión vieja.
  - `self is ignored` — `paseo-sync` en remoto o local nunca produce acciones.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS. Commit `feat: reconcile local and remote state`.

### Task 5: Aplicar acciones con backups

**Files:**
- Create: `server/apply.ts`
- Test: `test/apply.test.ts`

**Interfaces:**
- Consumes: `PaseoCli`, `Action`, `sourceSpec`, `readRepoDoc`, `isSafeKey`.
- Produces: `applyActions(a: { actions: Action[]; cli: PaseoCli; home: string; repoDir: string; stamp: string; log: (m: string) => void }): Promise<{ failed: Action[] }>`.
  - Fuente de registro (`source.registry` presente; ver `live-checks.md`: el registro no acepta `--ref`/`--version`): `install` = `cli.add(registry.id)` y, si la revisión instalada difiere de la pedida, `cli.update(id, "latest")`; `update` = `cli.update(id, "latest")`. Nunca pasar ref/version.
  - Git sin registro: `install` = `cli.add(sourceSpec(source), revision)`; `update` = `cli.update(id, { ref: revision })`.
  - npm sin registro: `install` = `cli.add(sourceSpec(source) + "@" + revision)`; `update` = `cli.update(id, { version: revision })`.
  - En todos los casos, si `!enabled` tras instalar, `cli.disable(id)`.
  - `setEnabled`: `enable`/`disable`.
  - `writeSettings`: backup del archivo existente a `<home>/plugin-sync/backups/<stamp>/<key>`, escribir bytes del repo vía tmp + rename; verificar sha256 == `hash` (si no, falla la acción).
  - `deleteSettings`: backup y borrar.
  - `remove`: backup de `<home>/plugin-settings/<id>/` completo (si existe), luego `cli.remove(id)`.
  - Al final, `cli.reload(id)` una vez por plugin con `writeSettings`/`deleteSettings` exitosos que siga instalado.
  - Cada acción en try/catch; la que falla va a `failed` y se loguea; las demás siguen.

- [ ] **Step 1: Tests** con tmpdirs y `PaseoCli` sobre `Exec` falso: write crea backup con el contenido previo y deja los bytes nuevos; hash distinto → `failed`; delete deja backup y borra; remove hace backup de la carpeta antes de llamar al CLI; un `install` que tira error queda en `failed` y el `writeSettings` siguiente igual corre; `install` de registro → solo `add <registry.id>` (sin ref/version); `install` npm sin registro deshabilitado → add `npm:pkg@ver` + disable; `update` de registro → `update <id> --yes`; `reload` una sola vez para dos docs del mismo plugin.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS. Commit `feat: apply sync actions with backups`.

### Task 6: Wrapper de git

**Files:**
- Create: `server/git.ts`
- Test: `test/git.test.ts`

**Interfaces:**
- Consumes: `Exec`.
- Produces: `class GitRepo { constructor(exec: Exec, dir: string, url: string, branch: string, serverId: string); sync(): Promise<void> /* clone si falta; fetch; si existe origin/<branch>: checkout + reset --hard + clean -fd; si no (repo vacío): rama huérfana <branch> limpia */; commitAll(message: string): Promise<boolean> /* false si no hay cambios */; push(): Promise<"ok" | "rejected"> }`. Commits con `-c user.name=paseo-sync -c user.email=paseo-sync@<serverId>.local`; `push origin HEAD:<branch>`; rechazo detectado por exit code + `/\[rejected\]|non-fast-forward|fetch first/i` en stderr (un `[remote rejected]` de hooks o ramas protegidas se propaga como error); comandos de red con `GIT_TERMINAL_PROMPT=0` y `LC_ALL=C`; commits con `-c commit.gpgsign=false`; otros errores se propagan.

- [ ] **Step 1: Tests** contra un repo bare local en tmpdir (git real, sin red): clone de repo vacío + commit + push crea `main`; dos clones, ambos commitean, el segundo `push()` devuelve `"rejected"`, tras `sync()` + recommit devuelve `"ok"`; `commitAll` sin cambios → `false`; env de test con `GIT_CONFIG_GLOBAL=/dev/null` y `GIT_CONFIG_NOSYSTEM=1`.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS. Commit `feat: git repo wrapper`.

### Task 7: Ciclo de sync

**Files:**
- Create: `server/cycle.ts`
- Test: `test/cycle.test.ts`

**Interfaces:**
- Consumes: todo lo anterior.
- Produces: `runCycle(d: { home: string; serverId: string; cli: PaseoCli; git: GitRepo; dryRun: boolean; now: () => Date; log: (m: string) => void }): Promise<{ status: "ok" | "dry-run" | "error"; actions: number; error?: string }>`.
  - Hasta 3 intentos: `git.sync()` → `readRepoState` → inventario (`parsePluginList(await cli.ls())` + `scanSettings`) → `readSnapshot` → `reconcile`. Si `dryRun`: loguear cada acción y publicación, devolver `"dry-run"`. Si no: `applyActions`; escribir en el repo `plugins`, `index`, docs de `publish` (bytes locales), borrar `unpublish`; `hosts/<serverId>.json` solo si cambió su contenido o pasaron 24 h (`{ unreproducible, lastError?, updatedAt }`); `commitAll`; `push`. `"rejected"` → siguiente intento. `"ok"` o sin cambios → `writeSnapshot(finalizeSnapshot(plan, failed))`.
  - Errores: atrapados, logueados, `status: "error"`; nunca tira.

- [ ] **Step 1: Tests** con un repo bare local, dos `home` en tmpdirs (A y B) y `PaseoCli` falsos que simulan `ls`/`add`/`update`/`remove` sobre estado en memoria: A siembra; B (vacío, primer arranque) instala lo de A y copia `sidebar-plus/groups.json`; B edita el doc → A lo recibe; A desinstala `mermaid` → B lo remueve; `retries on rejected push` (A y B empujan a la vez → ambos cambios llegan al repo); `dryRun` no modifica ni el repo remoto ni el home.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS. Commit `feat: sync cycle`.

### Task 8: Settings, scheduler y wiring

**Files:**
- Create: `shared/settings.ts`, `server/scheduler.ts`, `client/settings-screen.tsx`
- Modify: `index.server.ts`, `index.client.tsx`
- Test: `test/scheduler.test.ts`

**Interfaces:**
- Produces:
  - `shared/settings.ts`: `syncSettings = defineSettings({ id: "config", scope: "host", version: 1, schema: z.object({ repo: z.string().default(""), branch: z.string().default("main"), intervalMinutes: z.number().int().min(1).default(5), dryRun: z.boolean().default(true), paused: z.boolean().default(false), paseoBin: z.string().default("paseo") }) })`.
  - `startScheduler(o: { run: () => Promise<unknown>; intervalMs: number; watchDir: string; debounceMs: number; timers?: …; watch?: … }): () => void` — corre al inicio, cada `intervalMs`, y `debounceMs` (10 000) después de un evento de `fs.watch(watchDir, { recursive: true })`; nunca dos `run` a la vez (un disparo durante un `run` deja exactamente uno pendiente). Si `watchDir` no existe, sin watch.
  - `index.server.ts`: registra settings; con `ready`, `repo !== ""` y `!paused`, arma `PaseoCli`/`GitRepo` (repoDir `<home>/plugin-sync/state`) y arranca el scheduler; `subscribe` a cambios de settings → reinicia el scheduler; cleanup lo detiene. Logs con prefijo `[paseo-sync]`.
  - `client/settings-screen.tsx` + `index.client.tsx`: `client.addSettingsScreen({ id: "config", title: "Paseo Sync", icon: "Settings", Component })` con `SettingsInput` para `repo`, `branch`, `intervalMinutes`, `paseoBin` y `SettingsSwitch` para `dryRun`, `paused`, guardando con `save({...values, campo}, revision)`. Leer la sección de settings screens de https://paseo.sh/docs/plugins/reference.md y los tipos de `@getpaseo/plugin/client` antes de escribirlo.

- [ ] **Step 1: Tests** del scheduler con timers y watcher falsos: ejecuta al inicio; tres eventos en 2 s → un solo `run` 10 s después; un disparo durante un `run` → exactamente un `run` más al terminar; cleanup cancela timers y watcher.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS; `npm run typecheck` sin errores. Commit `feat: settings screen, scheduler and wiring`.

### Task 8b: Pantalla de estado en Paseo

Pedido de la persona: una sección propia del sync en Paseo para ver estado, configuración, etc.

**Files:**
- Create: `server/status.ts`, `shared/rpc.ts`, `client/status-screen.tsx`
- Modify: `server/scheduler.ts` (exponer `runNow`), `index.server.ts`, `index.client.tsx`
- Test: `test/status.test.ts`, `test/scheduler.test.ts`

**Interfaces:**
- `startScheduler` pasa a devolver `{ stop(): void; runNow(): void }` (`runNow` respeta "nunca dos a la vez": si hay un run en curso, deja uno pendiente).
- `class StatusStore { begin(at: Date): void; log(line: string): void; end(r: { status; actions; error? }, at: Date): void; setNext(at: Date | null): void; snapshot(cfg, hosts): StatusView }` — guarda el último resultado, si está corriendo, el próximo run y las líneas de log del último ciclo (máx. 200).
- `type StatusView = { running: boolean; lastRun?: { startedAt: string; finishedAt: string; status: "ok" | "dry-run" | "error"; actions: number; error?: string }; nextRunAt?: string; lastLog: string[]; config: { repo: string; branch: string; intervalMinutes: number; dryRun: boolean; paused: boolean; active: boolean; inactiveReason?: string }; serverId: string; hosts: { serverId: string; updatedAt?: string; lastError?: string; unreproducible: Record<string, string> }[] }`.
- `readHosts(repoDir: string): Promise<StatusView["hosts"]>` — lee `hosts/*.json` del checkout (ausente o inválido → se omite).
- `shared/rpc.ts`: contratos RPC del plugin (usar la API de `@getpaseo/plugin`, ver `rpc.d.ts`): `status` (sin input → `StatusView`) y `runNow` (sin input → `{ started: boolean; reason?: string }`; `false` si el sync está inactivo).
- `client/status-screen.tsx`: `client.addScreen({ id: "status", title: "Paseo Sync", Component })` y un ítem de sidebar que la abre (patrón `addSidebarHeaderItem` + `SidebarRow` del scaffold de `paseo plugin init`). Secciones: Estado, Último plan (las líneas de log del último ciclo), Hosts, Configuración (valores + acceso a la pantalla de settings), botón "Sincronizar ahora". Refresca el estado cada 5 s mientras está abierta.

- [ ] **Step 1: Tests:** `StatusStore` (begin → running true; end → lastRun con tiempos y running false; log acotado a 200 y reiniciado en cada begin); `readHosts` con un dir con dos heartbeats válidos y uno corrupto → 2; `runNow` del scheduler: dispara un run inmediato; durante un run deja exactamente uno pendiente; después de `stop` no hace nada.
- [ ] **Step 2:** → FAIL. **Step 3:** Implementar. **Step 4:** → PASS; typecheck sin errores. Commit `feat: status screen`.

### Task 9: Publicar repos y CI (autorizado por la persona)

- [ ] **Step 1:** Con OK de la persona, crear con el MCP de GitHub `paseo-plugin-sync` (público) y `paseo-sync-state` (privado, vacío). `README.md` corto y `OVERVIEW.md` (qué hace, que corre sin sandbox, que guarda todos los settings en el repo de sync).
- [ ] **Step 2:** `git remote add origin <url>`; push de `main`; tag `v0.1.0` y push del tag. Si el push falla por auth, parar y explicar; no cambiar a HTTPS ni tocar claves.
- [ ] **Step 3:** CI en `.github/workflows/ci.yml`: en push y PR, `npm ci`, `npm run typecheck`, `npm test` con la versión de node de `mise.toml`. En tags `v*`, además, crear un GitHub Release con las notas del tag.

### Task 10: Alta en Windows y WSL (la instala la persona)

La persona hace las instalaciones. El controlador prepara las instrucciones exactas, verifica en solo lectura (`plugin ls`, `plugin logs`, el repo de sync) y revisa el plan del modo prueba con ella.

Para cada host, en orden **Windows** (`--host localhost:6767`) y después **WSL**:

- [ ] **Step 1:** Verificar acceso no interactivo desde el entorno del daemon: `git ls-remote <url paseo-sync-state>` (Windows: vía `cmd.exe /c`). Si falla, parar y explicar qué falta.
- [ ] **Step 2:** Con OK, `paseo [--host …] plugin add github:<owner>/paseo-plugin-sync --ref v0.1.0`; configurar `repo` en la pantalla de settings (queda `dryRun: true`).
- [ ] **Step 3:** `paseo [--host …] plugin logs paseo-sync` → revisar el plan con la persona. En Windows debe sembrar el repo con 6 plugins y los 2 docs de Sidebar+; en WSL debe planear instalar lo que falte y escribir los 2 docs.
- [ ] **Step 4:** Con OK, apagar `dryRun`. Verificar: repo de sync con `plugins.json`, `settings-index.json`, `settings/sidebar-plus/{groups,display}.json`; en WSL `paseo plugin ls` igual a Windows (mismas revisiones) y `~/.paseo/plugin-settings/sidebar-plus/groups.json` con el mismo sha256 que Windows.
- [ ] **Step 5:** Prueba de punta a punta: cambiar un grupo de Sidebar+ desde el celular contra WSL, esperar un ciclo, verificar el cambio en Windows. Anotar en `live-checks.md` y commit.
