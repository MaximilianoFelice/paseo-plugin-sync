import { useCallback, useEffect, useState } from "react";
import { Text } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SidebarRow,
} from "@getpaseo/plugin/client/ui";
import { confirmDeletionsRpc, runNowRpc, statusRpc } from "../shared/rpc";

export const STATUS_SCREEN_ID = "status";
const REFRESH_MS = 5_000;

type StatusView = RpcOutput<typeof statusRpc>;

const STATUS_LABEL: Record<NonNullable<StatusView["lastRun"]>["status"], string> = {
  ok: "OK",
  "dry-run": "Simulación (dry run)",
  error: "Error",
};

function fmt(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function StatusSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="RefreshCw"
      active={currentScreen?.screenId === STATUS_SCREEN_ID}
      onPress={() => openScreen({ screenId: STATUS_SCREEN_ID })}
    />
  );
}

/** `openSettings` opens this plugin's settings screen (the client context's openSettings). */
export function makeStatusScreen(openSettings: () => void) {
  return function StatusScreen({ theme, layout }: PluginScreenProps) {
    const fetchStatus = useRpc(statusRpc);
    const runNow = useRpc(runNowRpc);
    const confirmDeletions = useRpc(confirmDeletionsRpc);
    const [confirmMsg, setConfirmMsg] = useState<string | null>(null);
    const [confirmError, setConfirmError] = useState<string | null>(null);
    const [confirming, setConfirming] = useState(false);
    const [view, setView] = useState<StatusView | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [runMsg, setRunMsg] = useState<string | null>(null);
    const [runError, setRunError] = useState<string | null>(null);
    const [requesting, setRequesting] = useState(false);

    const refresh = useCallback(async () => {
      try {
        setView(await fetchStatus({}));
        setError(null);
      } catch (e) {
        setError((e as Error)?.message ?? String(e));
      }
    }, [fetchStatus]);

    useEffect(() => {
      void refresh();
      const h = setInterval(() => void refresh(), REFRESH_MS);
      return () => clearInterval(h);
    }, [refresh]);

    const onRunNow = async () => {
      setRequesting(true);
      setRunMsg(null);
      setRunError(null);
      try {
        const r = await runNow({});
        if (r.started) setRunMsg("Sincronización solicitada.");
        else setRunError(`No se puede sincronizar: ${r.reason ?? "la sincronización está inactiva"}`);
        await refresh();
      } catch (e) {
        setRunError((e as Error)?.message ?? String(e));
      } finally {
        setRequesting(false);
      }
    };

    const onConfirmDeletions = async () => {
      setConfirming(true);
      setConfirmMsg(null);
      setConfirmError(null);
      try {
        const r = await confirmDeletions({});
        if (r.armed) setConfirmMsg("Confirmado: el próximo ciclo publicará estos borrados.");
        else setConfirmError(`No se pudo confirmar: ${r.reason ?? "sin borrados pendientes"}`);
        await refresh();
      } catch (e) {
        setConfirmError((e as Error)?.message ?? String(e));
      } finally {
        setConfirming(false);
      }
    };

    const padding = layout.compact ? 16 : 24;
    const mono = { color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 } as const;

    if (!view) {
      return (
        <ScrollView contentContainerStyle={{ padding }}>
          <SettingsSection title="Estado">
            <SettingsCard>
              <SettingsRow label={error ? "No se pudo leer el estado" : "Cargando estado…"} error={error} />
            </SettingsCard>
          </SettingsSection>
        </ScrollView>
      );
    }

    const { config, lastRun, pendingDeletions } = view;
    const stateLabel = view.running ? "Sincronizando…" : config.active ? "Activo" : "Inactivo";

    return (
      <ScrollView contentContainerStyle={{ padding, gap: 24 }}>
        <SettingsSection title="Estado">
          <SettingsCard>
            <SettingsRow
              label="Estado"
              hint={config.active ? undefined : config.inactiveReason}
              error={error ? `Última actualización fallida: ${error}` : null}
            >
              <Text style={{ color: theme.colors.foreground }}>{stateLabel}</Text>
            </SettingsRow>
            <SettingsRow label="Último ciclo" hint={lastRun ? `Inicio: ${fmt(lastRun.startedAt)}` : undefined} error={lastRun?.error ?? null}>
              <Text style={{ color: theme.colors.foreground }}>
                {lastRun ? `${STATUS_LABEL[lastRun.status]} · ${lastRun.actions} acción(es) · ${fmt(lastRun.finishedAt)}` : "Todavía no corrió"}
              </Text>
            </SettingsRow>
            <SettingsRow label="Próximo ciclo">
              <Text style={{ color: theme.colors.foreground }}>{config.active ? fmt(view.nextRunAt) : "—"}</Text>
            </SettingsRow>
            <SettingsRow label="Este host (server id)">
              <Text style={mono}>{view.serverId || "desconocido"}</Text>
            </SettingsRow>
            <SettingsAction
              label="Sincronizar ahora"
              hint={runMsg ?? "Corre un ciclo ya; si hay uno en curso, queda otro en cola."}
              error={runError}
              actionLabel={requesting ? "Solicitando…" : "Sincronizar ahora"}
              disabled={requesting || !config.active}
              onPress={() => void onRunNow()}
            />
          </SettingsCard>
        </SettingsSection>

        {pendingDeletions ? (
          <SettingsSection title="Borrados pendientes de confirmar">
            <SettingsCard>
              <SettingsRow
                label="Se bloquearon borrados masivos"
                hint="Este host dejó de ver muchos plugins o ajustes a la vez (por ejemplo, el daemon arrancando o una carpeta inaccesible). Para no borrarlos en todos los hosts, no se publicaron. Si los borraste a propósito, confirmalo."
              >
                <Text selectable style={mono}>
                  {[
                    pendingDeletions.plugins.length > 0 ? `Plugins: ${pendingDeletions.plugins.join(", ")}` : null,
                    pendingDeletions.settings.length > 0 ? `Ajustes: ${pendingDeletions.settings.join(", ")}` : null,
                  ]
                    .filter(Boolean)
                    .join("\n")}
                </Text>
              </SettingsRow>
              <SettingsAction
                label="Confirmar borrados"
                hint={confirmMsg ?? "El próximo ciclo los borrará de todos los hosts (con copia de respaldo local en cada uno)."}
                error={confirmError}
                actionLabel={confirming ? "Confirmando…" : "Confirmar borrados"}
                disabled={confirming || !config.active}
                onPress={() => void onConfirmDeletions()}
              />
            </SettingsCard>
          </SettingsSection>
        ) : null}

        <SettingsSection title="Último plan">
          <SettingsCard>
            {view.lastLog.length === 0 ? (
              <SettingsRow label="Sin registro del último ciclo" />
            ) : (
              <SettingsRow label={`${view.lastLog.length} línea(s)`}>
                <Text selectable style={mono}>{view.lastLog.join("\n")}</Text>
              </SettingsRow>
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Hosts">
          <SettingsCard>
            {view.hosts.length === 0 ? (
              <SettingsRow label="Sin heartbeats en el repositorio" hint="Aparecen después del primer ciclo de cada host." />
            ) : (
              view.hosts.map((h) => {
                const unrepro = Object.entries(h.unreproducible);
                return (
                  <SettingsRow
                    key={h.serverId}
                    label={h.serverId === view.serverId ? `${h.serverId} (este host)` : h.serverId}
                    hint={`Último heartbeat: ${fmt(h.updatedAt)}`}
                    error={h.lastError ?? null}
                  >
                    {unrepro.length > 0 ? (
                      <Text style={{ color: theme.colors.foreground }}>
                        {`No reproducibles: ${unrepro.map(([id, why]) => `${id} (${why})`).join(", ")}`}
                      </Text>
                    ) : null}
                  </SettingsRow>
                );
              })
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Configuración">
          <SettingsCard>
            <SettingsRow label="Repositorio">
              <Text style={mono}>{config.repo || "(sin configurar)"}</Text>
            </SettingsRow>
            <SettingsRow label="Rama">
              <Text style={{ color: theme.colors.foreground }}>{config.branch}</Text>
            </SettingsRow>
            <SettingsRow label="Intervalo">
              <Text style={{ color: theme.colors.foreground }}>{`${config.intervalMinutes} min`}</Text>
            </SettingsRow>
            <SettingsRow label="Dry run">
              <Text style={{ color: theme.colors.foreground }}>{config.dryRun ? "Sí" : "No"}</Text>
            </SettingsRow>
            <SettingsRow label="En pausa">
              <Text style={{ color: theme.colors.foreground }}>{config.paused ? "Sí" : "No"}</Text>
            </SettingsRow>
            <SettingsAction
              label="Editar configuración"
              hint="También en Ajustes → Plugins → Paseo Sync."
              actionLabel="Abrir ajustes"
              onPress={openSettings}
            />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  };
}
