import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, configLayers, isActive, isTerminal, type ConfigEntry, type Results, type Run } from '../api';
import { ansiToHtml, stripAnsi } from '../ansi';
import { toText } from '../configText';
import { isGone, keys, useOptions, useSavedConfig, useCollect, useDeleteRun, useLogs, useResults, useRun, useRunAction, useStatusPolling } from '../queries';
import { absTime, bytes, middle } from '../format';
import { CodeEditor } from '../components/CodeEditor';
import { Confirm, CopyButton, Duration, ErrorBox, NotFound, PathText, StateBadge, Time, useToast } from '../components/ui';

type Tab = 'definition' | 'logs' | 'results';
type ConfirmKind = 'stop' | 'abort' | 'delete';

const CONFIRM: Record<ConfirmKind, { title: string; body: string; action: string; danger: boolean }> = {
  stop: { title: 'Stop this run?', body: 'The trainer gets SIGTERM within about 15 s, should save a checkpoint, and outputs are uploaded.', action: 'Stop run', danger: false },
  abort: { title: 'Abort this run?', body: 'Cancels the job immediately. The trainer is not given time to checkpoint.', action: 'Abort run', danger: true },
  delete: { title: 'Delete this run?', body: 'Deletes the run record. Outputs in MinIO are not deleted.', action: 'Delete run', danger: true },
};

export function RunDetail() {
  const { id = '' } = useParams();
  const [sp, setSp] = useSearchParams();
  const tab = (['definition', 'logs', 'results'].includes(sp.get('tab') ?? '') ? sp.get('tab') : 'definition') as Tab;
  const nav = useNavigate();
  const toast = useToast();
  const run = useRun(id);
  const r = run.data;
  // Deleted by another client while open: keep showing the last copy, read-only.
  const gone = isGone(run.error);
  useStatusPolling(gone ? undefined : r);
  const act = useRunAction(id);
  const del = useDeleteRun(id);
  const collect = useCollect(id);
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);

  // Results are not listed automatically when a run ends: collect once per run.
  const autoCollected = useRef<string | null>(null);
  useEffect(() => {
    if (r && !gone && isTerminal(r.execution.state) && !r.resultsListing.collectedAt && !r.resultsListing.collecting && autoCollected.current !== r.id) {
      autoCollected.current = r.id;
      collect.mutate();
    }
  }, [r, gone, collect]);

  // Another client may change the state while a confirmation is open: close it if it no longer applies.
  const st = r?.execution.state;
  useEffect(() => {
    if (!confirm || !st) return;
    const ok = confirm === 'delete' ? st === 'draft' || isTerminal(st)
      : confirm === 'stop' ? st === 'submitting' || st === 'queued' || st === 'running'
      : isActive(st) && st !== 'aborting';
    if (gone || !ok) { setConfirm(null); toast(gone ? 'This run was deleted' : `The run is now ${st}`); }
  }, [confirm, st, gone, toast]);

  if (gone && !r) return <NotFound what="Run" />;
  if (run.error && !r) return <ErrorBox error={run.error} onRetry={() => run.refetch()} />;
  if (!r) return <p className="dim">Loading run…</p>;

  const e = r.execution, s = e.state;
  const busy = act.isPending || del.isPending;
  const isDraft = !gone && s === 'draft';
  const canStop = !gone && (s === 'submitting' || s === 'queued' || s === 'running');
  const canAbort = canStop || (!gone && s === 'stopping');
  const canDelete = !gone && (s === 'draft' || isTerminal(s));
  const handled = (err: unknown) => err instanceof ApiError && (err.status === 409 || err.status === 404);
  const actionFailed = act.error && !handled(act.error);

  const onConfirm = () => {
    const kind = confirm;
    setConfirm(null);
    if (kind === 'delete') del.mutate(undefined, { onSuccess: () => { toast('Run deleted'); nav('/'); } });
    else if (kind) act.mutate(kind);
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link to="/">Runs</Link><span>/</span><span>{r.name}</span></nav>
      <div className="head">
        <div className="head-main">
          <div className="title-row"><h1>{r.name}</h1><StateBadge state={s} sky={e.skyStatus} /></div>
          <div className="sub">
            <code>{r.id}</code><CopyButton text={r.id} label="Copy run ID" />
            <span>Created by {r.owner.name ?? r.owner.subject} · <Time iso={r.createdAt} /></span>
          </div>
        </div>
        <div className="actions">
          {isDraft && <Link className="btn" to={`/runs/${r.id}/edit`}>Edit</Link>}
          {isDraft && <button type="button" className="btn primary" disabled={busy} onClick={() => act.mutate('start')}>Start</button>}
          {canStop && <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('stop')}>Stop</button>}
          {canAbort && <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirm('abort')}>Abort</button>}
          <Menu>
            <Link role="menuitem" to={`/runs/new?from=${encodeURIComponent(r.id)}`}>Duplicate</Link>
            {canDelete && <button type="button" role="menuitem" className="danger" onClick={() => setConfirm('delete')}>Delete</button>}
          </Menu>
        </div>
      </div>

      {confirm && <Confirm {...CONFIRM[confirm]} busy={busy} onConfirm={onConfirm} onCancel={() => setConfirm(null)} />}
      {actionFailed && <ErrorBox error={act.error} onRetry={() => act.variables && act.mutate(act.variables)} />}
      {del.error && !(del.error instanceof ApiError && del.error.status === 409) && <ErrorBox error={del.error} onRetry={() => del.mutate()} />}

      <section className="panel" aria-label="Status">
        {gone && <div className="strip err" role="alert"><span><strong>This run was deleted, possibly by another client.</strong> You are viewing the last copy loaded. Duplicate it to run it again.</span></div>}
        {!gone && e.statusUncertain && <div className="strip warn" role="status">Status may be out of date: the last check against SkyPilot failed</div>}
        {!gone && e.cancellation?.accepted === false && (
          <div className="strip err" role="alert">
            <span><strong>Abort was not accepted.</strong> <code>{e.cancellation.error}</code></span>
            {s === 'aborting' && <button type="button" className="btn sm danger" disabled={busy} onClick={() => act.mutate('abort')}>Retry abort</button>}
          </div>
        )}
        <div className="panel-body">
          <p>{e.message ?? (s === 'draft' ? 'Draft. Not submitted yet.' : '')}</p>
          {e.lastError && <pre className="last-error" role="alert">{e.lastError}</pre>}
          <dl className="times">
            <div><dt>Submitted</dt><dd><Time iso={e.submittedAt} /></dd></div>
            <div><dt>Started</dt><dd><Time iso={e.startedAt} /></dd></div>
            <div><dt>Finished</dt><dd><Time iso={e.finishedAt} /></dd></div>
            <div><dt>Last checked</dt><dd><Time iso={e.lastCheckedAt} /></dd></div>
            <div><dt>Duration</dt><dd><Duration start={e.startedAt} end={e.finishedAt} /></dd></div>
          </dl>
          {e.skyJobId != null && <div className="debug">sky job {e.skyJobId} · {e.skyStatus ?? 'unknown'} · {e.skyJobName ?? ''}</div>}
        </div>
      </section>

      <div className="tabs" role="tablist">
        {(['definition', 'logs', 'results'] as Tab[]).map(t => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setSp(t === 'definition' ? {} : { tab: t }, { replace: true })}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === 'definition' && <DefinitionTab run={r} />}
        {gone && tab !== 'definition' && <p className="empty dashed">Not available: the run was deleted</p>}
        {!gone && tab === 'logs' && <LogsTab run={r} />}
        {!gone && tab === 'results' && <ResultsTab run={r} collecting={collect.isPending} onCollect={() => collect.mutate()} collectError={handled(collect.error) ? null : collect.error} />}
      </div>
    </>
  );
}

function Menu({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (ev: Event) => { if (!ref.current?.contains(ev.target as Node)) setOpen(false); };
    const key = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key); };
  }, [open]);
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="btn icon" aria-label="More actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)}>⋯</button>
      {open && <div className="menu" role="menu" onClick={() => setOpen(false)}>{children}</div>}
    </div>
  );
}

function DefinitionTab({ run }: { run: Run }) {
  const { trainer: t, dataset: d, compute: g, results: out } = run;
  const isKey = 'key' in d;
  const layers = configLayers(run.config);
  const assets = run.assets ?? [];
  const destination = useOptions().data?.resultsLocations.find(l => l.id === out.location);
  return (
    <div className="def">
      <section className="card"><h2>Trainer</h2>
        <dl className="kv"><dt>Wheel</dt><dd><PathText path={`${t.bucket}/${t.key}`} /></dd><dt>Entrypoint</dt><dd><code>{t.entrypoint}</code></dd></dl>
      </section>
      <section className="card"><h2>Dataset</h2>
        <dl className="kv"><dt>Type</dt><dd>{isKey ? 'Single object' : 'Folder (prefix)'}</dd><dt>Location</dt><dd><PathText path={`${d.bucket}/${isKey ? d.key : d.prefix}`} /></dd></dl>
      </section>
      <section className="card"><h2>Compute</h2>
        <dl className="kv"><dt>GPU</dt><dd><code>{g.gpuCount} × {g.gpuType}</code></dd><dt>Max runtime</dt><dd>{g.maxRuntimeMinutes ? `${g.maxRuntimeMinutes} min` : 'Server maximum'}</dd></dl>
      </section>
      <section className="card"><h2>Outputs</h2>
        <dl className="kv">{(destination || out.location) && <><dt>Destination</dt><dd>{destination?.label ?? out.location}</dd></>}<dt>Location</dt><dd><PathText path={`${out.bucket}/${out.prefix}`} /></dd></dl>
      </section>
      {assets.length > 0 && (
        <section className="card"><h2>Assets <span className="note dim">placed next to the configs</span></h2>
          <dl className="kv">{assets.map((a, i) => <Fragment key={i}><dt className="mono" title={a.key}>{a.key.split('/').pop()}</dt><dd><PathText path={`${a.bucket}/${a.key}`} /></dd></Fragment>)}</dl>
        </section>
      )}
      <section className="card span flush">
        <h2>Config {layers.length > 1 && <span className="note dim">{layers.length} layers, applied in order. Later layers override earlier ones.</span>}</h2>
        {layers.map((e, i) => <LayerView key={i} entry={e} index={i} count={layers.length} />)}
      </section>
    </div>
  );
}

function LayerView({ entry, index, count }: { entry: ConfigEntry; index: number; count: number }) {
  const savedId = 'configId' in entry ? entry.configId : '';
  const q = useSavedConfig(savedId, { enabled: !!savedId });
  const kind = 'configId' in entry ? 'Saved config' : 'object' in entry ? 'MinIO object' : entry.format.toUpperCase();
  return (
    <div className="layer-view">
      <div className="layer-head">
        <span className="num">{index + 1}</span>
        {count > 1 && <span className="dim">{index === 0 ? 'base' : 'override'}</span>}
        <span className="tag">{kind}</span>
        {savedId && (q.data
          ? <><Link to={`/configs/${savedId}`}>{q.data.name}</Link><span className="dim xs">{savedId} · {q.data.locked ? 'locked' : 'editable'}</span></>
          : <code>{savedId}{isGone(q.error) ? ' (deleted)' : ''}</code>)}
        {'object' in entry && <PathText path={`${entry.object.bucket}/${entry.object.key}`} max={72} />}
      </div>
      {'format' in entry && <CodeEditor readOnly language={entry.format} value={toText(entry.format, entry.value)} />}
      {savedId && q.data && <CodeEditor readOnly language={q.data.format} value={toText(q.data.format, q.data.value)} />}
      {savedId && q.error != null && !isGone(q.error) && <div className="pad"><ErrorBox error={q.error} onRetry={() => q.refetch()} /></div>}
    </div>
  );
}

function LogsTab({ run }: { run: Run }) {
  const [tail, setTail] = useState(1000);
  const [wrap, setWrap] = useState(false);
  const [follow, setFollow] = useState(true);
  const q = useLogs(run.id, tail, isActive(run.execution.state));
  const ref = useRef<HTMLPreElement>(null);
  const text = q.data?.logs ?? '';
  // SkyPilot colors its output with ANSI codes: render them, and copy without them.
  const html = useMemo(() => ansiToHtml(text), [text]);
  const plain = useMemo(() => stripAnsi(text), [text]);

  // Follow the tail unless the user has scrolled up.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [text, follow, wrap]);

  if (q.error instanceof ApiError && q.error.code === 'no_job') return <p className="empty dashed">Logs appear once the job is submitted</p>;
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;

  return (
    <div className="logs">
      <div className="toolbar">
        <label className="inline">Lines
          <select value={tail} onChange={ev => setTail(Number(ev.target.value))}>
            <option value={1000}>1000</option><option value={5000}>5000</option><option value={20000}>20000</option>
          </select>
        </label>
        {isActive(run.execution.state) && <span className="dim">Refreshing every 5 s</span>}
        {q.error && <span className="err-text">Last refresh failed</span>}
        <span className="grow" />
        <button type="button" className={`btn sm toggle${follow ? ' on' : ''}`} aria-pressed={follow} onClick={() => setFollow(f => !f)}>Follow</button>
        <button type="button" className={`btn sm toggle${wrap ? ' on' : ''}`} aria-pressed={wrap} onClick={() => setWrap(w => !w)}>Wrap</button>
        <CopyButton text={plain} label="Copy logs" />
      </div>
      <pre ref={ref} tabIndex={0} aria-label="Run logs" className={wrap ? 'wrap' : ''}
        onScroll={ev => {
          const el = ev.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (atBottom !== follow) setFollow(atBottom);
        }}
        {...(q.isPending ? { children: 'Loading logs…' } : { dangerouslySetInnerHTML: { __html: html } })} />
    </div>
  );
}

function ResultsTab({ run, collecting, onCollect, collectError }: { run: Run; collecting: boolean; onCollect: () => void; collectError: unknown }) {
  const q = useResults(run.id);
  const res = q.data;

  // Another client may refresh the listing: refetch when the run's listing state changes.
  const qc = useQueryClient();
  const rl = run.resultsListing;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    qc.invalidateQueries({ queryKey: keys.results(run.id) });
  }, [rl.collectedAt, rl.collecting, qc, run.id]);
  const busy = collecting || !!res?.collecting;

  // Presigned URLs expire after about 15 minutes: refresh just before a download if needed.
  const download = async (ev: MouseEvent, o: Results['objects'][number]) => {
    if (new Date(o.expiresAt).getTime() > Date.now() + 5000) return; // still valid: follow the link
    ev.preventDefault();
    const tab = window.open('', '_blank');
    const fresh = await q.refetch();
    const url = fresh.data?.objects.find(x => x.key === o.key)?.url;
    if (tab && url) tab.location.href = url; else tab?.close();
  };

  return (
    <div className="surface results">
      <div className="toolbar">
        <span className="dim">{busy ? 'Collecting...' : res?.collectedAt ? <>Listed <Time iso={res.collectedAt} /></> : 'Not listed yet'}</span>
        <span className="grow" />
        <button type="button" className="btn sm" disabled={busy} onClick={onCollect}>{busy ? 'Collecting...' : 'Refresh listing'}</button>
      </div>
      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {collectError != null && <ErrorBox error={collectError} onRetry={onCollect} />}
      {res?.truncated && <div className="strip warn">The listing is truncated: this run has more outputs than the server lists.</div>}
      {res?.error && <div className="strip err" role="alert">Listing failed: {res.error}</div>}
      {res && !res.objects.length && <p className="empty">{busy ? 'Collecting...' : 'No outputs listed yet'}</p>}
      {res && res.objects.length > 0 && (
        <table className="files">
          <thead><tr><th>Path</th><th className="r">Size</th><th>Modified</th><th><span className="sr">Download</span></th></tr></thead>
          <tbody>
            {res.objects.map(o => (
              <tr key={o.key}>
                <td className="mono" title={o.key}>{middle(o.path, 72)}</td>
                <td className="num r">{bytes(o.size)}</td>
                <td title={o.lastModified ? absTime(o.lastModified) : undefined}><Time iso={o.lastModified} /></td>
                <td className="act"><a href={o.url} target="_blank" rel="noreferrer" onClick={ev => download(ev, o)}>Download</a></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
