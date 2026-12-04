import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, IMPORT_BUSY, api, type FieldIssue, type FileAction, type Import, type ImportInput, type ImportKind, type ImportState, type Lineage, type Options } from '../api';
import { isGone, keys, useCheckpoints, useConfigChoices, useFinishedRuns, useImport, useImportAction, useImports, useOptions } from '../queries';
import { convertText, textError, type TextFormat } from '../configText';
import { bytes } from '../format';
import { PathField, matchLocation, type Pick } from '../components/Browse';
import { Input, Section, SelectField } from '../components/form';
import { Confirm, CopyButton, ErrorBox, PathText, Segmented, Time, useToast } from '../components/ui';
import { LayerCard, inlineBytes, isText, layerFrom, layerTo, uid, type Errors, type Layer } from './RunForm';

const STATE_TONE: Record<ImportState, string> = {
  checking: 'submitting', ready: 'queued', rejected: 'failed', transferring: 'running', completed: 'succeeded', failed: 'failed',
};
const busy = (i: Import) => IMPORT_BUSY.includes(i.state);

export function ImportBadge({ state }: { state: ImportState }) {
  return <span className={`badge st-${STATE_TONE[state]}`}>{state}</span>;
}

/** Bytes done of the total, counting the file in flight. */
function progress(i: Import): { done: number; total: number } | null {
  const t = i.transfer;
  if (!t || !t.bytes) return null;
  return { done: Math.min(t.bytes, t.doneBytes + (t.currentFileBytes ?? 0)), total: t.bytes };
}

function Progress({ imp }: { imp: Import }) {
  const p = progress(imp);
  if (!p) return null;
  const pct = Math.floor((p.done / p.total) * 100);
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Transfer progress">
      <div className="progress-bar"><span style={{ width: `${pct}%` }} /></div>
      <span className="num xs dim">{pct}% · {bytes(p.done)} of {bytes(p.total)} · {imp.transfer!.doneFiles} of {imp.transfer!.files} files</span>
    </div>
  );
}

function Disabled() {
  return (
    <div className="notice neutral" role="status">
      <span>Imports are turned off on this server: it has no staging locations (<code>storage.staging_locations</code>).</span>
    </div>
  );
}

export function ImportsList() {
  const nav = useNavigate();
  const q = useImports();
  const options = useOptions();
  const enabled = !!options.data?.stagingLocations?.length;
  const list = q.data?.imports ?? [];
  return (
    <>
      <div className="list-head">
        <h1>Imports</h1>
        {q.data && <span className="dim">{q.data.total} {q.data.total === 1 ? 'import' : 'imports'}</span>}
        <span className="grow" />
        {enabled && <Link className="btn primary" to="/imports/new">New import</Link>}
      </div>
      <p className="dim lead">Bring in datasets and runs built on a local machine: upload them to a staging location, then check and commit them here.</p>
      {options.data && !enabled && <Disabled />}
      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {q.data && q.data.total > list.length && <div className="notice info" role="status"><span>Showing the newest {list.length} of {q.data.total} imports.</span></div>}
      <div className="surface">
        <table className="runs">
          <thead><tr><th>Name</th><th>Kind</th><th>State</th><th className="r">Size</th><th>Created by</th><th>Created</th></tr></thead>
          <tbody>
            {list.map(i => (
              <tr key={i.id} className="clickable" onClick={ev => { if (!(ev.target as HTMLElement).closest('a,button')) nav(`/imports/${i.id}`); }}>
                <td className="name"><Link to={`/imports/${i.id}`}>{i.name}</Link><div className="mono dim xs">{i.id}</div></td>
                <td data-label="Kind">{i.kind}</td>
                <td><ImportBadge state={i.state} />{i.state === 'transferring' && <Progress imp={i} />}</td>
                <td className="num r" data-label="Size">{i.check ? `${bytes(i.check.transfer.bytes)} · ${i.check.transfer.files} files` : '—'}</td>
                <td data-label="By" title={i.owner.subject}>{i.owner.name ?? i.owner.subject}</td>
                <td data-label="Created"><Time iso={i.createdAt} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        {q.isPending && <p className="empty">Loading imports…</p>}
        {q.data && !list.length && <p className="empty">No imports yet.{enabled ? ' Start one with New import.' : ''}</p>}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ create */

type RunMode = 'clade' | 'child';
interface Form {
  kind: ImportKind; name: string; staging: Pick | null; destination: string;
  runMode: RunMode;
  // new clade
  dataset: Pick | null; trainer: Pick | null; entrypoint: string; layers: Layer[];
  gpuType: string; gpuCount: string; maxMin: string;
  // child
  parentRunId: string; extMode: 'fork' | 'continue'; fromEpoch: string; artifactLabel: string;
  // assets: a new clade sends them; a child sends them only to replace the parent's
  assets: Asset[]; overrideAssets: boolean;
}
interface Asset { uid: number; file: Pick | null }
const assetName = (key: string) => key.split('/').pop() ?? key;

const LABEL_RE = /^[A-Za-z0-9._-]+$/;

/** API field paths (`staging.prefix`, `compute.gpuCount`, `config.1`) to form error keys. */
function errorKey(path: string): string | undefined {
  const p = path.replace(/\[(\d+)\]/g, '.$1');
  const m = p.match(/^config\.(\d+)/);
  if (m) return `config.${m[1]}`;
  const a = p.match(/^assets\.(\d+)/);
  if (a) return `assets.${a[1]}`;
  if (p === 'assets') return 'assetsTotal';
  for (const k of ['name', 'staging', 'destination', 'dataset', 'parentRunId', 'extension.fromEpoch', 'extension.artifactLabel', 'trainer.entrypoint', 'trainer', 'compute.gpuType', 'compute.gpuCount', 'compute.maxRuntimeMinutes', 'config']) {
    if (p === k || p.startsWith(`${k}.`)) return k === 'config' ? 'configTotal' : k;
  }
  return undefined;
}

export function ImportFormPage() {
  const options = useOptions();
  if (options.error) return <ErrorBox error={options.error} onRetry={() => options.refetch()} />;
  if (!options.data) return <p className="dim">Loading…</p>;
  return <ImportForm o={options.data} />;
}

function ImportForm({ o }: { o: Options }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const choices = useConfigChoices();
  const parents = useFinishedRuns();
  const staging = o.stagingLocations ?? [];
  const [f, setF] = useState<Form>(() => ({
    kind: 'dataset', name: '', staging: null, destination: '', runMode: 'clade',
    dataset: null, trainer: null, entrypoint: o.defaults.entrypoint, layers: [{ ...layerFrom({ format: 'yaml', value: '# base config\n' }), fresh: true }],
    gpuType: o.gpus[0]?.type ?? '', gpuCount: String(o.gpus[0]?.counts[0] ?? 1), maxMin: '',
    parentRunId: '', extMode: 'continue', fromEpoch: '', artifactLabel: '',
    assets: [], overrideAssets: false,
  }));
  const [errors, setErrors] = useState<Errors>({});
  const [issues, setIssues] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  // The import behind the last Check. Imports can't be edited, so a Check after the form changed
  // deletes it and creates a new one; with the same request it just checks the staged files again.
  // The form stays open until a check passes, then moves to the import's page for the commit.
  const [attempt, setAttempt] = useState<{ id: string; body: string; form: Form } | null>(null);
  const checked = useImport(attempt?.id ?? '');
  const imp = attempt && checked.data?.id === attempt.id ? checked.data : undefined;
  const checking = !!imp && imp.state === 'checking';
  const stale = !!attempt && attempt.form !== f;
  const current = useRef<string | null>(null);   // deleted if the form is left before it passes
  const passed = useRef<string | null>(null);
  current.current = attempt?.id ?? null;

  useEffect(() => {
    if (!attempt || !imp || imp.state !== 'ready' || stale) return;
    passed.current = attempt.id;
    nav(`/imports/${attempt.id}`);
  }, [attempt, imp, stale, nav]);

  // A failed attempt is of no use once the form is gone: forget it (its staged files stay).
  useEffect(() => () => {
    const id = current.current;
    if (!id || id === passed.current) return;
    api.deleteImport(id).catch(() => {}).finally(() => {
      qc.removeQueries({ queryKey: keys.import(id) });
      qc.invalidateQueries({ queryKey: keys.imports() });
    });
  }, [qc]);

  // Deleted by another client: the next Check creates a new one.
  useEffect(() => { if (attempt && isGone(checked.error)) setAttempt(null); }, [attempt, checked.error]);

  const clear = (...prefixes: string[]) => setErrors(prev => {
    const next: Errors = {};
    for (const k in prev) if (!prefixes.some(p => k === p || k.startsWith(`${p}.`))) next[k] = prev[k];
    return next;
  });
  const set = (patch: Partial<Form>, ...keys: string[]) => { setF(prev => ({ ...prev, ...patch })); if (keys.length) clear(...keys); };
  const setLayer = (i: number, patch: Partial<Layer>) => { setF(p => ({ ...p, layers: p.layers.map((l, j) => (j === i ? { ...l, ...patch } : l)) })); clear(`config.${i}`, 'configTotal'); };
  const editLayers = (fn: (l: Layer[]) => Layer[]) => { setF(p => ({ ...p, layers: fn(p.layers) })); clear('config', 'configTotal'); };
  const editAssets = (fn: (a: Asset[]) => Asset[]) => { setF(p => ({ ...p, assets: fn(p.assets) })); clear('assets', 'assetsTotal'); };

  // Datasets: required when there are several locations. Runs: the default results location.
  const destDefault = f.kind === 'dataset'
    ? (o.datasetLocations.length === 1 ? o.datasetLocations[0].id : '')
    : (o.resultsLocations.find(l => l.default) ?? o.resultsLocations[0])?.id ?? '';
  const destination = f.destination || destDefault;
  const gpu = o.gpus.find(g => g.type === f.gpuType);
  const parent = parents.runs.find(r => r.id === f.parentRunId);
  const isRun = f.kind === 'run', clade = isRun && f.runMode === 'clade', child = isRun && f.runMode === 'child';
  const sendAssets = clade || (child && f.overrideAssets);
  const useParentAssets = () => set({ overrideAssets: true, assets: (parent?.assets ?? []).map(x => ({ uid: uid(), file: { store: x.store, bucket: x.bucket, path: x.key } })) }, 'assets', 'assetsTotal');

  const validate = (): Errors => {
    const e: Errors = {};
    if (!f.name.trim() || f.name.trim().length > 128) e['name'] = 'Name must be 1 to 128 characters';
    if (!f.staging) e['staging'] = 'Choose the staged folder';
    if (f.kind === 'dataset' && !destination) e['destination'] = 'Choose where the dataset goes';
    if (clade) {
      if (!f.dataset) e['dataset'] = 'Choose the base dataset folder';
      if (!f.trainer?.path?.endsWith('.whl')) e['trainer'] = 'Choose the trainer wheel the run used';
      if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(f.entrypoint)) e['trainer.entrypoint'] = 'Must be a Python module name';
      f.layers.forEach((l, i) => {
        if (isText(l)) { const te = textError(l.kind as TextFormat, l.text); if (te) e[`config.${i}`] = te; }
        else if (l.kind === 'object') { if (!l.object?.path) e[`config.${i}`] = 'Choose a config file'; }
        else if (!l.configId) e[`config.${i}`] = 'Choose a saved config';
      });
      if (inlineBytes(f.layers) > o.limits.maxInlineConfigBytes) e['configTotal'] = `Inline layers are over ${bytes(o.limits.maxInlineConfigBytes)} together`;
      if (!gpu) e['compute.gpuType'] = 'Choose a GPU type';
      else if (!gpu.counts.includes(Number(f.gpuCount))) e['compute.gpuCount'] = `Choose a count offered for ${gpu.label}`;
      const mx = Number(f.maxMin);
      if (f.maxMin.trim() && (!Number.isInteger(mx) || mx < 1 || mx > o.limits.maxRuntimeMinutes)) e['compute.maxRuntimeMinutes'] = `Whole minutes up to ${o.limits.maxRuntimeMinutes}, or leave empty`;
    }
    if (sendAssets) {
      const names = f.assets.map(x => assetName(x.file?.path ?? ''));
      f.assets.forEach((x, i) => {
        if (!x.file?.path) e[`assets.${i}`] = 'Choose a file';
        else if (names.indexOf(names[i]) !== i) e[`assets.${i}`] = `Another asset is also named ${names[i]}; they would overwrite each other`;
      });
      if (f.assets.length > o.limits.maxAssets) e['assetsTotal'] = `At most ${o.limits.maxAssets} assets`;
    }
    if (child) {
      if (!f.parentRunId) e['parentRunId'] = 'Choose the parent run';
      if (f.extMode === 'fork') {
        const n = Number(f.fromEpoch);
        if (!f.fromEpoch.trim() || !Number.isInteger(n) || n < 0) e['extension.fromEpoch'] = 'The epoch the local run forked from';
      }
      if (f.artifactLabel.trim() && !LABEL_RE.test(f.artifactLabel.trim())) e['extension.artifactLabel'] = 'Letters, digits, ".", "_" and "-" only';
    }
    return e;
  };

  const body = (): ImportInput => {
    const loc = matchLocation(staging, f.staging);
    const b: ImportInput = {
      kind: f.kind, name: f.name.trim(),
      staging: { prefix: f.staging!.path, ...(loc ? { location: loc.id } : { bucket: f.staging!.bucket, ...(f.staging!.store ? { store: f.staging!.store } : {}) }) },
      ...(destination ? { destination } : {}),
    };
    if (clade) {
      const d = f.dataset!, t = f.trainer!, entries = f.layers.map(layerTo);
      b.dataset = { bucket: d.bucket, prefix: d.path, ...(d.store ? { store: d.store } : {}) };
      b.trainer = { ...(t.store ? { store: t.store } : {}), bucket: t.bucket, key: t.path, entrypoint: f.entrypoint.trim() };
      b.config = entries.length === 1 ? entries[0] : entries;
      b.compute = { gpuType: f.gpuType, gpuCount: Number(f.gpuCount), ...(f.maxMin.trim() ? { maxRuntimeMinutes: Number(f.maxMin) } : {}) };
    }
    if (sendAssets && (child || f.assets.length)) {
      b.assets = f.assets.map(x => ({ ...(x.file!.store ? { store: x.file!.store } : {}), bucket: x.file!.bucket, key: x.file!.path }));
    }
    if (child) {
      b.parentRunId = f.parentRunId;
      b.extension = {
        mode: f.extMode,
        ...(f.extMode === 'fork' ? { fromEpoch: Number(f.fromEpoch) } : {}),
        ...(f.artifactLabel.trim() ? { artifactLabel: f.artifactLabel.trim() } : {}),
      };
    }
    return b;
  };

  const submit = async () => {
    const e = validate();
    setErrors(e); setIssues([]); setFormError(null);
    if (Object.keys(e).length) return;
    const b = body(), json = JSON.stringify(b), form = f;
    setSaving(true);
    try {
      if (attempt && attempt.body === json && imp && imp.state !== 'completed' && imp.state !== 'transferring') {
        try {
          await api.checkImport(attempt.id);
          qc.setQueryData<Import>(keys.import(attempt.id), old => (old ? { ...old, state: 'checking' } : old));
          qc.invalidateQueries({ queryKey: keys.import(attempt.id) });
          qc.invalidateQueries({ queryKey: keys.imports() });
          setAttempt({ ...attempt, form });
          return;
        } catch (err) { if (!isGone(err)) throw err; }   // deleted elsewhere: create a new one
      } else if (attempt) {
        try { await api.deleteImport(attempt.id); } catch (err) { if (!isGone(err)) throw err; }
        qc.removeQueries({ queryKey: keys.import(attempt.id) });
      }
      setAttempt(null);
      const created = await api.createImport(b);
      qc.setQueryData(keys.import(created.id), created);
      qc.invalidateQueries({ queryKey: keys.imports() });
      setAttempt({ id: created.id, body: json, form });
    } catch (err) {
      if (!(err instanceof ApiError)) setFormError('Something went wrong.');
      else if (Array.isArray(err.details) && err.details.length) {
        const fe: Errors = {}, rest: string[] = [];
        for (const d of err.details as (FieldIssue | string)[]) {
          if (typeof d === 'string') { rest.push(d); continue; }
          const k = errorKey(d.path ?? '');
          if (k && !fe[k]) fe[k] = d.message; else rest.push(d.path ? `${d.path}: ${d.message}` : d.message);
        }
        setErrors(fe); setIssues(rest);
      } else setFormError(err.status === 413 ? 'The request is over the 1 MB limit.' : err.message);
    } finally { setSaving(false); }
  };

  if (!staging.length) return <><Crumbs title="New import" /><h1>New import</h1><Disabled /></>;

  return (
    <form className="form" noValidate onSubmit={ev => { ev.preventDefault(); submit(); }}>
      <Crumbs title="New import" />
      <h1>New import</h1>
      <p className="dim lead">Upload the files to a staging location first (e.g. with <code>mc mirror</code>), then Check. The server checks the staged folder against this form; fix what it finds (here or in staging) and check again. Once a check passes, the import opens for the commit; nothing is copied until then.</p>

      <Section title="Kind">
        <div className="full"><Segmented label="Import kind" value={f.kind} onChange={v => set({ kind: v, destination: '' }, 'destination')}
          options={[{ value: 'dataset', label: 'Dataset' }, { value: 'run', label: 'Run' }]} /></div>
        <p className="dim xs full">{f.kind === 'dataset'
          ? 'A sealed base directory: trainer-artifacts.json and every file it lists. It becomes a new base at <dataset location>/<name>-<id8>/.'
          : 'A run’s own files and the trainer’s environment.json: either loose branches/ and runs/<name>/ directories, or the export of artifact_workspace pack (trainer 0.9.0+; base files may be left out). It becomes a finished, published run that can be continued or forked. A packed run is recorded with the archives layout, so continuing it needs trainer 0.9.0 or newer.'}</p>
      </Section>

      <Section title="Name" hint={f.kind === 'dataset' ? 'Names the new base folder' : 'The new run’s name'}>
        <Input label={f.kind === 'dataset' ? 'Dataset name' : 'Run name'} sans basis="100%" value={f.name} error={errors['name']} placeholder={f.kind === 'dataset' ? 't41' : 't41 p41a (local)'} onChange={v => set({ name: v }, 'name')} />
      </Section>

      <Section title="Staged folder" hint="What you uploaded">
        <PathField label="Folder" kind="staging" mode="folder" locations={staging} value={f.staging} error={errors['staging']} onPick={v => set({ staging: v }, 'staging')} />
      </Section>

      {f.kind === 'dataset' ? (
        <Section title="Destination" hint="Dataset location for the new base">
          <SelectField label="Dataset location" basis="100%" value={destination} error={errors['destination']}
            options={[...(destination ? [] : [{ value: '', label: 'Choose…' }]), ...o.datasetLocations.map(l => ({ value: l.id, label: l.label }))]}
            help={(() => { const l = o.datasetLocations.find(x => x.id === destination); return l ? [l.description, `${l.bucket}/${l.prefix}<name>-<id8>/`].filter(Boolean).join(' · ') : undefined; })()}
            onChange={v => set({ destination: v }, 'destination')} />
        </Section>
      ) : (
        <>
          <Section title="Lineage" hint="Where the run fits">
            <div className="full"><Segmented label="Run import type" value={f.runMode} onChange={v => set({ runMode: v })}
              options={[{ value: 'clade', label: 'New clade on a base' }, { value: 'child', label: 'Child of a run' }]} /></div>
            <p className="dim xs full">{clade
              ? 'The run was trained from scratch on a base dataset and anchors a new clade. Give the base and the trainer, configs and compute it used.'
              : 'The run continued or forked a run in the workbench, e.g. a local continuation of a Lambda run. It joins the parent’s clade. Trainer, configs, assets and compute default to the parent’s.'}</p>
          </Section>

          {clade && (
            <>
              <Section title="Base dataset" hint="Import it as a dataset first if needed">
                <PathField label="Folder" kind="dataset" mode="folder" locations={o.datasetLocations} value={f.dataset} error={errors['dataset']} onPick={v => set({ dataset: v }, 'dataset')} />
              </Section>
              <Section title="Trainer" hint="The wheel the run used">
                <PathField label="Wheel" kind="trainer" mode="object" locations={o.trainerLocations} value={f.trainer} error={errors['trainer']} onPick={v => set({ trainer: v }, 'trainer')} />
                <div className="full"><button type="button" className="link" aria-expanded={advanced} onClick={() => setAdvanced(a => !a)}>{advanced ? 'Hide advanced' : 'Advanced'}</button></div>
                {(advanced || errors['trainer.entrypoint']) && <Input label="Entrypoint (Python module)" basis="100%" narrow value={f.entrypoint} error={errors['trainer.entrypoint']} onChange={v => set({ entrypoint: v }, 'trainer.entrypoint')} />}
              </Section>
              <Section title="Config" hint="Required: a continuation on Lambda starts from these">
                <div className="layers full">
                  {f.layers.map((l, i) => (
                    <LayerCard key={l.uid} layer={l} index={i} count={f.layers.length} errors={errors} choices={choices} options={o}
                      onChange={patch => setLayer(i, patch)}
                      onKind={k => setLayer(i, { kind: k, text: isText(l) && (k === 'json' || k === 'yaml') ? convertText(l.kind as TextFormat, k, l.text) : l.text })}
                      onMove={d => editLayers(L => { const n = [...L]; [n[i], n[i + d]] = [n[i + d], n[i]]; return n; })}
                      onRemove={() => editLayers(L => L.filter((_, j) => j !== i))} />
                  ))}
                  <div className="row">
                    <button type="button" className="btn sm" disabled={f.layers.length >= o.limits.maxConfigs}
                      onClick={() => editLayers(L => [...L, { ...layerFrom({ format: 'yaml', value: '# overrides\n' }), fresh: true }])}>Add layer</button>
                    <span className="dim xs">{f.layers.length} of {o.limits.maxConfigs} layers</span>
                  </div>
                  {errors['configTotal'] && <p className="field-error" role="alert">{errors['configTotal']}</p>}
                </div>
              </Section>
              <Section title="Compute" hint="Inherited by continuations">
                <SelectField label="GPU type" value={f.gpuType} error={errors['compute.gpuType']} options={o.gpus.map(g => ({ value: g.type, label: g.label }))}
                  onChange={v => { const g = o.gpus.find(x => x.type === v); set({ gpuType: v, gpuCount: g && !g.counts.includes(Number(f.gpuCount)) ? String(g.counts[0]) : f.gpuCount }, 'compute.gpuType', 'compute.gpuCount'); }} />
                <SelectField label="GPU count" basis="110px" value={f.gpuCount} error={errors['compute.gpuCount']}
                  options={(gpu?.counts ?? [Number(f.gpuCount)]).map(n => ({ value: String(n), label: String(n) }))} onChange={v => set({ gpuCount: v }, 'compute.gpuCount')} />
                <Input label="Max runtime (minutes)" type="number" min={1} max={o.limits.maxRuntimeMinutes} basis="200px" value={f.maxMin} error={errors['compute.maxRuntimeMinutes']}
                  placeholder={`Server maximum (${o.limits.maxRuntimeMinutes})`} onChange={v => set({ maxMin: v }, 'compute.maxRuntimeMinutes')} />
              </Section>
            </>
          )}

          {child && (
            <>
              <Section title="Parent run" hint="A finished run in the workbench">
                {parents.error != null && <ErrorBox error={parents.error} onRetry={() => parents.refetch()} />}
                <SelectField label="Parent" basis="100%" value={f.parentRunId} error={errors['parentRunId']}
                  options={[{ value: '', label: parents.isPending ? 'Loading runs…' : 'Choose…' }, ...parents.runs.map(r => ({ value: r.id, label: `${r.name} · ${r.execution.state} · ${r.id}` }))]}
                  onChange={v => set({ parentRunId: v, overrideAssets: false, assets: [] }, 'parentRunId', 'assets', 'assetsTotal')} />
              </Section>
              <Section title="Extension" hint="How the local run extended the parent">
                <div className="full"><Segmented label="Extension mode" value={f.extMode} onChange={v => set({ extMode: v }, 'extension')}
                  options={[{ value: 'continue', label: 'Continue' }, { value: 'fork', label: 'Fork' }]} /></div>
                {f.extMode === 'fork' && <ForkEpoch parentId={f.parentRunId} value={f.fromEpoch} error={errors['extension.fromEpoch']} onChange={v => set({ fromEpoch: v }, 'extension.fromEpoch')} />}
                <Input label="Artifact label (optional)" basis="240px" value={f.artifactLabel} error={errors['extension.artifactLabel']} placeholder="as the run wrote it" onChange={v => set({ artifactLabel: v }, 'extension.artifactLabel')} />
                {parent && <p className="dim xs full">Trainer, configs and compute are taken from <Link to={`/runs/${parent.id}`}>{parent.name}</Link>.</p>}
              </Section>
            </>
          )}

          {isRun && (
            <Section title="Assets" hint="Files the configs refer to by name, e.g. a regime map">
              {child && !f.overrideAssets ? (
                <div className="full">
                  {!parent ? <p className="dim xs">The parent's assets are used. Choose the parent to see them.</p>
                    : parent.assets?.length ? <ul className="plain asset-list">{parent.assets.map((x, i) => <li key={i}><code>{assetName(x.key)}</code> <span className="dim xs">{x.bucket}/{x.key}</span></li>)}</ul>
                    : <p className="dim xs">The parent has no assets.</p>}
                  <button type="button" className="link" disabled={!parent} onClick={useParentAssets}>Use different assets</button>
                </div>
              ) : (
                <div className="full layers">
                  {child && <p className="dim xs">These replace the parent's assets. <button type="button" className="link" onClick={() => set({ overrideAssets: false, assets: [] }, 'assets', 'assetsTotal')}>Use the parent's instead</button></p>}
                  {f.assets.map((x, i) => (
                    <div key={x.uid} className="asset-row">
                      <PathField label={`File ${i + 1}`} kind="config" mode="object" title="Choose an asset" locations={o.configLocations} value={x.file} basis="300px"
                        error={errors[`assets.${i}`]} onPick={v => editAssets(A => A.map((y, j) => (j === i ? { ...y, file: v } : y)))} />
                      <button type="button" className="btn icon" aria-label={`Remove asset ${i + 1}`} title="Remove" onClick={() => editAssets(A => A.filter((_, j) => j !== i))}>✕</button>
                    </div>
                  ))}
                  <div className="row">
                    <button type="button" className="btn sm" disabled={f.assets.length >= o.limits.maxAssets} onClick={() => editAssets(A => [...A, { uid: uid(), file: null }])}>Add asset</button>
                    <span className="dim xs">{f.assets.length} of {o.limits.maxAssets} · placed next to the configs under their file names; the imported run records them, so its continuations inherit them</span>
                  </div>
                  {errors['assetsTotal'] && <p className="field-error" role="alert">{errors['assetsTotal']}</p>}
                </div>
              )}
            </Section>
          )}

          <Section title="Results" hint="Where the run's outputs go">
            <SelectField label="Results destination" basis="100%" value={destination} error={errors['destination']}
              options={o.resultsLocations.map(l => ({ value: l.id, label: l.default ? `${l.label} (default)` : l.label }))} onChange={v => set({ destination: v }, 'destination')} />
          </Section>
        </>
      )}

      <div className="form-foot">
        {issues.length > 0 && <div className="summary" role="alert"><strong>The server rejected this import</strong><ul>{issues.map((m, i) => <li key={i}>{m}</li>)}</ul></div>}
        {formError && <div className="notice err" role="alert"><span>{formError}</span><button type="button" className="btn sm" onClick={submit}>Retry</button></div>}
        {imp && <CheckResult imp={imp} stale={stale} />}
        <div className="row">
          <button type="submit" className="btn primary lg" disabled={saving || checking}>{saving || checking ? 'Checking…' : attempt ? 'Check again' : 'Check'}</button>
          <Link className="btn ghost lg" to="/imports">Cancel</Link>
        </div>
      </div>
    </form>
  );
}

/** The outcome of the form's last Check, shown under the form. */
function CheckResult({ imp, stale }: { imp: Import; stale: boolean }) {
  const c = imp.check;
  if (imp.state === 'checking') return <p className="empty dashed" role="status">Checking the staged files…</p>;
  return (
    <div className="check-result">
      {stale && <p className="field-warn">The form has changed since this check. Check again to check the new version.</p>}
      {imp.state === 'ready' && stale && <div className="notice" role="status"><span>The earlier version passed the check.</span></div>}
      {c && c.problems.length > 0 && (
        <div className="summary" role="alert">
          <strong>The check found {c.problems.length === 1 ? '1 problem' : `${c.problems.length} problems`}</strong>
          <ul>{c.problems.map((m, k) => <li key={k}>{m}</li>)}</ul>
          <p className="dim xs">Fix the form or the staged files, then check again.</p>
        </div>
      )}
      {imp.state === 'rejected' && !c?.problems.length && <div className="summary" role="alert"><strong>The check failed.</strong> Check again; an interrupted check (e.g. by a server restart) ends this way.</div>}
      {c && c.warnings.length > 0 && <div className="notice warn" role="status"><div><strong>Warnings</strong><ul className="plain">{c.warnings.map((m, k) => <li key={k}>{m}</li>)}</ul></div></div>}
      {c?.lineages && <LineageTable lineages={c.lineages} />}
      {c && <FileGroups files={c.files} />}
    </div>
  );
}

/** The fork epoch: picked from the parent's checkpoints when they can be listed, otherwise typed. */
function ForkEpoch({ parentId, value, error, onChange }: { parentId: string; value: string; error?: string; onChange: (v: string) => void }) {
  const cp = useCheckpoints(parentId, !!parentId);
  const epochs = useMemo(() => [...new Set((cp.data?.lineages ?? []).flatMap(l => l.checkpoints.map(c => c.epoch)))].sort((a, b) => a - b), [cp.data]);
  if (epochs.length) {
    return <SelectField label="From epoch" basis="200px" value={value} error={error}
      options={[{ value: '', label: 'Choose…' }, ...epochs.map(n => ({ value: String(n), label: String(n) }))]} onChange={onChange} />;
  }
  return <Input label="From epoch" type="number" min={0} basis="200px" value={value} error={error} onChange={onChange} />;
}

function Crumbs({ title }: { title: string }) {
  return <nav className="crumbs" aria-label="Breadcrumb"><Link to="/imports">Imports</Link><span>/</span><span>{title}</span></nav>;
}

/* ------------------------------------------------------------------ detail */

const ACTION_ORDER: FileAction[] = ['transfer', 'skip', 'metadata', 'ignore'];
const ACTION_LABEL: Record<FileAction, string> = { transfer: 'Transfer', skip: 'Skip (already in place)', metadata: 'Metadata', ignore: 'Ignored' };

export function ImportDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const q = useImport(id);
  const act = useImportAction(id);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const i = q.data;
  const gone = isGone(q.error);

  if (gone && !i) return <div className="empty-page"><h1>Import not found</h1><p className="dim">It may have been deleted.</p><Link className="btn" to="/imports">Back to imports</Link></div>;
  if (q.error && !i) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  if (!i) return <p className="dim">Loading import…</p>;

  const s = i.state;
  const canCheck = !gone && !busy(i) && s !== 'completed';
  const canCommit = !gone && (s === 'ready' || s === 'failed');
  const canDelete = !gone && !busy(i);
  const handled = (e: unknown) => e instanceof ApiError && (e.status === 409 || e.status === 404);
  const c = i.check;
  const result = i.result;

  return (
    <>
      <Crumbs title={i.name} />
      <div className="head">
        <div className="head-main">
          <div className="title-row"><h1>{i.name}</h1><ImportBadge state={s} /><span className="tag">{i.kind}</span></div>
          <div className="sub">
            <code>{i.id}</code><CopyButton text={i.id} label="Copy import ID" />
            <span>Created by {i.owner.name ?? i.owner.subject} · <Time iso={i.createdAt} /></span>
          </div>
        </div>
        <div className="actions">
          {canCheck && <button type="button" className="btn" disabled={act.isPending} onClick={() => act.mutate('check')}>Check again</button>}
          {canCommit && <button type="button" className="btn primary" disabled={act.isPending} onClick={() => act.mutate('commit')}>{s === 'failed' ? 'Resume commit' : 'Commit'}</button>}
          {canDelete && <button type="button" className="btn danger" disabled={act.isPending} onClick={() => setConfirmDelete(true)}>Delete</button>}
        </div>
      </div>

      {confirmDelete && <Confirm title="Delete this import?" body="Forgets the import. Staged objects are kept; delete them yourself (e.g. mc rm --recursive). What a completed import created stays." action="Delete import" danger busy={act.isPending}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => { setConfirmDelete(false); act.mutate('delete', { onSuccess: () => { toast('Import deleted'); nav('/imports'); } }); }} />}
      {act.error && !handled(act.error) && <ErrorBox error={act.error} onRetry={() => act.variables && act.mutate(act.variables)} />}

      <section className="panel" aria-label="Status">
        {gone && <div className="strip err" role="alert"><span><strong>This import was deleted, possibly by another client.</strong> You are viewing the last copy loaded.</span></div>}
        {i.transfer?.error && <div className="strip err" role="alert"><span><strong>Transfer failed:</strong> {i.transfer.error}{s === 'failed' ? ' Commit again to resume; files already copied are kept.' : ''}</span></div>}
        <div className="panel-body">
          <p>{STATE_TEXT[s]}</p>
          {s === 'transferring' && <Progress imp={i} />}
          {result && 'runId' in result && <p>Created run <Link to={`/runs/${result.runId}`}>{i.run?.name ?? result.runId}</Link>.</p>}
          {result && 'dataset' in result && <p>Created dataset <PathText path={`${result.dataset.bucket}/${result.dataset.prefix}`} max={80} /></p>}
          <dl className="kv wide">
            <dt>Staged</dt><dd><PathText path={`${i.staging.bucket}/${i.staging.prefix}`} max={80} /></dd>
            {i.destination && <><dt>Destination</dt><dd><PathText path={`${i.destination.bucket}/${i.destination.prefix}`} max={80} /></dd></>}
            {i.run && <><dt>Run</dt><dd>{i.run.name} <code className="dim">{i.run.id}</code>{result ? '' : ' (created on commit)'}</dd></>}
            {i.run?.assets && i.run.assets.length > 0 && <><dt>Assets</dt><dd>{i.run.assets.map((x, k) => <div key={k}><PathText path={`${x.bucket}/${x.key}`} max={80} /></div>)}</dd></>}
            {i.run?.parentRunId && <><dt>Parent</dt><dd><Link to={`/runs/${i.run.parentRunId}`}><code>{i.run.parentRunId}</code></Link>{i.run.extension ? ` · ${extensionText(i.run.extension)}` : ''}</dd></>}
            {c?.fingerprint && <><dt>Fingerprint</dt><dd><code>{c.fingerprint}</code></dd></>}
            {c?.destination && <><dt>Will create</dt><dd><code>{c.destination}</code></dd></>}
          </dl>
          <dl className="times">
            <div><dt>Checked</dt><dd><Time iso={c?.checkedAt} /></dd></div>
            <div><dt>Transfer</dt><dd>{c ? `${bytes(c.transfer.bytes)} · ${c.transfer.files} files` : '—'}</dd></div>
            <div><dt>Started</dt><dd><Time iso={i.transfer?.startedAt} /></dd></div>
            <div><dt>Finished</dt><dd><Time iso={i.transfer?.finishedAt} /></dd></div>
          </dl>
        </div>
      </section>

      {c && c.problems.length > 0 && (
        <div className="summary" role="alert" style={{ marginTop: 16 }}>
          <strong>{c.problems.length === 1 ? '1 problem blocks the commit' : `${c.problems.length} problems block the commit`}</strong>
          <ul>{c.problems.map((m, k) => <li key={k}>{m}</li>)}</ul>
        </div>
      )}
      {c && c.warnings.length > 0 && (
        <div className="notice warn" role="status"><div><strong>Warnings</strong><ul className="plain">{c.warnings.map((m, k) => <li key={k}>{m}</li>)}</ul></div></div>
      )}

      {c?.lineages && <LineageTable lineages={c.lineages} />}
      {c && <FileGroups files={c.files} />}
      {!c && s === 'checking' && <p className="empty dashed">Checking the staged files…</p>}
    </>
  );
}

const STATE_TEXT: Record<ImportState, string> = {
  checking: 'Checking the staged files. This is quick: nothing is hashed except run files at a parent’s path.',
  ready: 'The check passed. Commit to transfer the files and register the result.',
  rejected: 'The check found problems. Fix the staged files, then check again.',
  transferring: 'Transferring. Progress is saved after every file, so an interrupted transfer resumes.',
  completed: 'Imported.',
  failed: 'The transfer failed. Commit again to resume, or check again if the staged files changed.',
};

export function extensionText(e: { mode: 'fork' | 'continue'; fromEpoch?: number; moreEpochs?: number }): string {
  if (e.mode === 'continue') return 'continuation';
  return `fork at epoch ${e.fromEpoch ?? '?'}${e.moreEpochs != null ? ` (+${e.moreEpochs})` : ''}`;
}

export function LineageTable({ lineages, title = 'Lineages found' }: { lineages: Lineage[]; title?: string }) {
  return (
    <section className="surface section-gap">
      <div className="toolbar"><strong>{title}</strong><span className="dim">{lineages.length || 'none'}</span></div>
      {lineages.length > 0 && (
        <table className="files">
          <thead><tr><th>Artifact</th><th>Run name</th><th className="r">Epochs</th><th className="r">Moving</th><th className="r">Freeze</th><th className="r">Checkpoints</th><th>Latest</th></tr></thead>
          <tbody>
            {lineages.map(l => (
              <tr key={l.checkpointDir}>
                <td className="mono" title={l.checkpointDir}>{l.artifactLabel ?? l.checkpointDir}</td>
                <td className="mono">{l.runName ?? '—'}</td>
                <td className="num r">{l.epochs ?? '—'}</td>
                <td className="num r">{l.minMovingEpochs != null ? `${l.minMovingEpochs}–${l.maxMovingEpochs ?? '?'}` : '—'}</td>
                <td className="num r">{l.freezeEpoch ?? 'not frozen'}</td>
                <td className="num r">{l.checkpoints.length}{l.checkpoints.length ? ` (${l.checkpoints[0].epoch}–${l.checkpoints[l.checkpoints.length - 1].epoch})` : ''}</td>
                <td>{l.latest ? 'yes' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function FileGroups({ files }: { files: NonNullable<Import['check']>['files'] }) {
  const groups = ACTION_ORDER.map(a => ({ action: a, files: files.filter(f => f.action === a) })).filter(g => g.files.length);
  return (
    <section className="surface section-gap">
      <div className="toolbar"><strong>Files</strong><span className="dim">{files.length}</span></div>
      {!groups.length && <p className="empty">No files staged.</p>}
      {groups.map(g => (
        <details key={g.action} className="fgroup" open={g.action === 'transfer' && g.files.length <= 200}>
          <summary>
            <span>{ACTION_LABEL[g.action]}</span>
            <span className="dim num">{g.files.length} {g.files.length === 1 ? 'file' : 'files'} · {bytes(g.files.reduce((n, f) => n + f.size, 0))}</span>
          </summary>
          <table className="files">
            <tbody>
              {g.files.map(f => (
                <tr key={f.path}>
                  <td className="mono" title={f.path}>{f.path}</td>
                  <td className="num r">{bytes(f.size)}</td>
                  <td className="dim">{f.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ))}
    </section>
  );
}
