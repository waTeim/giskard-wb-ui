import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { isActive, isEditable, isTerminal, type Clade, type CladeMember, type Environment, type Options, type PublishedLineage, type Run } from '../api';
import { isGone, useAllRuns, useClade } from '../queries';
import { ExtendDialog } from './ExtendDialog';
import { CopyButton, ErrorBox, StateBadge } from './ui';

/* The Clade tab (frontend_brief.md, "Clades"; docs/incremental_workspaces.md). Members come from
 * GET /clade. The runs list (already polled elsewhere) supplies what the clade record lacks: each
 * member's origin and environment, and children that haven't finished and published yet. */

const DRIFT_KEYS: (keyof Environment)[] = ['backend', 'torch', 'numpy', 'cuda'];

/** "backend mps (anchor cuda), torch 2.5.1 (anchor 2.4.0)", or null when they agree. */
export function envDrift(env?: Environment | null, anchor?: Environment | null): string | null {
  if (!env || !anchor) return null;
  const diffs = DRIFT_KEYS.filter(k => env[k] != null && anchor[k] != null && env[k] !== anchor[k]).map(k => `${k} ${env[k]} (anchor ${anchor[k]})`);
  return diffs.length ? diffs.join(', ') : null;
}

export const fmtAlign = (v: number | null | undefined) => (v == null ? '—' : Math.abs(v) >= 0.001 ? v.toFixed(4) : v.toExponential(2));

/** A child that isn't a member yet: created by /extend from a member, without a published publication. */
interface Node { m: CladeMember; children: Node[]; pending: Run[] }

function buildTree(members: CladeMember[], pending: Map<string, Run[]>): Node[] {
  const ids = new Set(members.map(m => m.runId));
  const byParent = new Map<string, CladeMember[]>();
  const roots: CladeMember[] = [];
  // The API orders members anchor first, then by depth and creation time: keep that order.
  for (const m of members) {
    if (m.parent && ids.has(m.parent) && m.parent !== m.runId) byParent.set(m.parent, [...(byParent.get(m.parent) ?? []), m]);
    else roots.push(m);
  }
  const seen = new Set<string>();
  const grow = (m: CladeMember): Node => {
    seen.add(m.runId);
    return { m, children: (byParent.get(m.runId) ?? []).filter(c => !seen.has(c.runId)).map(grow), pending: pending.get(m.runId) ?? [] };
  };
  const forest = roots.map(grow);
  for (const m of members) if (!seen.has(m.runId)) forest.push(grow(m)); // a parent cycle: show, don't drop
  return forest;
}

function LineageChips({ lineages }: { lineages: PublishedLineage[] }) {
  if (!lineages.length) return null;
  return (
    <div className="lineage-chips">
      {lineages.map((l, i) => (
        <span key={i} className="chip" title={l.summary}>
          <code>{l.label ?? 'unlabelled'}</code>
          {l.freezeEpoch != null && <span className="dim"> · froze {l.freezeEpoch}</span>}
          {l.val_align != null && <span className="dim"> · val_align {fmtAlign(l.val_align)}</span>}
          {l.taxonomyLineageStatus && l.taxonomyLineageStatus !== 'pass' && <span className="warn-text"> · taxonomy {l.taxonomyLineageStatus}</span>}
        </span>
      ))}
    </div>
  );
}

function MemberNode({ m, current, run, anchorEnv, onExtend }: {
  m: CladeMember; current: string; run?: Run; anchorEnv: Environment | null; onExtend: (r: Run) => void;
}) {
  const here = m.runId === current;
  const drift = envDrift(run?.publication?.environment, anchorEnv);
  return (
    <div className={`clade-node${here ? ' here' : ''}`}>
      <div className="row tight">
        {here ? <strong>{m.name}</strong> : <Link to={`/runs/${m.runId}`}>{m.name}</Link>}
        {here && <span className="dim xs">this run</span>}
        <StateBadge state={m.state} />
        <span className="tag">{m.mode}</span>
        {run?.publication?.layout === 'archives' && <span className="tag" title="Published as indexed tar archives; children need giskard_trainer 0.9.0 or newer">archives</span>}
        {run?.origin?.kind === 'import' && <Link className="tag imported" to={`/imports/${run.origin.importId}`} title="Created by an import">imported</Link>}
        {m.mode === 'fork' && m.fromEpoch != null && <span className="dim xs">from epoch {m.fromEpoch}{m.moreEpochs != null ? ` (+${m.moreEpochs})` : ''}</span>}
        {m.artifactLabel && <code className="xs">{m.artifactLabel}</code>}
        {m.exitCode != null && m.exitCode !== 0 && <span className="err-text xs">exit {m.exitCode}</span>}
        <span className="grow" />
        {!here && <Link className="btn sm" to={`/runs/${m.runId}`}>Open</Link>}
        <button type="button" className="btn sm" disabled={!run || !isTerminal(run.execution.state)} title={run ? undefined : 'Loading the run…'} onClick={() => run && onExtend(run)}>Extend…</button>
      </div>
      <div className="dim xs"><code>{m.runId}</code> · depth {m.depth}</div>
      <LineageChips lineages={m.lineages} />
      {drift && <div className="warn-text xs" role="note">Environment differs from the anchor: {drift}</div>}
    </div>
  );
}

function PendingNode({ run }: { run: Run }) {
  const s = run.execution.state;
  const note = !isTerminal(s) ? (s === 'draft' ? 'draft' : s === 'unscheduled' ? 'couldn’t be scheduled; start it again' : 'in progress')
    : run.publication?.state === 'missing' ? 'ended without publishing'
    : run.publication?.state === 'invalid' ? 'publication unreadable' : 'not published';
  return (
    <div className="clade-node pending">
      <div className="row tight">
        <Link to={`/runs/${run.id}`}>{run.name}</Link>
        <StateBadge state={s} sky={run.execution.skyStatus} />
        {run.extension && <span className="tag">{run.extension.mode}</span>}
        {run.extension?.mode === 'fork' && run.extension.fromEpoch != null && <span className="dim xs">from epoch {run.extension.fromEpoch}{run.extension.moreEpochs != null ? ` (+${run.extension.moreEpochs})` : ''}</span>}
        <span className="dim xs">{note}; not a member yet</span>
      </div>
    </div>
  );
}

function Tree({ nodes, current, runs, anchorEnv, onExtend }: {
  nodes: Node[]; current: string; runs: Map<string, Run>; anchorEnv: Environment | null; onExtend: (r: Run) => void;
}) {
  return (
    <ul className="clade-tree">
      {nodes.map(n => (
        <li key={n.m.runId}>
          <MemberNode m={n.m} current={current} run={runs.get(n.m.runId)} anchorEnv={anchorEnv} onExtend={onExtend} />
          {(n.children.length > 0 || n.pending.length > 0) && (
            <ul className="clade-tree">
              {n.children.map(c => <li key={c.m.runId}><Tree nodes={[c]} current={current} runs={runs} anchorEnv={anchorEnv} onExtend={onExtend} /></li>)}
              {n.pending.map(p => <li key={p.id}><PendingNode run={p} /></li>)}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

export function EnvSummary({ env, keys = ['torch', 'numpy', 'backend', 'gpu'] }: { env?: Environment | null; keys?: (keyof Environment)[] }) {
  if (!env) return <span className="dim">not recorded</span>;
  const parts = keys.filter(k => env[k] != null);
  if (!parts.length) return <span className="dim">not recorded</span>;
  return <>{parts.map(k => <span key={k} className="env-part"><span className="dim">{k === 'gpu' ? 'GPU' : k}</span> <code>{String(env[k])}</code></span>)}</>;
}

function LineageComparison({ clade }: { clade: Clade }) {
  const rows = clade.members.flatMap(m => m.lineages.map(l => ({ m, l })))
    .sort((a, b) => (a.l.val_align ?? Infinity) - (b.l.val_align ?? Infinity));
  if (!rows.length) return null;
  return (
    <section className="card span flush">
      <h2>Lineages <span className="note dim">every member's, best val_align first (lower is better)</span></h2>
      <div className="table-scroll">
        <table className="files">
          <thead><tr><th>Lineage</th><th>Run</th><th className="r">val_align</th><th className="r">Froze at</th><th>Taxonomy</th></tr></thead>
          <tbody>
            {rows.map(({ m, l }, i) => (
              <tr key={i}>
                <td className="mono" title={l.summary}>{l.label ?? 'unlabelled'}</td>
                <td><Link to={`/runs/${m.runId}`}>{m.name}</Link></td>
                <td className="num r">{fmtAlign(l.val_align)}</td>
                <td className="num r">{l.freezeEpoch ?? '—'}</td>
                <td className={l.taxonomyLineageStatus && l.taxonomyLineageStatus !== 'pass' ? 'warn-text' : 'dim'}>{l.taxonomyLineageStatus ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function CladeView({ run, options }: { run: Run; options?: Options }) {
  const q = useClade(run.id);
  const all = useAllRuns(false);
  const [extending, setExtending] = useState<Run | null>(null);
  const [showCaches, setShowCaches] = useState(false);
  const c = q.data;

  const runs = useMemo(() => new Map((all.data?.runs ?? []).map(r => [r.id, r])), [all.data]);
  const memberIds = useMemo(() => new Set(c?.members.map(m => m.runId) ?? []), [c]);
  // Children made from a member that haven't published yet (drafts, running, or ended unpublished).
  const pending = useMemo(() => {
    const map = new Map<string, Run[]>();
    for (const r of runs.values()) {
      const p = r.extension?.parentRunId;
      if (!p || !memberIds.has(p) || memberIds.has(r.id) || r.publication?.state === 'published') continue;
      map.set(p, [...(map.get(p) ?? []), r]);
    }
    return map;
  }, [runs, memberIds]);
  const tree = useMemo(() => buildTree(c?.members ?? [], pending), [c, pending]);

  // No polling: refetch when a pending child finishes (it may have joined the clade), or publishes.
  const unfinished = [...pending.values()].flat().filter(r => isEditable(r.execution.state) || isActive(r.execution.state) || (isTerminal(r.execution.state) && !r.publication)).map(r => r.id);
  const key = unfinished.join(',');
  const prev = useRef<string[]>([]);
  const { refetch } = q;
  useEffect(() => {
    const now = key ? key.split(',') : [];
    if (prev.current.some(id => !now.includes(id))) refetch();
    prev.current = now;
  }, [key, refetch]);

  if (isGone(q.error)) {
    return (
      <p className="empty dashed">
        {!isTerminal(run.execution.state) ? 'A run joins its clade once it has finished and published its outputs.'
          : run.publication?.state === 'missing' ? 'This run ended without publishing, so it isn’t in a clade.'
          : run.publication?.state === 'invalid' ? 'This run’s provenance couldn’t be read, so it isn’t in a clade.'
          : 'This run isn’t in a clade.'}
      </p>
    );
  }
  if (q.error && !c) return <div className="section-gap"><ErrorBox error={q.error} onRetry={() => q.refetch()} /></div>;
  if (!c) return <p className="empty dashed">Loading the clade…</p>;

  const baseName = c.base.replace(/\/$/, '').split('/').pop() || c.base;
  const me = c.members.find(m => m.runId === run.id);
  // A child of a full-workspace run uses the parent's outputs as its base, so it anchors a new clade.
  const newClade = !!run.extension && me?.mode === 'anchor';
  return (
    <div className="def">
      <section className="card span">
        <div className="clade-head">
          <div>
            <h2>Clade of {c.id === run.id ? (c.name ?? c.id) : <Link to={`/runs/${c.id}`}>{c.name ?? c.id}</Link>}</h2>
            <div className="dim xs">
              {c.members.length} {c.members.length === 1 ? 'member' : 'members'} · {c.cachesUsed.length} {c.cachesUsed.length === 1 ? 'cache' : 'caches'} used
              {c.cachesUsed.length > 0 && <> · <button type="button" className="link" aria-expanded={showCaches} onClick={() => setShowCaches(s => !s)}>{showCaches ? 'hide' : 'show'}</button></>}
            </div>
          </div>
          <dl className="kv clade-kv">
            <dt>Base</dt><dd><code title={c.base}>{baseName}</code></dd>
            <dt>Fingerprint</dt><dd><span className="path"><code title={c.datasetFingerprint}>{c.datasetFingerprint.slice(0, 12)}…</code><CopyButton text={c.datasetFingerprint} label="Copy dataset fingerprint" /></span></dd>
            <dt>Anchor env</dt><dd className="env"><EnvSummary env={c.environment} /></dd>
          </dl>
        </div>
        {showCaches && <ul className="cache-list">{c.cachesUsed.map(x => <li key={x}><code>{x}</code></li>)}</ul>}
      </section>

      <section className="card span flush">
        <h2>Family tree <span className="note dim">{all.isPending ? 'loading run details…' : 'dashed: children that haven’t finished and published'}</span></h2>
        {newClade && <div className="strip">This run extends <Link to={`/runs/${run.extension!.parentRunId}`}>its parent</Link> but anchors a new clade: the parent used a full workspace, so its outputs became this run's base.</div>}
        <div className="pad"><Tree nodes={tree} current={run.id} runs={runs} anchorEnv={c.environment} onExtend={setExtending} /></div>
      </section>

      <LineageComparison clade={c} />

      {extending && options && <ExtendDialog run={extending} options={options} onClose={() => setExtending(null)} />}
    </div>
  );
}
