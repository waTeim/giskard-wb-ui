import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, canDeleteRun, configLayers, isActive, isEditable, isTerminal, type ConfigEntry, type Results, type Run, type UploadCategory } from '../api';
import { ansiToHtml, stripAnsi } from '../ansi';
import { toText } from '../configText';
import { isGone, keys, useOptions, useSavedConfig, useCollect, useDeleteRun, useLogs, useResults, useRun, useRunAction, useStatusPolling } from '../queries';
import { absTime, brief, bytes, middle } from '../format';
import { CodeEditor } from '../components/CodeEditor';
import { CladeView, EnvSummary, envDrift, fmtAlign } from '../components/CladeView';
import { ExtendDialog } from '../components/ExtendDialog';
import { Confirm, CopyButton, Duration, ErrorBox, NotFound, PathText, StateBadge, Time, useToast } from '../components/ui';

type Tab = 'definition' | 'logs' | 'results' | 'clade';
type ConfirmKind = 'stop' | 'abort' | 'delete';

const CONFIRM: Record<ConfirmKind, { title: string; body: string; action: string; danger: boolean }> = {
  stop: { title: 'Stop this run?', body: 'The trainer gets SIGTERM within about 15 s, should save a checkpoint, and outputs are uploaded.', action: 'Stop run', danger: false },
  abort: { title: 'Abort this run?', body: 'Cancels the job immediately. The trainer is not given time to checkpoint.', action: 'Abort run', danger: true },
  delete: { title: 'Delete this run?', body: 'Deletes the run record. Outputs in MinIO are not deleted.', action: 'Delete run', danger: true },
};

export function RunDetail() {
  const { id = '' } = useParams();
  const [sp, setSp] = useSearchParams();
  const wanted = (['definition', 'logs', 'results', 'clade'].includes(sp.get('tab') ?? '') ? sp.get('tab') : 'definition') as Tab;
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
  const [extending, setExtending] = useState(false);
  const options = useOptions();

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
    const ok = confirm === 'delete' ? canDeleteRun(st)
      : confirm === 'stop' ? st === 'submitting' || st === 'queued' || st === 'running'
      : isActive(st) && st !== 'aborting';
    if (gone || !ok) { setConfirm(null); toast(gone ? 'This run was deleted' : `The run is now ${st}`); }
  }, [confirm, st, gone, toast]);

  if (gone && !r) return <NotFound what="Run" />;
  if (run.error && !r) return <ErrorBox error={run.error} onRetry={() => run.refetch()} />;
  if (!r) return <p className="dim">Loading run…</p>;

  const e = r.execution, s = e.state;
  // A run is in a clade once it has finished and published (incremental or imported runs).
  const hasClade = !!r.publication?.clade;
  const tabs: Tab[] = hasClade ? ['definition', 'logs', 'results', 'clade'] : ['definition', 'logs', 'results'];
  const tab: Tab = tabs.includes(wanted) ? wanted : 'definition';
  const busy = act.isPending || del.isPending;
  const isDraft = !gone && isEditable(s);   // draft, or unscheduled: edit and start (again)
  const canStop = !gone && (s === 'submitting' || s === 'queued' || s === 'running');
  const canAbort = canStop || (!gone && s === 'stopping');
  const canDelete = !gone && canDeleteRun(s);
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
          {(r.origin || r.extension) && (
            <div className="sub">
              {r.origin?.kind === 'import' && <Link className="badge origin" to={`/imports/${r.origin.importId}`} title="Created by an import, not run on Lambda">Imported</Link>}
              {r.extension && <ExtensionLine ext={r.extension} />}
            </div>
          )}
        </div>
        <div className="actions">
          {isDraft && <Link className="btn" to={`/runs/${r.id}/edit`}>Edit</Link>}
          {isDraft && <button type="button" className="btn primary" disabled={busy} onClick={() => act.mutate('start')}>{s === 'unscheduled' ? 'Start again' : 'Start'}</button>}
          {canStop && <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('stop')}>Stop</button>}
          {canAbort && <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirm('abort')}>Abort</button>}
          {!gone && isTerminal(s) && <button type="button" className="btn" disabled={busy || !options.data} onClick={() => setExtending(true)}>Extend…</button>}
          <Menu>
            <Link role="menuitem" to={`/runs/new?from=${encodeURIComponent(r.id)}`}>Duplicate</Link>
            {canDelete && <button type="button" role="menuitem" className="danger" onClick={() => setConfirm('delete')}>Delete</button>}
          </Menu>
        </div>
      </div>

      {extending && options.data && <ExtendDialog run={r} options={options.data} onClose={() => setExtending(false)} />}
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
          {s === 'unscheduled' && (
            <div className="notice warn" role="status"><span>
              <strong>SkyPilot couldn't schedule this run</strong>, e.g. the GPU type wasn't available at that moment. Nothing ran.
              {' '}Start it again, or edit it first (e.g. another GPU type). It keeps its {r.extension ? 'parent, ' : ''}configs and trainer{r.extension ? '; Duplicate would lose the parent' : ''}.
            </span></div>
          )}
          <p>{e.message ?? (s === 'draft' ? 'Draft. Not submitted yet.' : '')}</p>
          {e.lastError && <pre className="last-error" role="alert">{e.lastError}</pre>}
          <dl className="times">
            <div><dt>Submitted</dt><dd><Time iso={e.submittedAt} /></dd></div>
            <div><dt>Started</dt><dd><Time iso={e.startedAt} /></dd></div>
            <div><dt>Finished</dt><dd><Time iso={e.finishedAt} /></dd></div>
            <div><dt>Last checked</dt><dd><Time iso={e.lastCheckedAt} /></dd></div>
            <div><dt>Duration</dt><dd><Duration start={e.startedAt} end={e.finishedAt} /></dd></div>
          </dl>
          {e.previousAttempts && e.previousAttempts.length > 0 && (
            <details>
              <summary className="dim">{e.previousAttempts.length === 1 ? '1 earlier attempt' : `${e.previousAttempts.length} earlier attempts`}</summary>
              <ol className="attempts">{e.previousAttempts.map((a, i) => (
                <li key={i}>
                  <Time iso={a.submittedAt} />{a.skyJobId != null && <span className="dim"> · sky job {a.skyJobId}</span>}{a.skyStatus && <span className="dim"> · {a.skyStatus}</span>}
                  {a.message && <div className="mono xs">{a.message}</div>}
                </li>
              ))}</ol>
            </details>
          )}
          {e.skyJobId != null && <div className="debug">sky job {e.skyJobId} · {e.skyStatus ?? 'unknown'} · {e.skyJobName ?? ''}</div>}
        </div>
      </section>

      <div className="tabs" role="tablist">
        {tabs.map(t => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setSp(t === 'definition' ? {} : { tab: t }, { replace: true })}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === 'definition' && <DefinitionTab run={r} />}
        {gone && tab !== 'definition' && <p className="empty dashed">Not available: the run was deleted</p>}
        {!gone && tab === 'logs' && <LogsTab run={r} />}
        {!gone && tab === 'clade' && <CladeView run={r} options={options.data} />}
        {!gone && tab === 'results' && <ResultsTab run={r} collecting={collect.isPending} onCollect={() => collect.mutate()} collectError={handled(collect.error) ? null : collect.error} />}
      </div>
    </>
  );
}

/** "Fork of <parent> at epoch E (+N)" or "Continuation of <parent>", linking to the parent. */
function ExtensionLine({ ext }: { ext: NonNullable<Run['extension']> }) {
  const parent = useRun(ext.parentRunId, { poll: false });
  const link = <Link to={`/runs/${ext.parentRunId}`}>{parent.data?.name ?? ext.parentRunId}</Link>;
  if (ext.mode === 'continue') return <span>Continuation of {link}</span>;
  return (
    <span>
      Fork of {link}{ext.fromEpoch != null && <> at epoch {ext.fromEpoch}</>}{ext.moreEpochs != null && <> (+{ext.moreEpochs})</>}
      {ext.artifactLabel && <> · <code>{ext.artifactLabel}</code></>}
    </span>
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
      <WorkspaceCard run={run} />
      <PublicationCard run={run} />
      <section className="card span flush">
        <h2>Config {layers.length > 1 && <span className="note dim">{layers.length} layers, applied in order. Later layers override earlier ones.</span>}</h2>
        {layers.map((e, i) => <LayerView key={i} entry={e} index={i} count={layers.length} />)}
      </section>
    </div>
  );
}

/** A legacy cache store (before workbench 0.4.3) is the results root's shared `cache`, not one per base. */
const legacyCache = (w: NonNullable<Run['workspace']>) => !!w.cache && !!w.results && w.cache.replace(/\/$/, '') === `${w.results.replace(/\/$/, '')}/cache`;

/** How the run was staged and published (docs/incremental_workspaces.md). */
function WorkspaceCard({ run }: { run: Run }) {
  const w = run.workspace;
  if (!w) return null;
  return (
    <section className="card"><h2>Workspace <span className="tag">{w.mode}</span></h2>
      <dl className="kv">
        {w.mode === 'full' && <><dt>Why full</dt><dd>{w.reason ?? <span className="dim">not given</span>}</dd></>}
        {w.mode === 'incremental' && <><dt>Staging</dt><dd>The trainer stages verified inputs and publishes only the files it created or changed</dd></>}
        {w.parentRun && <><dt>Parent</dt><dd><Link to={`/runs/${w.parentRun}`}><code>{w.parentRun}</code></Link></dd></>}
        {w.base && <><dt>Base</dt><dd><PathText path={w.base} /></dd></>}
        {w.results && <><dt>Results</dt><dd><PathText path={w.results} /></dd></>}
        {w.cache && <><dt>Cache</dt><dd><PathText path={w.cache} />{legacyCache(w) && <div className="dim xs">Shared store from before workbench 0.4.3, kept because the clade started there</div>}</dd></>}
        {w.publishCachesEarly && <><dt>Caches</dt><dd>Published as soon as built, so a stopped or killed run still leaves them</dd></>}
      </dl>
    </section>
  );
}

const PUBLICATION_TEXT: Record<string, string> = {
  missing: 'The run ended without publishing (e.g. it was killed or failed while staging). It isn\u2019t in a clade and can\u2019t be extended.',
  invalid: 'The run\u2019s provenance.json couldn\u2019t be read. It isn\u2019t in a clade and can\u2019t be extended.',
};
const UPLOAD_LABEL: Record<UploadCategory, string> = {
  runArtifact: 'Run artifacts', newCache: 'New caches', reusedCache: 'Reused caches', inherited: 'Inherited', unknown: 'Other',
};

/** Summary of an incremental (or imported) run's published provenance. */
function PublicationCard({ run }: { run: Run }) {
  const p = run.publication;
  if (!p) return null;
  const uploaded = (Object.keys(UPLOAD_LABEL) as UploadCategory[]).filter(k => p.uploaded?.[k]).map(k => [k, p.uploaded![k]!] as const);
  const drift = envDrift(p.environment, p.anchorEnvironment);
  return (
    <section className="card"><h2>Publication <span className={p.state === 'published' ? 'tag' : 'tag err-text'}>{p.state}</span></h2>
      <dl className="kv">
        {PUBLICATION_TEXT[p.state] && <><dt>Note</dt><dd className="err-text">{PUBLICATION_TEXT[p.state]}{p.error && <div><code>{p.error}</code></div>}</dd></>}
        <dt>Checked</dt><dd><Time iso={p.checkedAt} /></dd>
        {p.clade && <><dt>Clade</dt><dd><Link to={`/runs/${p.clade}`}><code>{p.clade}</code></Link>{p.depth != null && <span className="dim"> · depth {p.depth}{p.depth === 0 ? ' (anchor)' : ''}</span>}</dd></>}
        {p.parent && <><dt>Parent</dt><dd><Link to={`/runs/${p.parent}`}><code>{p.parent}</code></Link></dd></>}
        {p.layout && <><dt>Layout</dt><dd>{p.layout === 'archives'
          ? <>Archives <span className="dim">· checkpoints, reports and logs in indexed tar archives; continuing or forking needs <code>giskard_trainer</code> 0.9.0 or newer</span></>
          : <>Files <span className="dim">· one object per file</span></>}</dd></>}
        {p.exitCode != null && <><dt>Exit code</dt><dd><code className={p.exitCode ? 'err-text' : ''}>{p.exitCode}</code>{p.exitCode === 0 && <span className="dim"> · finished normally</span>}</dd></>}
        {p.base && <><dt>Base</dt><dd><PathText path={p.base} /></dd></>}
        {p.cache && <><dt>Cache</dt><dd><PathText path={p.cache} /></dd></>}
        {p.datasetFingerprint && <><dt>Fingerprint</dt><dd><span className="path"><code title={p.datasetFingerprint}>{p.datasetFingerprint.slice(0, 12)}…</code><CopyButton text={p.datasetFingerprint} label="Copy dataset fingerprint" /></span></dd></>}
        {uploaded.length > 0 && <><dt>Uploaded</dt><dd>{uploaded.map(([k, u]) => <div key={k}>{UPLOAD_LABEL[k]} <span className="dim">· {u.objects} {u.objects === 1 ? 'file' : 'files'}, {bytes(u.bytes)}</span></div>)}</dd></>}
        {p.caches && <><dt>Caches</dt><dd>{p.caches.hit.length} reused · {p.caches.built.length} built
          {p.caches.built.length > 0 && <div className="dim xs" title={p.caches.built.join('\n')}>built: {p.caches.built.join(', ')}</div>}</dd></>}
        {p.cacheConflicts && p.cacheConflicts.length > 0 && <><dt>Conflicts</dt><dd className="err-text">{p.cacheConflicts.join(', ')}</dd></>}
        {p.lineages && p.lineages.length > 0 && <><dt>Lineages</dt><dd>{p.lineages.map((l, i) => (
          <div key={i}><code title={l.summary}>{l.label ?? 'unlabelled'}</code>
            {l.freezeEpoch != null && <span className="dim"> · froze at {l.freezeEpoch}</span>}
            {l.val_align != null && <span className="dim"> · val_align {fmtAlign(l.val_align)}</span>}
            {l.taxonomyLineageStatus && <span className={l.taxonomyLineageStatus === 'pass' ? 'dim' : 'warn-text'}> · taxonomy {l.taxonomyLineageStatus}</span>}
          </div>))}</dd></>}
        {p.environment && <><dt>Trained on</dt><dd className="env"><EnvSummary env={p.environment} keys={['backend', 'gpu', 'torch', 'numpy', 'cuda', 'python', 'trainer']} /></dd></>}
        {drift && <><dt>Drift</dt><dd className="warn-text">Differs from the clade's anchor: {drift}</dd></>}
      </dl>
    </section>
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
