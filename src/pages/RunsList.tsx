import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { SKY_PHASE, isTerminal, type Run, type RunState } from '../api';
import { useAllRuns } from '../queries';
import { absTime } from '../format';
import { Duration, ErrorBox, Segmented, StateBadge, Time } from '../components/ui';

const PREVIEW = 5;       // finished groups show this many rows until expanded
const FLAT_PREVIEW = 50; // "Newest first" view
const byNewest = (a: Run, b: Run) => b.createdAt.localeCompare(a.createdAt);

// Final states start collapsed (there for review); active work and drafts start open.
// The user's choices are remembered in localStorage (a UI preference only).
const DEFAULT_COLLAPSED: string[] = ['failed', 'succeeded', 'stopped', 'aborted'];

// Within queued, runs already booting come first: they are closest to running.
const booting = (r: Run) => (r.execution.skyStatus && SKY_PHASE[r.execution.skyStatus] === 'booting' ? 0 : 1);
const withinGroup = (key: string, list: Run[]) => (key === 'queued' ? [...list].sort((a, b) => booting(a) - booting(b)) : list);
const COLLAPSE_KEY = 'gw.collapsedGroups';
function loadCollapsed(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? '{}') ?? {}; } catch { return {}; }
}

interface Group { key: string; label: string | null; dot: RunState | null; runs: Run[]; limit: number }

// Groups, most important first: active work, then drafts, then finished runs. Queued (with its
// booting sub-status) is entering the running state; stopping and aborting are leaving it, so they share a group.
const GROUPS: { key: string; states: RunState[] }[] = [
  { key: 'running', states: ['running'] }, { key: 'queued', states: ['queued'] }, { key: 'submitting', states: ['submitting'] },
  { key: 'stopping', states: ['stopping', 'aborting'] }, { key: 'unscheduled', states: ['unscheduled'] }, { key: 'draft', states: ['draft'] },
  { key: 'failed', states: ['failed'] }, { key: 'succeeded', states: ['succeeded'] }, { key: 'stopped', states: ['stopped'] }, { key: 'aborted', states: ['aborted'] },
];

export function RunsList() {
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const mine = sp.get('mine') === 'true';
  const grouped = sp.get('view') !== 'newest';
  const q = useAllRuns(mine);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsed);
  const isCollapsed = (key: string) => collapsed[key] ?? DEFAULT_COLLAPSED.includes(key);
  const toggleGroup = (key: string) => setCollapsed(prev => {
    const next = { ...prev, [key]: !(prev[key] ?? DEFAULT_COLLAPSED.includes(key)) };
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(next)); } catch { /* storage blocked */ }
    return next;
  });
  const setParam = (k: string, v: string | null) => {
    const p = new URLSearchParams(sp);
    if (v) p.set(k, v); else p.delete(k);
    setSp(p, { replace: true });
  };

  const runs = useMemo(() => q.data?.runs ?? [], [q.data]);

  // Other clients add runs at any time: highlight rows that appear after the list first loaded.
  const seen = useRef<{ key: string; at: Map<string, number> } | null>(null);
  if (q.data && !q.isPlaceholderData) {
    const now = Date.now(), key = String(mine);
    if (seen.current?.key !== key) seen.current = { key, at: new Map(runs.map(r => [r.id, 0])) };
    else for (const r of runs) if (!seen.current.at.has(r.id)) seen.current.at.set(r.id, now);
  }
  const isFresh = (id: string) => Date.now() - (seen.current?.at.get(id) ?? 0) < 4000;

  // Grouped by state (active first, then drafts, then finished), newest first within each group.
  const groups = useMemo<Group[]>(() => {
    const sorted = [...runs].sort(byNewest);
    if (!grouped) return [{ key: 'all', label: null, dot: null, runs: sorted, limit: FLAT_PREVIEW }];
    return GROUPS
      .map(g => ({ key: g.key, label: g.states.join(' / '), dot: g.states[0], runs: withinGroup(g.key, sorted.filter(r => g.states.includes(r.execution.state))), limit: isTerminal(g.states[0]) ? PREVIEW : Infinity }))
      .filter(g => g.runs.length);
  }, [runs, grouped]);

  return (
    <>
      <div className="list-head">
        <h1>Runs</h1>
        {q.data && <span className="dim">{runs.length} {runs.length === 1 ? 'run' : 'runs'}</span>}
        <span className="grow" />
        <Segmented label="Order" value={grouped ? 'state' : 'newest'} onChange={v => setParam('view', v === 'newest' ? 'newest' : null)}
          options={[{ value: 'state', label: 'By state' }, { value: 'newest', label: 'Newest first' }]} />
        <Segmented label="Filter runs" value={mine ? 'mine' : 'all'} onChange={v => setParam('mine', v === 'mine' ? 'true' : null)}
          options={[{ value: 'all', label: 'All runs' }, { value: 'mine', label: 'My runs' }]} />
        <Link className="btn primary" to="/runs/new">New run</Link>
      </div>

      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {q.data?.truncated && <div className="notice info" role="status"><span>Showing the newest {runs.length} of {q.data.total} runs.</span></div>}

      <div className="surface">
        <table className="runs">
          <thead>
            <tr><th>Name</th><th>State</th><th>GPU</th><th>Created by</th><th>Created</th><th>Duration</th><th><span className="sr">Actions</span></th></tr>
          </thead>
          {groups.map(g => {
            const open = !!expanded[g.key];
            const closed = !!g.label && isCollapsed(g.key);
            const shown = closed ? [] : open ? g.runs : g.runs.slice(0, g.limit);
            return (
              <tbody key={g.key}>
                {g.label && (
                  <tr className="group">
                    <th colSpan={7} scope="colgroup">
                      <button type="button" aria-expanded={!closed} onClick={() => toggleGroup(g.key)}>
                        <span className="chev" aria-hidden="true">{closed ? '▸' : '▾'}</span>
                        <span className={`dot st-${g.dot}`} aria-hidden="true" />{g.label} <span className="count">{g.runs.length}</span>
                      </button>
                    </th>
                  </tr>
                )}
                {shown.map(r => <Row key={r.id} run={r} fresh={isFresh(r.id)} onOpen={() => nav(`/runs/${r.id}`)} />)}
                {!closed && g.runs.length > g.limit && (
                  <tr className="more">
                    <td colSpan={7}>
                      <button type="button" className="link" onClick={() => setExpanded(x => ({ ...x, [g.key]: !open }))}>
                        {open ? 'Show fewer' : `Show all ${g.runs.length}`}
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            );
          })}
        </table>
        {q.isPending && <p className="empty">Loading runs…</p>}
        {q.data && !runs.length && <p className="empty">{mine ? 'You have no runs yet.' : 'No runs yet.'} Create one with New run.</p>}
      </div>
    </>
  );
}

function Row({ run: r, fresh, onOpen }: { run: Run; fresh: boolean; onOpen: () => void }) {
  const e = r.execution;
  return (
    <tr className={fresh ? 'clickable fresh' : 'clickable'} onClick={ev => { if (!(ev.target as HTMLElement).closest('a,button')) onOpen(); }}>
      <td className="name"><Link to={`/runs/${r.id}`}>{r.name}</Link>{r.origin?.kind === 'import' && <span className="tag imported" title="Created by an import">imported</span>}{r.extension && <span className="tag" title={r.extension.mode === 'fork' ? `Fork at epoch ${r.extension.fromEpoch ?? '?'}` : 'Continuation'}>{r.extension.mode}</span>}<div className="mono dim xs">{r.id}</div></td>
      <td><StateBadge state={e.state} sky={e.skyStatus} /></td>
      <td className="mono" data-label="GPU">{r.compute.gpuCount} × {r.compute.gpuType}</td>
      <td data-label="By" title={r.owner.subject}>{r.owner.name ?? r.owner.subject}</td>
      <td data-label="Created" title={absTime(r.createdAt)}><Time iso={r.createdAt} /></td>
      <td data-label="Duration"><Duration start={e.startedAt} end={e.finishedAt} /></td>
      <td className="act"><Link className="btn sm" to={`/runs/new?from=${encodeURIComponent(r.id)}`}>Duplicate</Link></td>
    </tr>
  );
}
