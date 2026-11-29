# Paseo Plugin Sync — diseño

Fecha: 2026-11-29 · Estado: aprobado

## Intención

La persona usa Paseo desde el celular contra tres daemons: Windows (`srv_windows`,
desktop-managed, `C:\Users\<user>\.paseo`, puerto 6767), WSL Ubuntu (`srv_wsl`,
standalone vía mise, `~/.paseo`, puerto 6768) y una Raspberry Pi con Paseo en Docker
(`srv_raspi`). En Paseo los plugins y sus settings de scope `host` viven en cada
daemon, sin sync nativo, y la app no cae a otro host cuando el elegido está offline. Hoy la
config de Sidebar+ (grupos, orden, colores) solo existe en Windows: si ese daemon se cae, el
celular la pierde.

**Principio rector (de la persona): los entornos tienen que ser idénticos.** Ante la duda,
se propaga; nada de excepciones "locales al host" salvo las imposibles físicamente.

Queremos que **los tres hosts tengan los mismos plugins, en la misma revisión, con los
mismos settings**, sin que la persona tenga que hacer nada a mano, para que cualquier host
que quede vivo sirva igual.

## Objetivos

1. Sincronizar los settings de **todos** los plugins (`<PASEO_HOME>/plugin-settings/**`),
   no solo Sidebar+.
2. Sincronizar el estado de instalación: qué plugins hay, de qué fuente, en qué revisión y
   si están habilitados. Incluye **propagar desinstalaciones**.
3. Funcionar sin intervención: al arrancar el daemon y cada N minutos; cambios locales se
   publican solos.
4. Tolerar que cualquier host esté caído: cada uno converge cuando vuelve.

## No objetivos

- Sincronizar `plugin-data/` (estado de runtime por host, ej. `better-paseo/turn-usage`).
- Sincronizar config del daemon (`config.json`), agentes, proyectos, credenciales.
- Merge fino de valores dentro de un documento de settings.
- UI rica. Alcanza con una pantalla de settings mínima y logs (`paseo plugin logs`).

## Anti-objetivos (sería un fracaso aunque "ande")

- Perder la config de Sidebar+ o cualquier otra: nada se sobrescribe ni borra sin backup.
- Loops: un host que reaplica y republica sus propios cambios para siempre.
- Borrar en cascada por error (un host recién instalado, vacío, que "propaga" que no hay
  plugins y desinstala todo en los otros).
- Romper el daemon o matar agentes: nunca reiniciar el daemon; solo `paseo plugin reload`.
- Esquivar o modificar la auth de la persona: nada de HTTPS con tokens, nada de crear o
  instalar claves SSH, no tocar `~/.ssh` ni git config global. El plugin usa el git y la
  auth que cada host ya tiene.
- Tocar la imagen o el compose de Docker de la Raspi (se hace en otra sesión).

## Restricciones

- Paseo 0.18.1 en Windows y WSL (Raspi: a verificar). Manifest
  `"requirements": { "paseo": ">=0.18.1" }`.
- Plugin de servidor (`index.server.ts`) más una pantalla de settings (`index.client.tsx`);
  corre sin sandbox con el usuario del daemon.
- La API de plugins no permite instalar plugins ni leer settings de otros plugins: se usa el
  CLI `paseo` (`plugin ls --json`, `add`, `update --ref/--version`, `remove`, `enable`,
  `disable`, `reload`) vía `execCommand` de `@getpaseo/plugin/server`, y archivos en disco.
- El formato en disco de settings (`plugin-settings/<plugin>/<doc>.json`,
  `{"version":N,"values":{...}}`) no está documentado: se trata como opaco (se copian los
  bytes) y puede cambiar en futuras versiones.
- Claves dentro de settings son globales (`[serverId, projectId]`, `hostColors` por
  serverId): se copian tal cual, sin traducción.
- Git debe estar disponible en cada host con acceso al repo de sync (privado). Verificado:
  Windows tiene `git 2.56` y `paseo.cmd`; WSL tiene `git 2.53` y `paseo`. Raspi/Docker sin
  verificar. La persona dice que git debería estar con acceso en cada host; se verifica en
  el setup con `git ls-remote` y, si falla, se para y se le explica.
- Toolchain del proyecto fijado en `mise.toml` del repo (node 26.13.0).

## Enfoques considerados

- **A. Plugin en cada daemon + repo Git privado (elegido).** Viaja con Paseo, deja historial
  (backup y auditoría), funciona con hosts caídos (el repo es el punto de encuentro). Costo:
  cada host necesita git y una credencial no interactiva.
- **B. Script externo (systemd timer / Task Scheduler).** Más fácil de depurar, pero requiere
  tocar servicios globales en cada host y cada SO se configura distinto.
- **C. Sin Git, vía API de hosts de Paseo.** Solo funciona con hosts conectados entre sí, sin
  historial, y leer settings de otros plugins por esa vía no está documentado.

La persona eligió **A**.

## Diseño

### Repos

Dos repos en GitHub de la persona, creados con el MCP de GitHub:

- **Código** (`paseo-plugin-sync`, **público**): el plugin, este proyecto. No contiene config
  ni datos de la persona. Cada host lo instala con `paseo plugin add git:<url> --ref <tag>`,
  sin necesitar credenciales.
- **Sync** (`paseo-sync-state`, **privado**): solo el estado sincronizado, con commits
  automáticos en `main`.

### Layout del repo de sync

```
plugins.json                 # estado deseado de instalaciones (con lápidas)
settings-index.json          # por settings doc: hash, updatedAt, updatedBy (o deleted)
settings/<plugin>/<doc>.json # copia byte a byte de plugin-settings/<plugin>/<doc>.json
hosts/<serverId>.json        # heartbeat: versión, errores, plugins no reproducibles
```

`plugins.json`:

```json
{
  "plugins": {
    "sidebar-plus": {
      "source": {
        "kind": "git",
        "registry": { "url": "https://plugins.paseo.sh", "id": "finly/sidebar-plus" },
        "remote": "https://github.com/finly/paseo-sidebar-plus.git",
        "pluginPath": "."
      },
      "revision": "5c95921928eb4e3e7a01f23114a7fa3281bdcba6",
      "enabled": true,
      "updatedAt": "2026-11-29T12:00:00Z",
      "updatedBy": "srv_windows"
    },
    "old-plugin": { "removed": true, "updatedAt": "...", "updatedBy": "..." }
  }
}
```

Desinstalaciones y borrados de settings se representan con **lápidas** (`removed: true` /
`deleted: true`), nunca borrando la entrada, para que un host que estuvo offline sepa qué
tiene que desinstalar o borrar.

### Ciclo de sync (por host)

Corre al iniciar el plugin y cada `intervalMinutes` (default 5), nunca dos a la vez. Además,
un debounce de 10 s disparado por `fs.watch` sobre `plugin-settings/`.

1. **Checkout local** del repo de sync en `<PASEO_HOME>/plugin-sync/state/` (clonado la
   primera vez). `git fetch` + `git reset --hard origin/main` a una copia limpia.
2. **Detectar cambios locales** comparando el estado actual del host (`paseo plugin ls
   --json` + `plugin-settings/`) contra la **última instantánea** de este host
   (`<PASEO_HOME>/plugin-sync/last-synced.json`). Solo lo que cambió respecto de la
   instantánea es "cambio local". Esto evita loops y la cascada de borrados (un host sin
   instantánea no publica ausencias). Un settings doc que estaba en la instantánea y ya no
   existe es un **borrado local** y se propaga.
3. **Resolver** por entrada (cada plugin, cada settings doc): si cambió local y remoto desde
   la instantánea, **gana el `updatedAt` más nuevo**; empate → gana el `serverId` mayor.
   Para settings, el `updatedAt` local es el mtime del archivo.
4. **Aplicar remoto → local**, en este orden: instalar, actualizar revisión,
   habilitar/deshabilitar, escribir settings (backup + escritura atómica), borrar settings
   (backup), desinstalar (backup de su carpeta de settings). Después, `paseo plugin reload
   <id>` una vez por plugin cuyos settings cambiaron. Como Paseo borra los settings al
   desinstalar, una desinstalación también marca `deleted` sus docs en el repo.
5. **Publicar local → remoto**: escribir lo local ganador en el checkout, heartbeat si
   corresponde, commit (autor `paseo-sync <serverId>` por `-c`, sin config global), `git
   push`. Si el push es rechazado, volver al paso 1 (máx. 3 intentos por ciclo).
6. Guardar la nueva instantánea. Una acción que falló no se marca como sincronizada: se
   reintenta el ciclo siguiente y nunca genera lápida.

### Primer arranque de un host

Sin instantánea, el host **no publica ausencias**: solo agrega lo que tiene y el repo no, y
aplica todo lo del repo (si difiere, gana el repo). Si el repo está vacío, se siembra con el
estado de ese host. Orden de alta: **Windows primero** (tiene la config de Sidebar+), después
WSL. La Raspi entra cuando su contenedor esté listo (otra sesión).

### Exclusiones

- El propio plugin (`paseo-sync`): no se instala/desinstala/actualiza a sí mismo y sus
  settings no se sincronizan.
- `plugin-data/` (estado de runtime, no configuración).
- Nada más: no hay lista de exclusión configurable.

### Settings del plugin (scope `host`)

`repo` (URL del repo de sync), `branch` (default `main`), `intervalMinutes` (default 5),
`dryRun` (default `true`: calcula y loguea el plan sin aplicar, sin push, sin instantánea),
`paused`, `paseoBin` (default `paseo`). Se editan en una pantalla de settings del plugin.

### Descubrimiento de entorno

- `PASEO_HOME`: env `PASEO_HOME` si existe; si no, derivado de la ruta de instalación del
  plugin (`<home>/plugins/<id>/...`); fallback `~/.paseo`.
- `serverId`: contenido de `<PASEO_HOME>/server-id`.
- Todos los comandos `paseo` llevan `--home <PASEO_HOME>`.

### Fallas

- Un error en un ciclo se loguea (prefijo `[paseo-sync]`), queda en el heartbeat cuando se
  puede, y no detiene el plugin; el siguiente ciclo reintenta.
- Sin auth git / sin red: el plugin sigue vivo, loguea un mensaje claro y no aplica nada.
- Una instalación o actualización que falla no bloquea el resto del ciclo.

### Decisiones del builder check

- **Secretos:** se sincroniza todo tal cual; la persona acepta que queden en el historial del
  repo privado.
- **Settings borrados en un host:** se propagan.
- **Fuentes de instalación:** se reinstala desde la identidad que da `plugin ls --json`:
  registro (`registry.id`), git (`remote` + `pluginPath`) o npm (`packageName`). Un plugin
  instalado desde una ruta local no se puede reproducir: se reporta como error visible en
  logs y en el heartbeat (no se ignora en silencio). Remotos git privados: se usan si el host
  tiene acceso; si no, falla solo ese plugin.
- **Revisiones:** last-writer-wins en git y npm, incluso si eso baja de versión.
- **Heartbeat:** se commitea solo si cambia algo relevante o como mucho una vez por día.

## Setup por host (con OK de la persona en cada paso)

1. Verificar `git` y `paseo` disponibles para el usuario del daemon.
2. Verificar acceso no interactivo: `git ls-remote <repo de sync>` desde el entorno del
   daemon. Si falla, parar y explicar qué falta; no tocar claves ni config de auth.
3. `paseo plugin add git:<repo-de-código> --ref <tag>`; configurar `repo` con el repo de sync.
4. Correr en `dryRun`, revisar logs con la persona, y recién ahí apagar `dryRun`.

Raspi/Docker: fuera de esta etapa. Para sumarla, el contenedor necesita `git`, el CLI
`paseo`, salida a GitHub con acceso al repo de sync y `PASEO_HOME` en un volumen
persistente. Eso se resuelve en otra sesión; acá no se toca la imagen ni el compose.

## A verificar durante la construcción

- Si los plugins toman en caliente un settings doc reescrito en disco o si `reload` alcanza.
- Si `paseo plugin add` instala sin TTY y si `--ref` acepta un SHA exacto para plugins de
  registro tipo git; si `update --version` fija la versión exacta en npm.
- Si escribir un settings doc con un `version` distinto al esperado dispara la migración o
  lo marca `invalid`.
- Cómo se comporta `fs.watch` recursivo sobre `plugin-settings/` en Windows.
