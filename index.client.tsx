import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/settings-screen";
import { makeStatusScreen, STATUS_SCREEN_ID, StatusSidebarItem } from "./client/status-screen";

const SETTINGS_SCREEN_ID = "config";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addSettingsScreen({
      id: SETTINGS_SCREEN_ID,
      title: "Paseo Sync",
      icon: "Settings",
      Component: SettingsScreen,
    }),
    client.addScreen({
      id: STATUS_SCREEN_ID,
      title: "Paseo Sync",
      Component: makeStatusScreen(() => client.openSettings(SETTINGS_SCREEN_ID)),
    }),
    client.addSidebarHeaderItem({ id: STATUS_SCREEN_ID, title: "Paseo Sync", Component: StatusSidebarItem }),
  ];
  return async () => {
    for (const c of cleanups.reverse()) await c();
  };
}
