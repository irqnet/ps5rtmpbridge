import { useState } from "react";
import { api } from "../api";
import type { AppConfig, RestreamerConfig } from "../types";
import { Button, Notice, Panel, Select, TextInput, Toggle } from "./ui";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

interface TestResult {
  version: string;
  channels: { id: string; name: string }[];
}

/** Optional: read the viewer count of the Restreamer channel the bridge pushes to. */
export function RestreamerSettings({ config, save }: { config: AppConfig; save: (partial: any) => Promise<void> }) {
  const [r, setR] = useState<RestreamerConfig>(config.restreamer);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const set = (patch: Partial<RestreamerConfig>) => {
    setR({ ...r, ...patch });
    setSaved(false);
  };

  const autoId = (() => {
    for (const t of config.output.targets) {
      if (!t.enabled) continue;
      const m = UUID_RE.exec(`${t.url}/${t.streamKey}`);
      if (m) return m[0].toLowerCase();
    }
    return "";
  })();

  const runTest = async () => {
    setTesting(true);
    setError(null);
    setTest(null);
    try {
      setTest(await api<TestResult>("POST", "/api/restreamer/test", { url: r.url, username: r.username, password: r.password }));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setTesting(false);
    }
  };

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await save({ restreamer: r });
      setSaved(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const autoName = test?.channels.find((c) => c.id === autoId)?.name;
  const channelOptions = [
    { value: "", label: autoId ? `From the RTMP target${autoName ? `: ${autoName}` : ` (${autoId.slice(0, 8)}…)`}` : "From the RTMP target (none found)" },
    ...(test?.channels ?? []).map((c) => ({ value: c.id, label: c.name ? `${c.name} (${c.id.slice(0, 8)}…)` : c.id })),
  ];
  if (r.channelId && !channelOptions.some((o) => o.value === r.channelId)) channelOptions.push({ value: r.channelId, label: r.channelId });

  return (
    <Panel title="Viewer count from Restreamer">
      <div className="flex flex-col gap-5">
        <Toggle
          label="Show viewers"
          hint="Reads how many people are watching your datarhei Restreamer channel (HLS, RTMP and SRT players). Optional."
          checked={r.enabled}
          onChange={(v) => set({ enabled: v })}
        />
        {r.enabled && (
          <>
            <TextInput
              label="Restreamer address"
              value={r.url}
              onChange={(e) => set({ url: e.target.value })}
              placeholder="http://192.168.1.10:8080"
              hint="The address you open the Restreamer UI with, without /ui."
              mono
              spellCheck={false}
              autoComplete="off"
            />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <TextInput label="Username" value={r.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" spellCheck={false} />
              <TextInput
                label="Password"
                type="password"
                value={r.password}
                onFocus={() => r.password === "****" && set({ password: "" })}
                onChange={(e) => set({ password: e.target.value })}
                autoComplete="new-password"
              />
            </div>
            <Select
              label="Channel"
              value={r.channelId}
              onChange={(e) => set({ channelId: e.target.value })}
              options={channelOptions}
              hint={test ? undefined : "Test the connection to pick from your Restreamer channels."}
            />
            {test && (
              <Notice tone="ok">
                Connected{test.version ? ` to Restreamer Core ${test.version}` : ""}. {test.channels.length} channel{test.channels.length === 1 ? "" : "s"} found.
              </Notice>
            )}
          </>
        )}
        {error && <Notice tone="error">{error}</Notice>}
        <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
          <Button variant="primary" onClick={submit} busy={saving} className="w-full sm:w-auto">
            Save
          </Button>
          {r.enabled && (
            <Button onClick={runTest} busy={testing} disabled={!r.url} className="w-full sm:w-auto">
              Test connection
            </Button>
          )}
          {saved && <span className="text-sm text-ready">Saved.</span>}
        </div>
      </div>
    </Panel>
  );
}
