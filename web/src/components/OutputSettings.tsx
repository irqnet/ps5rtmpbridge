import { useState } from "react";
import { MAX_TARGETS, PLATFORMS, PLATFORM_ORDER, fullUrl, newTarget, urlOk } from "../platforms";
import type { AppConfig, Platform, RtmpTarget } from "../types";
import { RestreamerSettings } from "./RestreamerSettings";
import { Button, Notice, Panel, Select, TextInput, Toggle } from "./ui";

function TargetEditor({
  target,
  sourceKbps,
  onChange,
  onRemove,
}: {
  target: RtmpTarget;
  sourceKbps: number;
  onChange: (t: RtmpTarget) => void;
  onRemove: () => void;
}) {
  const [reveal, setReveal] = useState(false);
  const info = PLATFORMS[target.platform];
  const url = fullUrl(target);
  const invalid = target.enabled && !!target.url && !urlOk(url);
  const tc = target.transcode;
  const sendsKbps = tc.enabled ? tc.bitrate : sourceKbps;
  const tooMuch = !!info.maxKbps && sendsKbps > info.maxKbps;

  const setPlatform = (p: Platform) => {
    const prev = PLATFORMS[target.platform];
    const next = PLATFORMS[p];
    const keepUrl = target.url && target.url !== prev.url;
    const keepName = target.name && target.name !== prev.label && target.name !== "RTMP";
    const sugg = p === "instagram" ? next.suggest : undefined;
    onChange({
      ...target,
      platform: p,
      url: keepUrl ? target.url : next.url,
      name: keepName ? target.name : p === "custom" ? "RTMP" : next.label,
      transcode: sugg && !tc.enabled ? { enabled: true, ...sugg } : tc,
    });
  };

  return (
    <div className={`flex flex-col gap-4 rounded-xl border p-4 ${target.enabled ? "border-rule bg-raised" : "border-dashed border-rule"}`}>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
        <Select
          label="Platform"
          value={target.platform}
          onChange={(e) => setPlatform(e.target.value as Platform)}
          options={PLATFORM_ORDER.map((p) => ({ value: p, label: PLATFORMS[p].label }))}
        />
        <TextInput label="Name" value={target.name} onChange={(e) => onChange({ ...target, name: e.target.value })} maxLength={64} />
      </div>
      <Toggle
        label="Stream to this target"
        hint="Every target connects and reconnects on its own. If one drops, the others keep streaming."
        checked={target.enabled}
        onChange={(v) => onChange({ ...target, enabled: v })}
      />
      {target.enabled && (
        <>
          <TextInput
            label={target.platform === "instagram" ? "Stream URL (from Live Producer)" : "Server URL"}
            value={target.url}
            onChange={(e) => onChange({ ...target, url: e.target.value })}
            placeholder={target.platform === "instagram" ? "rtmps://…" : "rtmp://127.0.0.1:1935/live"}
            hint={
              target.platform !== "custom" && info.url && target.url !== info.url ? (
                <button type="button" className="text-signal underline underline-offset-2" onClick={() => onChange({ ...target, url: info.url })}>
                  Use the {info.label} default
                </button>
              ) : target.platform === "custom" ? (
                "rtmp:// or rtmps:// (TLS)."
              ) : undefined
            }
            mono
            spellCheck={false}
            autoComplete="off"
          />
          <div className={`grid grid-cols-1 gap-4 ${target.platform === "custom" ? "sm:grid-cols-2" : ""}`}>
            <TextInput
              label="Stream key"
              type={reveal ? "text" : "password"}
              value={target.streamKey}
              onChange={(e) => onChange({ ...target, streamKey: e.target.value })}
              placeholder={target.platform === "custom" ? "Optional" : undefined}
              hint={
                <>
                  {info.keyHelp}{" "}
                  {info.keyLink && (
                    <a href={info.keyLink} target="_blank" rel="noreferrer" className="text-signal underline underline-offset-2">
                      Open
                    </a>
                  )}
                </>
              }
              mono
              spellCheck={false}
              autoComplete="off"
            />
            {target.platform === "custom" && (
              <TextInput
                label="Query parameters"
                value={target.query}
                onChange={(e) => onChange({ ...target, query: e.target.value })}
                placeholder="token=…"
                mono
                spellCheck={false}
                autoComplete="off"
              />
            )}
          </div>
          {target.platform === "instagram" && (
            <Notice tone="info">
              Instagram needs a professional account and a new URL and key for every live. Paste both, save, and press Reconnect on this target in the
              dashboard. Instagram shows video 9:16, so a landscape PS5 picture is cropped at the sides.
            </Notice>
          )}
          <Toggle
            label="Own video quality for this target"
            hint="Re-encodes just for this target, e.g. to stay under a platform's bitrate limit. Costs CPU for each target that uses it."
            checked={tc.enabled}
            onChange={(v) => onChange({ ...target, transcode: { ...tc, enabled: v } })}
          />
          {tc.enabled && (
            <div className="grid grid-cols-2 gap-4">
              <TextInput
                label="Bitrate (kbit/s)"
                type="number"
                min={500}
                max={50000}
                step={250}
                value={tc.bitrate}
                onChange={(e) => onChange({ ...target, transcode: { ...tc, bitrate: Number(e.target.value) } })}
              />
              <Select
                label="Height"
                value={tc.height}
                onChange={(e) => onChange({ ...target, transcode: { ...tc, height: Number(e.target.value) } })}
                options={[
                  { value: 0, label: "Same as input" },
                  { value: 1080, label: "1080p" },
                  { value: 720, label: "720p" },
                  { value: 540, label: "540p" },
                  { value: 360, label: "360p" },
                ]}
              />
            </div>
          )}
          {tooMuch && (
            <Notice tone="warn">
              {info.label} takes at most about {info.maxKbps!.toLocaleString()} kbit/s, but this target would get {sendsKbps.toLocaleString()} kbit/s.{" "}
              {!tc.enabled && info.suggest && (
                <button
                  type="button"
                  className="font-medium text-signal underline underline-offset-2"
                  onClick={() => onChange({ ...target, transcode: { enabled: true, ...info.suggest! } })}
                >
                  Re-encode at {info.suggest.bitrate.toLocaleString()} kbit/s{info.suggest.height ? `, ${info.suggest.height}p` : ""}
                </button>
              )}
            </Notice>
          )}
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
      <div className="flex justify-end">
        <Button variant="quiet" className="!px-2 !py-1 text-xs" onClick={onRemove}>
          Remove target
        </Button>
      </div>
    </div>
  );
}

export function OutputSettings({ config, save }: { config: AppConfig; save: (partial: any) => Promise<void> }) {
  const [o, setO] = useState(config.output);
  const [kfi, setKfi] = useState(config.stream.keyframeInterval ?? -1);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targets = o.targets;
  const setTargets = (next: RtmpTarget[]) => {
    setO({ ...o, targets: next });
    setSaved(false);
  };
  const setTarget = (i: number, t: RtmpTarget) => setTargets(targets.map((x, j) => (j === i ? t : x)));
  const sourceKbps = o.videoMode === "transcode" ? o.transcodeBitrate : config.stream.bitrate;
  const autoKfi = o.videoMode === "copy" && targets.some((t) => t.enabled && t.platform !== "custom" && !t.transcode.enabled);
  const set = (patch: Partial<AppConfig["output"]>) => {
    setO({ ...o, ...patch });
    setSaved(false);
  };

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await save({
        output: { ...o, targets: targets.map((t) => ({ ...t, id: t.id.startsWith("new-") ? "" : t.id })) },
        stream: { keyframeInterval: kfi },
      });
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
      <Panel title="Where to stream">
        <div className="flex flex-col gap-4">
          {targets.length === 0 && <p className="text-sm text-dim">No targets yet. Add Twitch, YouTube, Instagram or any RTMP server.</p>}
          {targets.map((t, i) => (
            <TargetEditor
              key={t.id}
              target={t}
              sourceKbps={sourceKbps}
              onChange={(nt) => setTarget(i, nt)}
              onRemove={() => setTargets(targets.filter((_, j) => j !== i))}
            />
          ))}
          {targets.length < MAX_TARGETS && (
            <div className="flex flex-wrap gap-2">
              {PLATFORM_ORDER.map((p) => (
                <Button key={p} onClick={() => setTargets([...targets, newTarget(p, targets)])}>
                  + {PLATFORMS[p].label}
                </Button>
              ))}
            </div>
          )}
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
            <Select
              label="Keyframes from the PS5"
              value={kfi}
              onChange={(e) => {
                setKfi(Number(e.target.value));
                setSaved(false);
              }}
              options={[
                { value: -1, label: `Automatic (now: ${autoKfi ? "every 2 s" : "off"})` },
                { value: 0, label: "Only when needed" },
                { value: 1, label: "Every second" },
                { value: 2, label: "Every 2 seconds" },
                { value: 4, label: "Every 4 seconds" },
              ]}
              hint="Twitch, YouTube and Instagram expect a keyframe every 2 to 4 seconds. The PS5 sends them only on request, so with pass-through the bridge asks for them. Automatic does this when a platform target gets the PS5's video untouched."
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
