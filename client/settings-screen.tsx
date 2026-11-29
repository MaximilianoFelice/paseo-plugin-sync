import { useEffect, useRef } from "react";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { syncSettings, type SyncSettings } from "../shared/settings";

/** Text fields save this long after the last keystroke, so the daemon doesn't restart sync per character. */
const TEXT_SAVE_DELAY_MS = 1_000;

export function SettingsScreen() {
  const state = useSettings(syncSettings);
  const latest = useRef(state);
  latest.current = state;
  const draft = useRef<Partial<SyncSettings>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const s = latest.current;
    const patch = draft.current;
    draft.current = {};
    if (s.status !== "ready" || Object.keys(patch).length === 0) return;
    void s.save({ ...s.values, ...patch }, s.revision);
  };
  useEffect(() => () => flush(), []);

  if (state.status === "loading") {
    return (
      <SettingsSection title="Paseo Sync">
        <SettingsCard>
          <SettingsRow label="Loading settings…" />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (state.status !== "ready") {
    return (
      <SettingsSection title="Paseo Sync">
        <SettingsCard>
          <SettingsRow label="Settings unavailable" error={state.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const { values } = state;
  /** Switches save immediately (together with any pending text edits). */
  const save = (patch: Partial<SyncSettings>) => {
    draft.current = { ...draft.current, ...patch };
    flush();
  };
  /** Text edits are batched and saved after TEXT_SAVE_DELAY_MS of quiet. */
  const saveLater = (patch: Partial<SyncSettings>) => {
    draft.current = { ...draft.current, ...patch };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, TEXT_SAVE_DELAY_MS);
  };
  const disabled = state.saving;

  return (
    <SettingsSection title="Paseo Sync">
      <SettingsCard>
        <SettingsInput
          label="Repository"
          hint="Git URL of the private sync repo. Empty disables sync."
          initialValue={values.repo}
          placeholder="git@github.com:me/paseo-sync-state.git"
          onChangeText={(repo) => saveLater({ repo: repo.trim() })}
        />
        <SettingsInput
          label="Branch"
          initialValue={values.branch}
          placeholder="main"
          onChangeText={(branch) => {
            const b = branch.trim();
            if (b !== "") saveLater({ branch: b });
          }}
        />
        <SettingsInput
          label="Interval (minutes)"
          hint="Minimum 1."
          initialValue={String(values.intervalMinutes)}
          placeholder="5"
          onChangeText={(text) => {
            const n = Number.parseInt(text, 10);
            if (Number.isInteger(n) && n >= 1) saveLater({ intervalMinutes: n });
          }}
        />
        <SettingsInput
          label="Paseo binary"
          initialValue={values.paseoBin}
          placeholder="paseo"
          onChangeText={(bin) => {
            const b = bin.trim();
            if (b !== "") saveLater({ paseoBin: b });
          }}
        />
        <SettingsSwitch
          label="Dry run"
          hint="Plan and log actions without changing anything."
          value={values.dryRun}
          disabled={disabled}
          onValueChange={(dryRun) => save({ dryRun })}
        />
        <SettingsSwitch
          label="Paused"
          value={values.paused}
          disabled={disabled}
          onValueChange={(paused) => save({ paused })}
          error={state.saveError}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
