import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "config",
    title: "Paseo Sync",
    icon: "Settings",
    Component: SettingsScreen,
  });
}
