import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, SKY_PHASE, isActive, type RunState } from '../api';
import { absTime, duration, middle, relTime } from '../format';

/* Ticking clock for relative times and live durations. */
export function useNow(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, enabled]);
  return now;
}

/** Each state has its own colour, but colour is never the only signal: the badge names the state,
 *  and a SkyPilot sub-status (e.g. "booting") is appended when known. */
export function StateBadge({ state, sky }: { state: RunState; sky?: string }) {
  const phase = isActive(state) && sky ? SKY_PHASE[sky] : undefined;
  return (
    <span className={`badge st-${state}${phase === 'booting' ? ' booting' : ''}`} title={sky ? `SkyPilot: ${sky}` : undefined}>
      {state}{phase && <span> · {phase}</span>}
    </span>
  );
}

export function Time({ iso }: { iso?: string }) {
  const now = useNow(15_000, !!iso);
  if (!iso) return <span className="dim">—</span>;
  return <time dateTime={iso} title={absTime(iso)}>{relTime(iso, now)}</time>;
}

export function Duration({ start, end }: { start?: string; end?: string }) {
  const now = useNow(1000, !!start && !end);
  return <span className="num">{duration(start, end, now)}</span>;
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard blocked */ }
  };
  return <button type="button" className="copy" aria-label={label} onClick={copy}>{done ? 'Copied' : 'Copy'}</button>;
}

/** Monospace path, truncated in the middle, full value on hover, with a copy button. */
export function PathText({ path, max = 48 }: { path: string; max?: number }) {
  return (
    <span className="path">
      <code title={path}>{middle(path, max)}</code>
      <CopyButton text={path} label="Copy path" />
    </span>
  );
}

export function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map(o => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

/** In-page confirmation (no browser dialogs). Escape cancels; focus starts on Cancel. */
export function Confirm({ title, body, action, danger, busy, onConfirm, onCancel }: {
  title: string; body: string; action: string; danger?: boolean; busy?: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  return (
    <div className="confirm" role="alertdialog" aria-label={title} onKeyDown={e => { if (e.key === 'Escape') onCancel(); }}>
      <div className="confirm-text"><strong>{title}</strong><p>{body}</p></div>
      <div className="row">
        <button ref={cancel} type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="button" className={danger ? 'btn danger' : 'btn primary'} disabled={busy} onClick={onConfirm}>{action}</button>
      </div>
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message = error instanceof ApiError ? error.message : 'Something went wrong.';
  return (
    <div className="notice err" role="alert">
      <span>{message}</span>
      {onRetry && <button type="button" className="btn sm" onClick={onRetry}>Retry</button>}
    </div>
  );
}

export function NotFound({ what = 'Page' }: { what?: 'Page' | 'Run' | 'Config' }) {
  return (
    <div className="empty-page">
      <h1>{what} not found</h1>
      <p className="dim">{what === 'Page' ? 'That address does not exist.' : 'It may have been deleted.'}</p>
      {what === 'Config' ? <Link className="btn" to="/configs">Back to configs</Link> : <Link className="btn" to="/">Back to runs</Link>}
    </div>
  );
}

const ToastCtx = createContext<(msg: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const toast = useCallback((m: string) => {
    setMsg(m);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMsg(null), 4000);
  }, []);
  return (
    <ToastCtx.Provider value={toast}>
      {children}
      <div className="toast-region" role="status" aria-live="polite">{msg && <div className="toast">{msg}</div>}</div>
    </ToastCtx.Provider>
  );
}
