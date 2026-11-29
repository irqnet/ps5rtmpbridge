import { FormEvent, JSX, useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { ConsoleSettings } from "./components/ConsoleSettings";
import { Dashboard } from "./components/Dashboard";
import { LogViewer } from "./components/LogViewer";
import { OutputSettings } from "./components/OutputSettings";
import { Button, Notice, Tally, TextInput } from "./components/ui";
import type { AppConfig, LogEntry, Status } from "./types";

type Tab = "dashboard" | "console" | "output";
interface SessionInfo {
  authenticated: boolean;
  authRequired: boolean;
  passwordLogin: boolean;
}

function Login({ session, onLogin }: { session: SessionInfo; onLogin: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/api/login", { password });
      onLogin();
    } catch (err: any) {
      setError(err.status === 401 ? "That password is not correct." : err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm rounded-2xl border border-rule bg-panel p-7">
        <h1 className="text-2xl font-semibold">PS5 RTMP Bridge</h1>
        {session.passwordLogin ? (
          <form onSubmit={submit} className="mt-6 flex flex-col gap-4">
            <TextInput label="Password" type="password" autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            {error && <Notice tone="error">{error}</Notice>}
            <Button variant="primary" type="submit" busy={busy} disabled={!password}>
              Sign in
            </Button>
          </form>
        ) : (
          <p className="mt-4 text-sm leading-relaxed text-dim">
            This bridge only accepts requests that come through your authenticating reverse proxy. Open it through the proxy address instead.
          </p>
        )}
      </div>
    </main>
  );
}

function useLiveData(enabled: boolean) {
  const [status, setStatus] = useState<Status | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [online, setOnline] = useState(true);
  const lastId = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    let es: EventSource | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const connect = async () => {
      try {
        const backlog = await api<LogEntry[]>("GET", `/api/logs?since=${lastId.current}`);
        if (backlog.length) {
          lastId.current = backlog[backlog.length - 1].id;
          setLogs((prev) => [...prev, ...backlog].slice(-3000));
        }
      } catch {
        /* handled by EventSource error */
      }
      if (closed) return;
      es = new EventSource("/api/events");
      es.addEventListener("open", () => setOnline(true));
      es.addEventListener("status", (e) => setStatus(JSON.parse((e as MessageEvent).data)));
      es.addEventListener("log", (e) => {
        const entry: LogEntry = JSON.parse((e as MessageEvent).data);
        if (entry.id <= lastId.current) return;
        lastId.current = entry.id;
        setLogs((prev) => (prev.length >= 3000 ? [...prev.slice(-2500), entry] : [...prev, entry]));
      });
      es.addEventListener("error", () => {
        setOnline(false);
        es?.close();
        if (!closed) retry = setTimeout(connect, 3000);
      });
    };
    void connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      es?.close();
    };
  }, [enabled]);

  const clearLogs = useCallback(async () => {
    await api("DELETE", "/api/logs").catch(() => {});
    setLogs([]);
  }, []);

  return { status, logs, online, clearLogs };
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

/** "Install app": Chrome/Edge/Android fire beforeinstallprompt; iOS needs Share, then Add to Home Screen. */
function useInstall() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const [iosHint, setIosHint] = useState(() => {
    try {
      return ios && !standalone && localStorage.getItem("ps5rb.ioshint") !== "0";
    } catch {
      return ios && !standalone;
    }
  });
  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setDeferred(null);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);
  const install = async () => {
    if (!deferred) return;
    await deferred.prompt();
    await deferred.userChoice.catch(() => undefined);
    setDeferred(null);
  };
  const dismissIosHint = () => {
    setIosHint(false);
    try {
      localStorage.setItem("ps5rb.ioshint", "0");
    } catch {
      /* ignore */
    }
  };
  return { canInstall: !!deferred && !standalone, install, iosHint, dismissIosHint };
}

const tabIcons: Record<Tab, JSX.Element> = {
  dashboard: (
    <svg viewBox="0 0 24 24" className="size-6" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M6.3 6.3a8 8 0 0 0 0 11.4M17.7 6.3a8 8 0 0 1 0 11.4" strokeLinecap="round" />
    </svg>
  ),
  console: (
    <svg viewBox="0 0 24 24" className="size-6" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <path d="M7 9.5h3M8.5 8v3" strokeLinecap="round" />
      <circle cx="15.5" cy="9" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="17" cy="11" r="0.9" fill="currentColor" stroke="none" />
      <path d="M4.5 7.5c.6-1.6 2-2.5 3.7-2.5h7.6c1.7 0 3.1.9 3.7 2.5l1.7 5.6c.6 2-1.6 3.6-3.2 2.3l-2.2-1.9H8.2L6 15.4c-1.6 1.3-3.8-.3-3.2-2.3z" strokeLinejoin="round" />
    </svg>
  ),
  output: (
    <svg viewBox="0 0 24 24" className="size-6" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <path d="M4 12h11M11 7l5 5-5 5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M19 5v14" strokeLinecap="round" />
    </svg>
  ),
};

function readTab(): Tab {
  const h = window.location.hash.replace("#", "");
  return h === "console" || h === "output" ? h : "dashboard";
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [tab, setTabState] = useState<Tab>(readTab);
  const authed = !!session?.authenticated;
  const { status, logs, online, clearLogs } = useLiveData(authed);
  const { canInstall, install, iosHint, dismissIosHint } = useInstall();

  const loadSession = useCallback(async () => {
    try {
      setSession(await api<SessionInfo>("GET", "/api/session"));
    } catch {
      setSession({ authenticated: false, authRequired: true, passwordLogin: false });
    }
  }, []);

  const loadConfig = useCallback(async () => {
    setConfig(await api<AppConfig>("GET", "/api/config"));
  }, []);

  useEffect(() => {
    void loadSession();
    const onUnauthorized = () => void loadSession();
    const onHash = () => setTabState(readTab());
    window.addEventListener("ps5rb:unauthorized", onUnauthorized);
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("ps5rb:unauthorized", onUnauthorized);
      window.removeEventListener("hashchange", onHash);
    };
  }, [loadSession]);

  useEffect(() => {
    if (authed) void loadConfig();
  }, [authed, loadConfig]);

  const save = useCallback(async (partial: any) => {
    setConfig(await api<AppConfig>("PUT", "/api/config", partial));
  }, []);

  const setTab = (t: Tab) => {
    window.location.hash = t === "dashboard" ? "" : t;
    setTabState(t);
  };

  if (!session) return null;
  if (!session.authenticated) return <Login session={session} onLogin={loadSession} />;

  const live = status?.state === "streaming" && status.output.connected;
  const tabs: { key: Tab; label: string }[] = [
    { key: "dashboard", label: "Stream" },
    { key: "console", label: "PS5" },
    { key: "output", label: "Output" },
  ];

  return (
    <div
      className={`mx-auto flex min-h-screen max-w-7xl flex-col gap-6 px-4 pt-[max(1.25rem,env(safe-area-inset-top))] sm:px-6 md:pb-8 lg:px-8 ${
        tab === "dashboard" ? "pb-[calc(10rem+env(safe-area-inset-bottom))]" : "pb-[calc(5.5rem+env(safe-area-inset-bottom))]"
      }`}
    >
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Tally tone={live ? "live" : status?.state === "error" ? "error" : status && status.state !== "idle" ? "standby" : "off"} pulse={live} />
          <span className="text-lg font-semibold tracking-tight">PS5 RTMP Bridge</span>
        </div>
        <nav aria-label="Sections" className="hidden rounded-xl border border-rule bg-panel p-1 md:flex">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              aria-current={tab === t.key ? "page" : undefined}
              className={`rounded-lg px-4 py-1.5 text-sm font-medium ${tab === t.key ? "bg-raised text-fg" : "text-dim hover:text-fg"}`}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <div className="flex items-center gap-1">
        {canInstall && (
          <Button variant="outline" className="sm:!py-1.5" onClick={install}>
            Install app
          </Button>
        )}
        {session.passwordLogin && (
          <Button
            variant="quiet"
            className="!px-3 !py-1.5"
            onClick={async () => {
              await api("POST", "/api/logout");
              void loadSession();
            }}
          >
            Sign out
          </Button>
        )}
        </div>
      </header>

      {iosHint && (
        <Notice tone="info">
          <div className="flex items-start justify-between gap-3">
            <span>To install this as an app: tap Share in Safari, then “Add to Home Screen”.</span>
            <button className="-m-2 min-h-11 min-w-11 p-2 text-dim hover:text-fg" onClick={dismissIosHint} aria-label="Dismiss">
              ✕
            </button>
          </div>
        </Notice>
      )}

      {!online && <Notice tone="warn">Lost the connection to the bridge. Reconnecting…</Notice>}

      <main className="flex flex-col gap-6">
        {!status || !config ? (
          <p className="py-20 text-center text-dim">Loading…</p>
        ) : tab === "dashboard" ? (
          <>
            <Dashboard status={status} onNavigate={setTab} />
            <LogViewer logs={logs} onClear={clearLogs} />
          </>
        ) : tab === "console" ? (
          <ConsoleSettings key={config.ps5.host + String(!!config.ps5.registration)} config={config} status={status} save={save} reload={loadConfig} />
        ) : (
          <OutputSettings config={config} save={save} />
        )}
      </main>

      <footer className="text-center text-xs text-dim">
        Build {new Date(__BUILD_TIME__).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
      </footer>

      {/* Phones: bottom tab bar within thumb reach */}
      <nav
        aria-label="Sections"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-3 border-t border-rule bg-panel pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            aria-current={tab === t.key ? "page" : undefined}
            className={`flex h-16 touch-manipulation flex-col items-center justify-center gap-0.5 text-xs font-medium ${tab === t.key ? "text-signal" : "text-dim"}`}
          >
            {tabIcons[t.key]}
            {t.label}
          </button>
        ))}
      </nav>
    </div>
  );
}
