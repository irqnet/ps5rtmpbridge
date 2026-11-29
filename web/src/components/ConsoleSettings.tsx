import { useState } from "react";
import { api } from "../api";
import type { AppConfig, DiscoveredHost, Status } from "../types";
import { Button, Notice, Panel, Select, Tally, TextInput } from "./ui";

/** Accept the Base64 Account-ID, or the decimal number some tools show, and return Base64. */
export function normalizeAccountId(input: string): string | null {
  const v = input.trim();
  if (/^[A-Za-z0-9+/]{11}=$/.test(v)) return v;
  if (/^\d{1,20}$/.test(v)) {
    let n = BigInt(v);
    if (n >= 1n << 64n) return null;
    const bytes = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
      bytes[i] = Number(n & 0xffn);
      n >>= 8n;
    }
    return btoa(String.fromCharCode(...bytes));
  }
  return null;
}

function Discovery({ host, onPick }: { host: string; onPick: (h: DiscoveredHost) => void }) {
  const [busy, setBusy] = useState(false);
  const [hosts, setHosts] = useState<DiscoveredHost[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const scan = async (target?: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ hosts: DiscoveredHost[] }>("POST", "/api/discover", target ? { host: target } : {});
      setHosts(r.hosts);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => scan()} busy={busy}>
          Scan the local network
        </Button>
        {host && (
          <Button variant="quiet" onClick={() => scan(host)} disabled={busy}>
            Check {host}
          </Button>
        )}
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {hosts && hosts.length === 0 && (
        <Notice tone="warn">
          No console answered. A broadcast scan only reaches your own subnet and needs host networking. For a PS5 in another VLAN, type its IP address
          below.
        </Notice>
      )}
      {hosts && hosts.length > 0 && (
        <ul className="divide-y divide-rule rounded-xl border border-rule">
          {hosts.map((h) => (
            <li key={h.host} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <Tally tone={h.state === "ready" ? "ready" : h.state === "standby" ? "standby" : "off"} label={h.state} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">
                    {h.name || "PlayStation"} <span className="font-normal text-dim">{h.ps5 ? "PS5" : "PS4"}</span>
                  </p>
                  <p className="truncate text-xs text-dim">
                    {h.host}, {h.state === "standby" ? "in rest mode" : h.state === "ready" ? "awake" : "state unknown"}
                    {h.running_app ? `, running ${h.running_app}` : ""}
                  </p>
                </div>
              </div>
              <Button variant="outline" className="!py-1.5" onClick={() => onPick(h)} disabled={!h.ps5}>
                Use this console
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Pairing({ config, onDone }: { config: AppConfig; onDone: () => void }) {
  const [host, setHost] = useState(config.ps5.host);
  const [account, setAccount] = useState(config.ps5.psnAccountId);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const accountB64 = normalizeAccountId(account);
  const pinOk = /^\d{8}$/.test(pin.replace(/\s/g, ""));

  const pair = async () => {
    setBusy(true);
    setError(null);
    setOk(null);
    try {
      const r = await api<{ nickname: string }>("POST", "/api/register", { host: host.trim(), accountId: accountB64, pin: pin.replace(/\s/g, "") });
      setOk(`Paired with ${r.nickname || host}. You can start streaming now.`);
      setPin("");
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ol className="flex flex-col gap-6">
      <li className="flex gap-4">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-rule text-sm text-dim">1</span>
        <div className="flex flex-1 flex-col gap-3">
          <TextInput
            label="PS5 IP address"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="192.168.1.50"
            inputMode="decimal"
            autoComplete="off"
            mono
            hint="Give the PS5 a fixed IP (DHCP reservation) so the bridge always finds it."
          />
        </div>
      </li>
      <li className="flex gap-4">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-rule text-sm text-dim">2</span>
        <div className="flex flex-1 flex-col gap-3">
          <TextInput
            label="PSN Account-ID"
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            placeholder="AbCdEfGhIjk="
            autoComplete="off"
            spellCheck={false}
            mono
            hint={
              <>
                Best use a second PSN user that exists on the PS5 only for the bridge: if the bridge uses the account you play with, picking up your
                controller can end its session. The 8-byte account number of that PSN user, as Base64 (12 characters ending in “=”). A decimal account number is
                converted automatically. To look it up, sign in through the PSN login in chiaki-ng's console registration on a desktop (“Get Account
                ID”), or run scripts/psn-account-id.py from the chiaki-ng repository.
                {account && !accountB64 && <span className="mt-1 block text-live">This is neither a Base64 Account-ID nor a decimal account number.</span>}
                {account && accountB64 && accountB64 !== account.trim() && <span className="mt-1 block text-ready">Will be sent as {accountB64}</span>}
              </>
            }
          />
        </div>
      </li>
      <li className="flex gap-4">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-rule text-sm text-dim">3</span>
        <div className="flex flex-1 flex-col gap-3">
          <TextInput
            label="Pairing PIN"
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/[^\d\s]/g, "").slice(0, 10))}
            placeholder="12345678"
            inputMode="numeric"
            autoComplete="one-time-code"
            mono
            hint="On the PS5: Settings, System, Remote Play, Pair Device. The 8-digit code is valid for a few minutes."
          />
          {error && <Notice tone="error">{error}</Notice>}
          {ok && <Notice tone="ok">{ok}</Notice>}
          <div>
            <Button variant="primary" className="w-full sm:w-auto" onClick={pair} busy={busy} disabled={!host.trim() || !accountB64 || !pinOk}>
              Pair PS5
            </Button>
          </div>
        </div>
      </li>
    </ol>
  );
}

export function ConsoleSettings({
  config,
  status,
  save,
  reload,
}: {
  config: AppConfig;
  status: Status;
  save: (partial: any) => Promise<void>;
  reload: () => Promise<void>;
}) {
  const [stream, setStream] = useState(config.stream);
  const [loginPin, setLoginPin] = useState(config.ps5.loginPin);
  const [host, setHost] = useState(config.ps5.host);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [showPair, setShowPair] = useState(!config.ps5.registration);
  const reg = config.ps5.registration;

  const saveAll = async () => {
    setSaving(true);
    setSaved(false);
    try {
      await save({ stream, ps5: { loginPin, host: host.trim() } });
      setSaved(true);
    } finally {
      setSaving(false);
    }
  };

  const unpair = async () => {
    await api("DELETE", "/api/register");
    await reload();
    setShowPair(true);
  };

  const bitrateDefault = { 360: 2000, 540: 6000, 720: 10000, 1080: 15000 }[stream.resolution];

  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-[1.1fr_1fr]">
      <div className="flex flex-col gap-6">
        <Panel title="Find your PS5">
          <Discovery
            host={config.ps5.host}
            onPick={async (h) => {
              setHost(h.host);
              await save({ ps5: { host: h.host, name: h.name } });
            }}
          />
        </Panel>

        <Panel
          title={reg ? "Pairing" : "Pair this bridge with your PS5"}
          aside={
            reg && !showPair ? (
              <Button variant="quiet" className="!py-1 text-xs" onClick={() => setShowPair(true)}>
                Pair again
              </Button>
            ) : undefined
          }
        >
          {reg && !showPair ? (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-3">
                <Tally tone="ready" />
                <div>
                  <p className="text-sm font-medium">Paired with {reg.nickname || config.ps5.host}</p>
                  <p className="text-xs text-dim">
                    {config.ps5.host}, since {new Date(reg.registeredAt).toLocaleDateString()}
                  </p>
                </div>
              </div>
              <div>
                <Button variant="quiet" className="!px-0 text-live hover:!bg-transparent" onClick={unpair} disabled={status.state !== "idle" && status.state !== "error"}>
                  Remove pairing
                </Button>
              </div>
            </div>
          ) : (
            <Pairing config={config} onDone={() => void reload().then(() => setShowPair(false))} />
          )}
        </Panel>
      </div>

      <Panel title="Connection and picture">
        <div className="flex flex-col gap-5">
          <TextInput
            label="PS5 IP address"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="192.168.1.50"
            mono
            hint="Static IPs in other VLANs work as long as UDP 9295–9297 and 9302 are routed."
          />
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Select
              label="Resolution"
              value={stream.resolution}
              onChange={(e) => {
                const r = Number(e.target.value) as AppConfig["stream"]["resolution"];
                setStream({ ...stream, resolution: r, bitrate: { 360: 2000, 540: 6000, 720: 10000, 1080: 15000 }[r] });
              }}
              options={[
                { value: 1080, label: "1080p" },
                { value: 720, label: "720p" },
                { value: 540, label: "540p" },
                { value: 360, label: "360p" },
              ]}
            />
            <Select
              label="Frame rate"
              value={stream.fps}
              onChange={(e) => setStream({ ...stream, fps: Number(e.target.value) as 30 | 60 })}
              options={[
                { value: 60, label: "60 fps" },
                { value: 30, label: "30 fps" },
              ]}
            />
            <Select
              label="Video codec"
              value={stream.codec}
              onChange={(e) => setStream({ ...stream, codec: e.target.value as "h264" | "hevc" })}
              options={[
                { value: "h264", label: "H.264" },
                { value: "hevc", label: "HEVC (H.265)" },
              ]}
              hint={stream.codec === "hevc" ? "Most RTMP servers only take H.264. Use HEVC with transcoding, or with an Enhanced-RTMP server." : undefined}
            />
            <TextInput
              label="Bitrate (kbit/s)"
              type="number"
              min={1000}
              max={100000}
              step={500}
              value={stream.bitrate}
              onChange={(e) => setStream({ ...stream, bitrate: Number(e.target.value) })}
              hint={`Requested from the PS5. Default for ${stream.resolution}p is ${bitrateDefault}.`}
            />
          </div>
          <TextInput
            label="PS5 login passcode"
            value={loginPin}
            onChange={(e) => setLoginPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
            onFocus={() => loginPin === "****" && setLoginPin("")}
            placeholder="Only if your PS5 user has one"
            inputMode="numeric"
            mono
            hint="The 4-digit passcode the PS5 asks for when you log in. Leave empty if you don't use one."
          />
          <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
            <Button variant="primary" onClick={saveAll} busy={saving} className="w-full sm:w-auto">
              Save settings
            </Button>
            {saved && <span className="text-sm text-ready">Saved. Applies from the next stream start.</span>}
          </div>
        </div>
      </Panel>
    </div>
  );
}
