import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, api, minChildTrainer, type ExtendInput, type Options, type Run } from '../api';
import { keys, useCheckpoints } from '../queries';
import { Input, SelectField } from './form';
import { ErrorBox, Segmented } from './ui';

const LABEL_RE = /^[A-Za-z0-9._-]+$/;
type Mode = 'continue' | 'fork';

/**
 * Fork or continue a finished run into a new draft (docs/run_extension.md): GET /checkpoints, then
 * POST /extend, then open the draft in the form for review.
 */
export function ExtendDialog({ run, options: o, onClose }: { run: Run; options: Options; onClose: () => void }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const cp = useCheckpoints(run.id);
  const lineages = useMemo(() => cp.data?.lineages ?? [], [cp.data]);
  const canContinue = lineages.some(l => l.latest);
  const canFork = lineages.some(l => l.checkpoints.some(c => c.forkable));
  const [mode, setMode] = useState<Mode>('continue');
  const [lineage, setLineage] = useState('');
  const [epoch, setEpoch] = useState('');
  const [more, setMore] = useState('');
  const [maxMoving, setMaxMoving] = useState('');
  const [artifactLabel, setArtifactLabel] = useState('');
  const [runName, setRunName] = useState('');
  const [name, setName] = useState('');
  const [gpuType, setGpuType] = useState(run.compute.gpuType);
  const [gpuCount, setGpuCount] = useState(String(run.compute.gpuCount));
  const [maxMin, setMaxMin] = useState(run.compute.maxRuntimeMinutes ? String(run.compute.maxRuntimeMinutes) : '');
  const [advanced, setAdvanced] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [issues, setIssues] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => { dialog.current?.focus(); }, []);

  // Default to what the run offers once the checkpoints are known.
  useEffect(() => {
    if (!cp.data) return;
    if (!canContinue && canFork) setMode('fork');
    const forkable = lineages.filter(l => l.checkpoints.some(c => c.forkable));
    if (forkable.length) setLineage(forkable[0].checkpointDir);
  }, [cp.data, canContinue, canFork, lineages]);

  const lin = lineages.find(l => l.checkpointDir === lineage);
  const gpu = o.gpus.find(g => g.type === gpuType);
  const E = Number(epoch), N = Number(more);
  const minMax = epoch && more && Number.isInteger(E) && Number.isInteger(N) ? E + N + 1 : undefined;

  const validate = () => {
    const e: Record<string, string> = {};
    if (mode === 'fork') {
      if (lineages.length > 1 && !lin) e.lineage = 'Choose a training history';
      if (!epoch) e.fromEpoch = 'Choose a checkpoint epoch';
      if (!more.trim() || !Number.isInteger(N) || N < 1) e.moreEpochs = 'A whole number of epochs, at least 1';
      if (maxMoving.trim() && (!Number.isInteger(Number(maxMoving)) || (minMax != null && Number(maxMoving) < minMax))) e.maxMovingEpochs = minMax != null ? `At least ${minMax}` : 'A whole epoch number';
      if (artifactLabel.trim() && !LABEL_RE.test(artifactLabel.trim())) e.artifactLabel = 'Letters, digits, ".", "_" and "-" only';
      if (runName.trim() && !LABEL_RE.test(runName.trim())) e.runName = 'Letters, digits, ".", "_" and "-" only';
    }
    if (name.trim().length > 128) e.name = 'At most 128 characters';
    if (!gpu) e.gpuType = 'Choose a GPU type';
    else if (!gpu.counts.includes(Number(gpuCount))) e.gpuCount = `Choose a count offered for ${gpu.label}`;
    const mx = Number(maxMin);
    if (maxMin.trim() && (!Number.isInteger(mx) || mx < 1 || mx > o.limits.maxRuntimeMinutes)) e.maxMin = `Whole minutes up to ${o.limits.maxRuntimeMinutes}`;
    return e;
  };

  const submit = async () => {
    const e = validate();
    setErrors(e); setIssues([]); setError(null);
    if (Object.keys(e).length) return;
    const compute = { gpuType, gpuCount: Number(gpuCount), ...(maxMin.trim() ? { maxRuntimeMinutes: Number(maxMin) } : {}) };
    const common = { ...(name.trim() ? { name: name.trim() } : {}), compute };
    const body: ExtendInput = mode === 'continue' ? { mode, ...common } : {
      mode, fromEpoch: E, moreEpochs: N,
      ...(lineages.length > 1 && lin ? { lineage: lin.checkpointDir } : {}),
      ...(maxMoving.trim() ? { maxMovingEpochs: Number(maxMoving) } : {}),
      ...(artifactLabel.trim() ? { artifactLabel: artifactLabel.trim() } : {}),
      ...(runName.trim() ? { runName: runName.trim() } : {}),
      ...common,
    };
    setBusy(true);
    try {
      const child = await api.extend(run.id, body);
      qc.setQueryData(keys.run(child.id), child);
      qc.invalidateQueries({ queryKey: keys.runs() });
      nav(`/runs/${child.id}/edit`);
    } catch (err) {
      // 422 not_extendable: the reason is in details.
      if (err instanceof ApiError && Array.isArray(err.details) && err.details.length) {
        setIssues(err.details.map(d => (typeof d === 'string' ? d : d?.message ? `${d.path ? `${d.path}: ` : ''}${d.message}` : JSON.stringify(d))));
      } else if (err instanceof ApiError && typeof err.details === 'string') setIssues([err.details]);
      else setError(err);
    } finally { setBusy(false); }
  };

  const noCheckpoints = cp.data && !canContinue && !canFork;
  return (
    <div className="overlay" onMouseDown={ev => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div ref={dialog} className="dialog" role="dialog" aria-modal="true" aria-label="Extend run" tabIndex={-1}
        onKeyDown={ev => { if (ev.key === 'Escape') { ev.stopPropagation(); onClose(); } }}>
        <div className="dialog-head">
          <h2>Extend {run.name}</h2>
          <button type="button" className="btn icon xs" aria-label="Close" title="Close" onClick={onClose}>✕</button>
        </div>
        <div className="dialog-body dialog-form">
          {cp.isPending && <p className="empty">Reading the run's checkpoints…</p>}
          {cp.error != null && <ErrorBox error={cp.error} onRetry={() => cp.refetch()} />}
          {noCheckpoints && <p className="empty">This run has no resumable checkpoints, so it can't be continued or forked.</p>}
          {cp.data && !noCheckpoints && (
            <>
              <Segmented label="Extension mode" value={mode} onChange={v => { setMode(v); setErrors({}); setIssues([]); }}
                options={[...(canContinue ? [{ value: 'continue' as Mode, label: 'Continue' }] : []), ...(canFork ? [{ value: 'fork' as Mode, label: 'Fork' }] : [])]} />
              <p className="dim xs">{mode === 'continue'
                ? 'Resume from the newest checkpoint, with the same artifact, names and settings.'
                : 'Train on from the end of an epoch with more epochs of moving prototypes, as a new artifact.'}</p>

              {mode === 'fork' && (
                <div className="row-fields">
                  {lineages.length > 1 && (
                    <SelectField label="Training history" basis="100%" value={lineage} error={errors.lineage}
                      options={[{ value: '', label: 'Choose…' }, ...lineages.map(l => ({ value: l.checkpointDir, label: `${l.artifactLabel ?? l.checkpointDir}${l.runName ? ` · ${l.runName}` : ''}` }))]}
                      onChange={v => { setLineage(v); setEpoch(''); }} />
                  )}
                  <SelectField label="From epoch" basis="180px" value={epoch} error={errors.fromEpoch}
                    help={lin?.freezeEpoch != null ? `Prototypes froze at epoch ${lin.freezeEpoch}; only earlier epochs can be forked` : undefined}
                    options={[{ value: '', label: 'Choose…' }, ...(lin?.checkpoints ?? []).filter(c => c.forkable).map(c => ({ value: String(c.epoch), label: String(c.epoch) }))]}
                    onChange={setEpoch} />
                  <Input label="More epochs" type="number" min={1} basis="140px" value={more} error={errors.moreEpochs} placeholder="200" onChange={setMore} />
                  {lin && <p className="dim xs full">Checkpoints {lin.checkpoints.map(c => c.epoch).join(', ')}{lin.freezeEpoch != null ? ` · frozen at ${lin.freezeEpoch} (later epochs can't be forked)` : ''}</p>}
                  <div className="full"><button type="button" className="link" aria-expanded={advanced} onClick={() => setAdvanced(a => !a)}>{advanced ? 'Hide advanced' : 'Advanced'}</button></div>
                  {advanced && (
                    <>
                      <Input label="Max moving epochs" type="number" basis="160px" value={maxMoving} error={errors.maxMovingEpochs} placeholder={minMax ? `≥ ${minMax}` : 'parent’s, shifted'} onChange={setMaxMoving} />
                      <Input label="Artifact label" basis="180px" value={artifactLabel} error={errors.artifactLabel} placeholder={lin?.artifactLabel ? `${lin.artifactLabel}_plus${more || 'N'}` : ''} onChange={setArtifactLabel} />
                      <Input label="Trainer run name" basis="180px" value={runName} error={errors.runName} placeholder={lin?.runName ? `${lin.runName}_plus${more || 'N'}` : ''} onChange={setRunName} />
                    </>
                  )}
                </div>
              )}

              <div className="row-fields">
                <Input label="Draft name (optional)" sans basis="100%" value={name} error={errors.name} placeholder="server default" onChange={setName} />
                <SelectField label="GPU type" value={gpuType} error={errors.gpuType}
                  options={[...o.gpus.map(g => ({ value: g.type, label: g.label })), ...(gpu ? [] : [{ value: gpuType, label: `${gpuType} (not offered)` }])]}
                  onChange={v => { setGpuType(v); const g = o.gpus.find(x => x.type === v); if (g && !g.counts.includes(Number(gpuCount))) setGpuCount(String(g.counts[0])); }} />
                <SelectField label="GPU count" basis="110px" value={gpuCount} error={errors.gpuCount}
                  options={(gpu?.counts ?? [Number(gpuCount)]).map(n => ({ value: String(n), label: String(n) }))} onChange={setGpuCount} />
                <Input label="Max runtime (minutes)" type="number" min={1} max={o.limits.maxRuntimeMinutes} basis="200px" value={maxMin} error={errors.maxMin}
                  placeholder={`Server maximum (${o.limits.maxRuntimeMinutes})`} onChange={setMaxMin} />
              </div>
              {run.workspace?.mode === 'incremental' || run.publication?.layout === 'archives' ? (
                <p className="dim xs">This run {run.publication?.layout === 'archives' ? 'published its checkpoints as indexed archives' : 'used an incremental workspace'}, so the new run must use an incremental workspace too: it keeps this run's results destination, and its trainer must stay <code>giskard_trainer</code> {minChildTrainer(run)} or newer. It joins this run's clade.</p>
              ) : null}
              <p className="field-warn">The parent's runtime limit is usually too short: allow for {mode === 'fork' ? 'the moving epochs and the Phase C training after them' : 'the remaining epochs'}.</p>

              {issues.length > 0 && <div className="summary" role="alert"><strong>The server can't extend this run</strong><ul>{issues.map((m, i) => <li key={i}>{m}</li>)}</ul></div>}
              {error != null && <ErrorBox error={error} />}
            </>
          )}
        </div>
        <div className="dialog-foot">
          <span className="summary-path">The new draft opens in the form for review before it starts.</span>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy || !cp.data || !!noCheckpoints} onClick={submit}>{busy ? 'Creating…' : mode === 'fork' ? 'Create fork' : 'Create continuation'}</button>
        </div>
      </div>
    </div>
  );
}
