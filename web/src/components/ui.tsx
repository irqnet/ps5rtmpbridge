import { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, useEffect, useId, useState } from "react";

export type Tone = "live" | "ready" | "standby" | "signal" | "off" | "error";

const toneBg: Record<Tone, string> = {
  live: "bg-live",
  ready: "bg-ready",
  standby: "bg-standby",
  signal: "bg-signal",
  error: "bg-live",
  off: "bg-rule",
};

export function Tally({ tone, pulse = false, label }: { tone: Tone; pulse?: boolean; label?: string }) {
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label}
      className={`inline-block size-2.5 shrink-0 rounded-full ${toneBg[tone]} ${pulse ? "tally-live" : ""}`}
    />
  );
}

type BtnVariant = "primary" | "danger" | "quiet" | "outline";
const btn: Record<BtnVariant, string> = {
  primary: "bg-signal text-white hover:brightness-110",
  danger: "bg-live text-white hover:brightness-110",
  outline: "border border-rule text-fg hover:bg-raised",
  quiet: "text-dim hover:text-fg hover:bg-raised",
};

export function Button({
  variant = "outline",
  size = "md",
  busy = false,
  className = "",
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: "md" | "lg"; busy?: boolean }) {
  // md: 44 px touch target on phones, compact on desktop. lg: thumb-sized primary action.
  const sizeCls = size === "lg" ? "min-h-13 rounded-xl px-5 text-base" : "min-h-11 rounded-lg px-4 py-2 text-sm sm:min-h-0";
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={`inline-flex touch-manipulation items-center justify-center gap-2 font-medium transition-[filter,background-color] select-none active:brightness-90 disabled:cursor-not-allowed disabled:opacity-45 ${sizeCls} ${btn[variant]} ${className}`}
    >
      {busy && <span className="size-3.5 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none" />}
      {children}
    </button>
  );
}

export function Field({ label, hint, children, id }: { label: string; hint?: ReactNode; children: ReactNode; id: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-fg">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs leading-relaxed text-dim">{hint}</p>}
    </div>
  );
}

const inputCls =
  // 16 px text on phones stops iOS from zooming into fields; 48 px tall for thumbs
  "w-full min-h-12 rounded-lg border border-rule bg-ink px-3 py-2.5 text-base text-fg placeholder:text-dim/60 focus:border-signal focus:outline-none sm:min-h-0 sm:py-2 sm:text-sm";

export function TextInput({ label, hint, mono, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: ReactNode; mono?: boolean }) {
  const id = useId();
  return (
    <Field label={label} hint={hint} id={id}>
      <input id={id} {...rest} className={`${inputCls} ${mono ? "font-mono" : ""}`} />
    </Field>
  );
}

export function Select({
  label,
  hint,
  options,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { label: string; hint?: ReactNode; options: { value: string | number; label: string }[] }) {
  const id = useId();
  return (
    <Field label={label} hint={hint} id={id}>
      <select id={id} {...rest} className={inputCls}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function Toggle({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={id} className="block py-1 text-sm font-medium sm:py-0">
          {label}
        </label>
        {hint && <p className="mt-0.5 text-xs leading-relaxed text-dim">{hint}</p>}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 h-8 w-14 shrink-0 touch-manipulation rounded-full transition-colors sm:h-6 sm:w-11 ${checked ? "bg-signal" : "bg-rule"}`}
      >
        <span
          className={`absolute top-1 left-1 size-6 rounded-full bg-white transition-transform sm:top-0.5 sm:left-0.5 sm:size-5 ${checked ? "translate-x-6 sm:translate-x-5" : ""}`}
        />
      </button>
    </div>
  );
}

export function Panel({ title, aside, children, className = "" }: { title?: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-2xl border border-rule bg-panel p-5 sm:p-6 ${className}`}>
      {(title || aside) && (
        <header className="mb-5 flex items-center justify-between gap-3">
          {title && <h2 className="text-base font-semibold">{title}</h2>}
          {aside}
        </header>
      )}
      {children}
    </section>
  );
}

export function Notice({ tone, children }: { tone: "error" | "info" | "warn" | "ok"; children: ReactNode }) {
  const cls = {
    error: "border-live/50 bg-live/10",
    warn: "border-standby/50 bg-standby/10",
    ok: "border-ready/50 bg-ready/10",
    info: "border-signal/40 bg-signal/10",
  }[tone];
  return <div className={`rounded-lg border px-3.5 py-2.5 text-sm leading-relaxed ${cls}`}>{children}</div>;
}

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

export function formatKbps(kbps: number): string {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${kbps} kbit/s`;
}
