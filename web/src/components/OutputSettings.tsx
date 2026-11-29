import { useState } from "react";
import type { AppConfig, RtmpTarget } from "../types";
import { RestreamerSettings } from "./RestreamerSettings";
import { Button, Notice, Panel, Select, TextInput, Toggle } from "./ui";

function fullUrl(t: RtmpTarget): string {
  let u = t.url.replace(/\/+$/, "");
  if (t.streamKey) u += "/" + t.streamKey.replace(/^\/+/, "");
  if (t.query) u += (u.includes("?") ? "&" : "?") + t.query.replace(/^\?/, "");
  return u;
}

const urlOk = (u: string) => /^rtmps?:\/\/[^\s/]+(:\d+)?(\/\S*)?$/i.test(u);

function TargetEditor({ target, index, onChange }: { target: RtmpTarget; index: number; onChange: (t: RtmpTarget) => void }) {
  const [reveal, setReveal] = useState(false);
  const url = fullUrl(target);
  const invalid = target.enabled && !!target.url && !urlOk(url);
  return (
    <div className={`flex flex-col gap-4 rounded-xl border p-4 ${target.enabled ? "border-rule bg-raised" : "border-dashed border-rule"}`}>
      <Toggle
        label={index === 0 ? "Primary server" : "Secondary server"}
        hint={index === 0 ? "If this one drops, the output restarts and reconnects." : "Optional. If it drops, the primary keeps streaming."}
        checked={target.enabled}
        onChange={(v) => onChange({ ...target, enabled: v })}
      />
      {target.enabled && (
        <>
          <TextInput
            label="Server URL"
            value={target.url}
            onChange={(e) => onChange({ ...target, url: e.target.value })}
            placeholder="rtmp://127.0.0.1:1935/live"
            mono
            spellCheck={false}
            autoComplete="off"
          />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <TextInput
              label="Stream key"
              type={reveal ? "text" : "password"}
              value={target.streamKey}
              onChange={(e) => onChange({ ...target, streamKey: e.target.value })}
              placeholder="Optional"
              mono
              spellCheck={false}
              autoComplete="off"
            />
            <TextInput
              label="Query parameters"
              value={target.query}
              onChange={(e) => onChange({ ...target, query: e.target.value })}
              placeholder="token=…"
              mono
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 truncate font-mono text-xs text-dim" title={reveal ? url : undefined}>
              {target.url ? (reveal ? url : url.replace(target.streamKey, target.streamKey ? "••••" : "").replace(/(token|key)=[^&]+/gi, "$1=••••")) : "No URL yet"}
            </p>
            <Button variant="quiet" className="!px-2 !py-1 text-xs" onClick={() => setReveal(!reveal)}>
              {reveal ? "Hide secrets" : "Show full URL"}
            </Button>
          </div>
          {invalid && <Notice tone="error">This doesn't look like an rtmp:// or rtmps:// URL.</Notice>}
        </>
      )}
    </div>
  );
}

export function OutputSettings({ config, save }: { config: AppConfig; save: (partial: any) => Promise<void> }) {
  const [o, setO] = useState(config.output);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targets = [...o.targets];
  while (targets.length < 2) targets.push({ id: `new-${targets.length}`, name: targets.length ? "Secondary" : "Primary", enabled: false, url: "", streamKey: "", query: "" });

  const setTarget = (i: number, t: RtmpTarget) => {
    const next = [...targets];
    next[i] = t;
    setO({ ...o, targets: next });
    setSaved(false);
  };
  const set = (patch: Partial<AppConfig["output"]>) => {
    setO({ ...o, ...patch });
    setSaved(false);
  };

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await save({ output: { ...o, targets: targets.map((t) => ({ ...t, id: t.id.startsWith("new-") ? "" : t.id })) } });
      setSaved(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const hevcCopy = config.stream.codec === "hevc" && o.videoMode === "copy";

  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-[1.1fr_1fr]">
      <div className="flex flex-col gap-6">
      <Panel title="RTMP servers">
        <div className="flex flex-col gap-4">
          {targets.map((t, i) => (
            <TargetEditor key={t.id} target={t} index={i} onChange={(nt) => setTarget(i, nt)} />
          ))}
          <p className="text-xs leading-relaxed text-dim">
            For datarhei Restreamer, add a channel with the “RTMP server” video source and paste the push address it shows. With host networking on the same
            machine, use 127.0.0.1 as the host.
          </p>
        </div>
      </Panel>

      <RestreamerSettings config={config} save={save} />
      </div>

      <div className="flex flex-col gap-6">
        <Panel title="Encoding">
          <div className="flex flex-col gap-5">
            <Select
              label="Video"
              value={o.videoMode}
              onChange={(e) => set({ videoMode: e.target.value as "copy" | "transcode" })}
              options={[
                { value: "copy", label: "Pass through (no re-encoding)" },
                { value: "transcode", label: "Transcode to H.264" },
              ]}
              hint={
                o.videoMode === "copy"
                  ? "The PS5's video is forwarded untouched: near-zero CPU and no added latency."
                  : "Re-encodes with libx264. Costs CPU, but lets you lower bitrate or resolution, or turn HEVC into H.264."
              }
            />
            {hevcCopy && <Notice tone="warn">The PS5 is set to HEVC. Pass-through then needs an Enhanced-RTMP server. Pick transcoding or switch the PS5 to H.264.</Notice>}
            {o.videoMode === "transcode" && (
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
                <TextInput
                  label="Bitrate (kbit/s)"
                  type="number"
                  min={500}
                  max={50000}
                  step={250}
                  value={o.transcodeBitrate}
                  onChange={(e) => set({ transcodeBitrate: Number(e.target.value) })}
                />
                <Select
                  label="Output height"
                  value={o.transcodeHeight}
                  onChange={(e) => set({ transcodeHeight: Number(e.target.value) })}
                  options={[
                    { value: 0, label: "Same as PS5" },
                    { value: 1080, label: "1080p" },
                    { value: 720, label: "720p" },
                    { value: 540, label: "540p" },
                    { value: 360, label: "360p" },
                  ]}
                />
                <Select
                  label="x264 preset"
                  value={o.transcodePreset}
                  onChange={(e) => set({ transcodePreset: e.target.value })}
                  options={["ultrafast", "superfast", "veryfast", "faster", "fast", "medium"].map((p) => ({ value: p, label: p }))}
                />
              </div>
            )}
            <Select
              label="Audio"
              value={o.audioBitrate}
              onChange={(e) => set({ audioBitrate: Number(e.target.value) })}
              options={[
                { value: 128, label: "AAC 128 kbit/s" },
                { value: 160, label: "AAC 160 kbit/s" },
                { value: 192, label: "AAC 192 kbit/s" },
                { value: 256, label: "AAC 256 kbit/s" },
              ]}
              hint="The PS5 sends Opus. It is converted to AAC, which every RTMP server accepts."
            />
          </div>
        </Panel>

        <Panel title="When something drops">
          <div className="flex flex-col gap-5">
            <Toggle
              label="Reconnect automatically"
              hint="Retries when the PS5 or the RTMP server goes away, waiting longer after each failed attempt."
              checked={o.autoReconnect}
              onChange={(v) => set({ autoReconnect: v })}
            />
            <Toggle
              label="Wake the PS5 before connecting"
              hint="Sends a wakeup if the console is in rest mode and waits for it to boot."
              checked={o.autoWake}
              onChange={(v) => set({ autoWake: v })}
            />
            {o.autoReconnect && (
              <div className="grid grid-cols-2 gap-5">
                <TextInput
                  label="First retry after (s)"
                  type="number"
                  min={1}
                  max={300}
                  value={o.reconnectDelayMin}
                  onChange={(e) => set({ reconnectDelayMin: Number(e.target.value) })}
                />
                <TextInput
                  label="Longest wait (s)"
                  type="number"
                  min={1}
                  max={3600}
                  value={o.reconnectDelayMax}
                  onChange={(e) => set({ reconnectDelayMax: Number(e.target.value) })}
                />
              </div>
            )}
          </div>
        </Panel>

        {error && <Notice tone="error">{error}</Notice>}
        <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
          <Button variant="primary" onClick={submit} busy={saving} className="w-full sm:w-auto">
            Save output settings
          </Button>
          {saved && <span className="text-sm text-ready">Saved. Restart the pipeline to apply.</span>}
        </div>
      </div>
    </div>
  );
}
