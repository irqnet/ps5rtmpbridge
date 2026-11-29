import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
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
    <div className="mx-auto flex min-h-screen max-w-7xl flex-col gap-6 px-4 py-5 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Tally tone={live ? "live" : status?.state === "error" ? "error" : status && status.state !== "idle" ? "standby" : "off"} pulse={live} />
          <span className="text-lg font-semibold tracking-tight">PS5 RTMP Bridge</span>
        </div>
        <nav aria-label="Sections" className="flex rounded-xl border border-rule bg-panel p-1">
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
      </header>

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
    </div>
  );
}
