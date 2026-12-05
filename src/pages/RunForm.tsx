import { useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, api, compareVersions, configLayers, isEditable, minChildTrainer, trainerWheelVersion, type ConfigEntry, type FieldIssue, type Options, type Run, type RunInput, type SavedConfigSummary } from '../api';
import { applyStatus, isGone, keys, onRunStarted, useConfigChoices, useOptions, useRun, useSavedConfig } from '../queries';
import { byteSize, convertText, fromText, textError, toText, type TextFormat } from '../configText';
import { bytes as fmtBytes } from '../format';
import { CodeEditor } from '../components/CodeEditor';
import { FileLoader, readConfigFile, useFileDrop } from '../components/FileLoader';
import { PathField, type Pick } from '../components/Browse';
import { Input, Section, SelectField } from '../components/form';
import { ErrorBox, NotFound, Segmented, Time, useToast } from '../components/ui';

type Mode = 'create' | 'edit';
type LayerKind = TextFormat | 'object' | 'saved';
/** One config layer. Text, object and saved-config fields are all kept, so switching type and back loses nothing. */
export interface Layer { uid: number; kind: LayerKind; text: string; object: Pick | null; configId: string; fresh?: boolean }
interface Asset { uid: number; file: Pick | null }
interface Form {
  name: string;
  trainer: Pick | null; entrypoint: string;
  dsKind: 'prefix' | 'key'; dataset: Pick | null;
  layers: Layer[]; assets: Asset[];
  gpuType: string; gpuCount: string; maxMin: string;
  destination: string;
}
/**
 * Field errors keyed by API field path, so 400 details map straight onto inputs.
 * `trainer`, `dataset`, `config.<i>` (value, object or saved config), `assets.<i>`;
 * `configTotal` is the shared size limit.
 */
export type Errors = Record<string, string>;

// Inline layers are edited as YAML only. JSON layers from existing runs open converted to YAML.
const KIND_OPTIONS: { value: LayerKind; label: string }[] = [
  { value: 'yaml', label: 'YAML' }, { value: 'object', label: 'Object' }, { value: 'saved', label: 'Saved' },
];

let nextUid = 1;
export const uid = () => nextUid++;
export const isText = (l: Layer) => l.kind === 'json' || l.kind === 'yaml';
export const inlineBytes = (layers: Layer[]) => layers.filter(isText).reduce((n, l) => n + byteSize(l.text), 0);
const baseName = (key: string) => key.split('/').pop() ?? key;
const pickOf = (r: { store?: string; bucket: string }, path: string): Pick => ({ store: r.store, bucket: r.bucket, path });
const ref = (p: Pick) => ({ ...(p.store ? { store: p.store } : {}), bucket: p.bucket });

export function layerFrom(e: ConfigEntry): Layer {
  const base = { uid: uid(), text: '{}', object: null, configId: '' };
  if ('configId' in e) return { ...base, kind: 'saved', configId: e.configId };
  if ('object' in e) return { ...base, kind: 'object', object: pickOf(e.object, e.object.key) };
  return { ...base, kind: 'yaml', text: e.format === 'json' ? convertText('json', 'yaml', toText('json', e.value)) : e.value };
}

export function layerTo(l: Layer): ConfigEntry {
  if (l.kind === 'saved') return { configId: l.configId };
  if (l.kind === 'object') return { object: { ...ref(l.object!), key: l.object!.path } };
  return l.kind === 'json' ? { format: 'json', value: JSON.parse(l.text) as object } : { format: 'yaml', value: l.text };
}

/** Map a server field path onto an error key. Accepts `config.1.value` and `config[1].value`. */
function errorKey(path: string, layerCount: number): string | undefined {
  const p = path.replace(/\[(\d+)\]/g, '.$1');
  let m = p.match(/^config(?:\.(\d+))?(?:\.(.*))?$/);
  if (m) {
    const i = m[1] ? Number(m[1]) : 0;
    if (i >= layerCount || (!m[1] && !m[2] && layerCount > 1)) return 'configTotal';
    return `config.${i}`;
  }
  m = p.match(/^assets(?:\.(\d+))?/);
  if (m) return m[1] ? `assets.${m[1]}` : 'assetsTotal';
  if (p.startsWith('trainer.entrypoint')) return 'trainer.entrypoint';
  for (const k of ['name', 'trainer', 'dataset', 'compute.gpuType', 'compute.gpuCount', 'compute.maxRuntimeMinutes', 'destination']) if (p === k || p.startsWith(`${k}.`)) return k;
  return undefined;
}

function fromRun(o: Options, r?: Run, copy = false): Form {
  const d = r?.dataset;
  const dest = o.resultsLocations.find(l => l.id === r?.results.location) ?? o.resultsLocations.find(l => l.default) ?? o.resultsLocations[0];
  return {
    name: r ? (copy ? `${r.name} (copy)`.slice(0, 128) : r.name) : '',
    trainer: r ? pickOf(r.trainer, r.trainer.key) : null, entrypoint: r?.trainer.entrypoint ?? o.defaults.entrypoint,
    dsKind: d && 'key' in d ? 'key' : 'prefix', dataset: d ? pickOf(d, 'key' in d ? d.key : d.prefix) : null,
    layers: r ? configLayers(r.config).map(layerFrom) : [{ ...layerFrom({ format: 'yaml', value: '# base config\n' }), fresh: true }],
    assets: (r?.assets ?? []).map(a => ({ uid: uid(), file: pickOf(a, a.key) })),
    gpuType: r?.compute.gpuType ?? o.gpus[0]?.type ?? '',
    gpuCount: String(r?.compute.gpuCount ?? o.gpus[0]?.counts[0] ?? 1),
    maxMin: r?.compute.maxRuntimeMinutes ? String(r.compute.maxRuntimeMinutes) : '',
    destination: dest?.id ?? '',
  };
}

function validate(f: Form, o: Options): Errors {
  const e: Errors = {}, L = o.limits;
  if (!f.name.trim() || f.name.trim().length > 128) e['name'] = 'Name must be 1 to 128 characters';
  if (!f.trainer?.path) e['trainer'] = 'Choose a trainer wheel';
  else if (!f.trainer.path.endsWith('.whl')) e['trainer'] = 'The trainer must be a .whl file';
  if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(f.entrypoint)) e['trainer.entrypoint'] = 'Must be a Python module name';
  if (!f.dataset || (f.dsKind === 'key' && !f.dataset.path)) e['dataset'] = f.dsKind === 'prefix' ? 'Choose a dataset folder' : 'Choose a dataset file';
  if (f.layers.length > L.maxConfigs) e['configTotal'] = `At most ${L.maxConfigs} layers`;
  f.layers.forEach((l, i) => {
    if (isText(l)) { const te = textError(l.kind as TextFormat, l.text); if (te) e[`config.${i}`] = te; }
    else if (l.kind === 'object') { if (!l.object?.path) e[`config.${i}`] = 'Choose a config file'; }
    else if (!l.configId) e[`config.${i}`] = 'Choose a saved config';
  });
  const size = inlineBytes(f.layers);
  if (size > L.maxInlineConfigBytes) e['configTotal'] = `Inline layers total ${fmtBytes(size)}; the limit is ${fmtBytes(L.maxInlineConfigBytes)} for all of them together. Move a large layer to storage or the library.`;
  const names = f.assets.map(a => baseName(a.file?.path ?? ''));
  f.assets.forEach((a, i) => {
    if (!a.file?.path) e[`assets.${i}`] = 'Choose a file';
    else if (names.indexOf(names[i]) !== i) e[`assets.${i}`] = `Another asset is also named ${names[i]}; they would overwrite each other`;
  });
  if (f.assets.length > L.maxAssets) e['assetsTotal'] = `At most ${L.maxAssets} assets`;
  const gpu = o.gpus.find(g => g.type === f.gpuType);
  if (!gpu) e['compute.gpuType'] = 'This GPU type is not offered. Choose another';
  else if (!gpu.counts.includes(Number(f.gpuCount))) e['compute.gpuCount'] = `Choose a count offered for ${gpu.label}`;
  const mx = Number(f.maxMin);
  if (f.maxMin.trim() && (!Number.isInteger(mx) || mx < 1 || mx > L.maxRuntimeMinutes)) e['compute.maxRuntimeMinutes'] = `Whole minutes up to ${L.maxRuntimeMinutes}, or leave empty`;
  return e;
}

/**
 * The API is strict: numbers are JSON numbers, optional fields are omitted, never null.
 * One layer is sent as a plain entry, several as a list. A PATCH sends `assets: []` to clear them.
 */
function toInput(f: Form, patch: boolean): RunInput {
  const entries = f.layers.map(layerTo);
  const assets = f.assets.map(a => ({ ...ref(a.file!), key: a.file!.path }));
  const t = f.trainer!, d = f.dataset!;
  return {
    name: f.name.trim(),
    trainer: { ...ref(t), key: t.path, entrypoint: f.entrypoint.trim() },
    dataset: f.dsKind === 'prefix' ? { ...ref(d), prefix: d.path } : { ...ref(d), key: d.path },
    config: entries.length === 1 ? entries[0] : entries,
    ...(assets.length || patch ? { assets } : {}),
    compute: { gpuType: f.gpuType, gpuCount: Number(f.gpuCount), ...(f.maxMin.trim() ? { maxRuntimeMinutes: Number(f.maxMin) } : {}) },
    ...(f.destination ? { destination: f.destination } : {}),
  };
}

/** Route wrapper: loads the run being edited, or the one being duplicated (?from=id). */
export function RunFormPage({ mode }: { mode: Mode }) {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const srcId = mode === 'edit' ? id : sp.get('from') ?? undefined;
  // When editing, keep polling the draft so changes by other clients are noticed.
  const src = useRun(srcId ?? '', { enabled: !!srcId, poll: mode === 'edit' });
  // Checks apply only until the form opens. After that, an edit, start or delete by another
  // client is reported inside the form, so nothing the user typed is lost.
  const initial = useRef<Run>();
  const options = useOptions();

  if (options.error) return <ErrorBox error={options.error} onRetry={() => options.refetch()} />;
  if (!options.data) return <p className="dim">Loading…</p>;
  if (srcId && !initial.current) {
    if (isGone(src.error)) return <NotFound what="Run" />;
    if (src.error) return <ErrorBox error={src.error} onRetry={() => src.refetch()} />;
    if (!src.data) return <p className="dim">Loading run…</p>;
    if (mode === 'edit' && !isEditable(src.data.execution.state)) {
      return <div className="empty-page"><h1>Only drafts and unscheduled runs can be edited</h1><p className="dim">Duplicate the run to change it.</p><Link className="btn" to={`/runs/${src.data.id}`}>Back to run</Link></div>;
    }
    initial.current = src.data;
  }
  return <RunForm key={`${mode}:${srcId ?? 'new'}`} mode={mode} options={options.data} source={initial.current}
    latest={mode === 'edit' ? src.data : undefined} gone={mode === 'edit' && isGone(src.error)} />;
}

function RunForm({ mode, options: o, source, latest, gone }: { mode: Mode; options: Options; source?: Run; latest?: Run; gone?: boolean }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const choices = useConfigChoices();
  const [f, setF] = useState<Form>(() => fromRun(o, source, mode === 'create'));
  const [errors, setErrors] = useState<Errors>({});
  const [serverIssues, setServerIssues] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [advanced, setAdvanced] = useState(f.entrypoint !== o.defaults.entrypoint);
  const [showAssets, setShowAssets] = useState(false);
  // Once a draft exists, later saves PATCH it (e.g. after "Save and start" was rejected with 422).
  const [savedId, setSavedId] = useState<string | null>(mode === 'edit' && source ? source.id : null);
  // Version of the draft this form is based on, and a newer version the user chose to overwrite.
  const [base, setBase] = useState(source?.updatedAt);
  const [overwrite, setOverwrite] = useState<string | null>(null);

  // Other clients can edit, start or delete the draft while this form is open.
  const tracking = !!savedId && savedId === source?.id && !busy;
  const lockedState = tracking && latest && !isEditable(latest.execution.state) ? latest.execution.state : null;
  // An unscheduled run (SkyPilot couldn't place it) is edited like a draft and started again.
  const unscheduled = mode === 'edit' && (latest ?? source)?.execution.state === 'unscheduled';
  const locked = tracking && (!!gone || !!lockedState);
  const changedElsewhere = tracking && !locked && !!latest && latest.updatedAt !== base && overwrite !== latest.updatedAt;

  /** Remove errors whose key equals or starts with one of the prefixes. */
  const clear = (...prefixes: string[]) => setErrors(prev => {
    const next: Errors = {};
    for (const k in prev) if (!prefixes.some(p => k === p || k.startsWith(`${p}.`))) next[k] = prev[k];
    return next;
  });
  const set = (patch: Partial<Form>, ...keys: string[]) => { setF(prev => ({ ...prev, ...patch })); if (keys.length) clear(...keys); };
  const setLayer = (i: number, patch: Partial<Layer>) => {
    setF(prev => ({ ...prev, layers: prev.layers.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));
    clear(`config.${i}`, 'configTotal');
  };
  // Adding, removing and reordering shift indices, so all layer errors are cleared.
  const editLayers = (fn: (layers: Layer[]) => Layer[]) => { setF(prev => ({ ...prev, layers: fn(prev.layers) })); clear('config', 'configTotal'); };
  const editAssets = (fn: (assets: Asset[]) => Asset[]) => { setF(prev => ({ ...prev, assets: fn(prev.assets) })); clear('assets', 'assetsTotal'); };
  const setKind = (i: number, kind: LayerKind) => {
    const l = f.layers[i];
    const text = isText(l) && (kind === 'json' || kind === 'yaml') ? convertText(l.kind as TextFormat, kind, l.text) : l.text;
    setLayer(i, { kind, text });
  };
  const move = (i: number, d: -1 | 1) => editLayers(L => { const next = [...L]; [next[i], next[i + d]] = [next[i + d], next[i]]; return next; });

  const loadTheirs = () => {
    if (!latest) return;
    setF(fromRun(o, latest)); setBase(latest.updatedAt); setOverwrite(null); setErrors({}); setServerIssues([]);
  };
  const saveAsNew = () => {
    setSavedId(null); setBase(undefined); setOverwrite(null);
    setF(prev => ({ ...prev, name: prev.name.endsWith('(copy)') ? prev.name : `${prev.name} (copy)`.slice(0, 128) }));
  };

  const fail = (e: unknown) => {
    if (!(e instanceof ApiError)) { setFormError('Something went wrong.'); return; }
    if (e.code === 'invalid_request' && Array.isArray(e.details)) {
      const fieldErrors: Errors = {}, rest: string[] = [];
      for (const d of e.details as FieldIssue[]) {
        const key = errorKey(d.path ?? '', f.layers.length);
        if (key && !fieldErrors[key]) fieldErrors[key] = d.message; else rest.push(d.path ? `${d.path}: ${d.message}` : d.message);
      }
      setErrors(fieldErrors); setServerIssues(rest);
      if (!Object.keys(fieldErrors).length && !rest.length) setFormError(e.message);
    } else if (e.code === 'invalid_run' && Array.isArray(e.details)) setServerIssues(e.details.map(String));
    else if (isGone(e) && savedId) qc.invalidateQueries({ queryKey: keys.run(savedId), exact: true });
    // 409: another client started the draft first. Refetch so the form explains it.
    else if (e.status === 409) { toast(e.message); if (savedId) qc.invalidateQueries({ queryKey: keys.run(savedId), exact: true }); }
    else if (e.status === 413) setFormError('The request is over the 1 MB limit. Shorten the inline layers, or move them to MinIO or the library.');
    else setFormError(e.message);
  };

  const submit = async (andStart: boolean) => {
    const errs = validate(f, o);
    setErrors(errs); setServerIssues([]); setFormError(null);
    if (Object.keys(errs).length || changedElsewhere || locked) return;
    setBusy(true);
    try {
      // Re-check right before saving: the draft may have changed since the last poll.
      if (savedId && savedId === source?.id) {
        const fresh = await api.getRun(savedId);
        qc.setQueryData(keys.run(savedId), fresh);
        if (!isEditable(fresh.execution.state) || (fresh.updatedAt !== base && fresh.updatedAt !== overwrite)) return;
      }
      const run = savedId ? await api.patchRun(savedId, toInput(f, true)) : await api.createRun(toInput(f, false));
      setSavedId(run.id); setBase(run.updatedAt); setOverwrite(null);
      qc.setQueryData(keys.run(run.id), run);
      qc.invalidateQueries({ queryKey: keys.runs() });
      if (andStart) { applyStatus(qc, await api.start(run.id)); onRunStarted(qc); }
      nav(`/runs/${run.id}`);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  // A child of an incremental run must stay incremental, and a child of an archived one needs trainer
  // 0.9.0+ (docs/incremental_workspaces.md).
  const parentId = mode === 'edit' ? source?.extension?.parentRunId : undefined;
  const parentRun = useRun(parentId ?? '', { enabled: !!parentId, poll: false });
  const minTrainer = minChildTrainer(parentRun.data);
  const incrementalChild = !!minTrainer;
  const archivedParent = parentRun.data?.publication?.layout === 'archives';
  const destChanged = incrementalChild && !!source?.results.location && f.destination !== source.results.location;
  const wheelVersion = trainerWheelVersion(f.trainer?.path);
  const trainerTooOld = !!minTrainer && !!wheelVersion && compareVersions(wheelVersion, minTrainer) < 0;

  const isPrefix = f.dsKind === 'prefix';
  const gpu = o.gpus.find(g => g.type === f.gpuType);
  const dest = o.resultsLocations.find(l => l.id === f.destination);
  const size = inlineBytes(f.layers);
  const title = unscheduled ? 'Edit unscheduled run' : savedId ? 'Edit draft' : 'New run';
  const assetsOpen = showAssets || f.assets.length > 0;

  return (
    <form className="form" noValidate onSubmit={ev => { ev.preventDefault(); submit(false); }}>
      <nav className="crumbs" aria-label="Breadcrumb"><Link to="/">Runs</Link><span>/</span><span>{title}</span></nav>
      <h1>{title}</h1>
      <p className="dim lead">Choose files from the approved storage locations. The server checks them again when you save.</p>

      {locked && (
        <div className="notice warn" role="alert">
          <span>{gone ? 'This draft was deleted, possibly by another client.' : `This run was started elsewhere and is now ${lockedState}. Only drafts and unscheduled runs can be edited.`} You can save your version as a new run.</span>
          <div className="row">
            {!gone && <Link className="btn sm" to={`/runs/${savedId}`}>View run</Link>}
            <button type="button" className="btn sm primary" onClick={saveAsNew}>Save as new run instead</button>
          </div>
        </div>
      )}
      {changedElsewhere && latest && (
        <div className="notice warn" role="alert">
          <span><strong>Another client changed this draft</strong> (<Time iso={latest.updatedAt} />). Saving now would overwrite their changes.</span>
          <div className="row">
            <button type="button" className="btn sm" onClick={loadTheirs}>Load their version</button>
            <button type="button" className="btn sm" onClick={() => setOverwrite(latest.updatedAt)}>Keep mine</button>
          </div>
        </div>
      )}

      {incrementalChild && (
        <div className={`notice ${destChanged || trainerTooOld ? 'warn' : 'neutral'}`} role={destChanged || trainerTooOld ? 'alert' : 'status'}>
          <span>
            This draft extends <Link to={`/runs/${parentId}`}>{parentRun.data!.name}</Link>, which {archivedParent ? 'published its checkpoints as indexed archives' : 'used an incremental workspace'}, so this run must use an incremental workspace too.
            Keep a <code>giskard_trainer</code> wheel of {minTrainer} or newer, and the same results destination{destChanged ? '. The destination was changed: from another results location the parent\u2019s provenance doesn\u2019t resolve' : ''}. With an older trainer the run fails when it is started.
            {trainerTooOld && <> <strong>The chosen wheel is {wheelVersion}.</strong></>}
          </span>
        </div>
      )}

      <Section title="Name">
        <Input label="Run name" sans basis="100%" value={f.name} error={errors['name']} placeholder="sentiment fine-tune" onChange={v => set({ name: v }, 'name')} />
      </Section>

      <Section title="Trainer" hint="A Python wheel">
        <PathField label="Wheel" kind="trainer" mode="object" locations={o.trainerLocations} value={f.trainer} error={errors['trainer']} onPick={v => set({ trainer: v }, 'trainer')} />
        <div className="full"><button type="button" className="link" aria-expanded={advanced} onClick={() => setAdvanced(a => !a)}>{advanced ? 'Hide advanced' : 'Advanced'}</button></div>
        {(advanced || errors['trainer.entrypoint']) && (
          <Input label="Entrypoint (Python module)" basis="100%" narrow value={f.entrypoint} error={errors['trainer.entrypoint']} onChange={v => set({ entrypoint: v }, 'trainer.entrypoint')} />
        )}
      </Section>

      <Section title="Dataset">
        <div className="full"><Segmented label="Dataset type" value={f.dsKind} onChange={v => v !== f.dsKind && set({ dsKind: v, dataset: null }, 'dataset')}
          options={[{ value: 'prefix', label: 'Folder (prefix)' }, { value: 'key', label: 'Single object' }]} /></div>
        <PathField label={isPrefix ? 'Folder' : 'File'} kind="dataset" mode={isPrefix ? 'folder' : 'object'} locations={o.datasetLocations} value={f.dataset} error={errors['dataset']} onPick={v => set({ dataset: v }, 'dataset')} />
      </Section>

      <Section title="Config" hint="Layers apply in order. Later layers override earlier ones.">
        <div className="layers full">
          {f.layers.map((l, i) => (
            <LayerCard key={l.uid} layer={l} index={i} count={f.layers.length} errors={errors} choices={choices} options={o}
              onChange={patch => setLayer(i, patch)} onKind={k => setKind(i, k)} onMove={d => move(i, d)}
              onRemove={() => editLayers(L => L.filter((_, j) => j !== i))} />
          ))}
          <div className="row">
            <button type="button" className="btn sm" disabled={f.layers.length >= o.limits.maxConfigs}
              onClick={() => editLayers(L => [...L, { ...layerFrom({ format: 'yaml', value: '# overrides\n' }), fresh: true }])}>Add layer</button>
            <span className={size > o.limits.maxInlineConfigBytes ? 'err-text xs' : 'dim xs'}>{f.layers.length} of {o.limits.maxConfigs} layers · {fmtBytes(size)} inline of {fmtBytes(o.limits.maxInlineConfigBytes)}</span>
          </div>
          {errors['configTotal'] && <p className="field-error" role="alert">{errors['configTotal']}</p>}
        </div>
      </Section>

      <Section title="Assets" hint="Files the configs refer to by name">
        {!assetsOpen ? (
          <div className="full row">
            <button type="button" className="link" aria-expanded={false} onClick={() => { setShowAssets(true); editAssets(() => [{ uid: uid(), file: null }]); }}>Advanced</button>
            <span className="dim xs">Files placed next to the configs under their file names, e.g. a regime map</span>
          </div>
        ) : (
          <div className="full layers">
            {f.assets.map((a, i) => (
              <div key={a.uid}>
                <div className="asset-row">
                  <PathField label={`File ${i + 1}`} kind="config" mode="object" title="Choose an asset" locations={o.configLocations} value={a.file} basis="300px"
                    error={errors[`assets.${i}`]} onPick={v => editAssets(A => A.map((x, j) => (j === i ? { ...x, file: v } : x)))} />
                  <button type="button" className="btn icon" aria-label={`Remove asset ${i + 1}`} title="Remove" onClick={() => editAssets(A => A.filter((_, j) => j !== i))}>✕</button>
                </div>
              </div>
            ))}
            <div className="row">
              <button type="button" className="btn sm" disabled={f.assets.length >= o.limits.maxAssets}
                onClick={() => editAssets(A => [...A, { uid: uid(), file: null }])}>Add asset</button>
              <span className="dim xs">{f.assets.length} of {o.limits.maxAssets}</span>
            </div>
            {errors['assetsTotal'] && <p className="field-error" role="alert">{errors['assetsTotal']}</p>}
          </div>
        )}
      </Section>

      <Section title="Compute" hint="Lambda.ai GPUs">
        <SelectField label="GPU type" value={f.gpuType} error={errors['compute.gpuType']}
          options={[...o.gpus.map(g => ({ value: g.type, label: g.label })), ...(gpu ? [] : [{ value: f.gpuType, label: `${f.gpuType || 'None'} (not offered)` }])]}
          onChange={v => { const g = o.gpus.find(x => x.type === v); set({ gpuType: v, gpuCount: g && !g.counts.includes(Number(f.gpuCount)) ? String(g.counts[0]) : f.gpuCount }, 'compute.gpuType', 'compute.gpuCount'); }} />
        <SelectField label="GPU count" basis="110px" value={f.gpuCount} error={errors['compute.gpuCount']}
          options={(gpu?.counts ?? [Number(f.gpuCount)]).map(n => ({ value: String(n), label: String(n) }))} onChange={v => set({ gpuCount: v }, 'compute.gpuCount')} />
        <Input label="Max runtime (minutes)" type="number" min={1} max={o.limits.maxRuntimeMinutes} basis="200px" value={f.maxMin} error={errors['compute.maxRuntimeMinutes']}
          placeholder={`Server maximum (${o.limits.maxRuntimeMinutes})`} onChange={v => set({ maxMin: v }, 'compute.maxRuntimeMinutes')} />
      </Section>

      <Section title="Results" hint="Where outputs are uploaded">
        <SelectField label="Results destination" basis="100%" value={f.destination} error={errors['destination']}
          help={dest ? [dest.description, `${dest.bucket}/${dest.prefix}`].filter(Boolean).join(' · ') : undefined}
          options={o.resultsLocations.map(l => ({ value: l.id, label: l.default ? `${l.label} (default)` : l.label }))} onChange={v => set({ destination: v }, 'destination')} />
      </Section>

      <div className="form-foot">
        {serverIssues.length > 0 && (
          <div className="summary" role="alert">
            <strong>The server rejected this run</strong>
            <ul>{serverIssues.map((m, i) => <li key={i}>{m}</li>)}</ul>
          </div>
        )}
        {formError && <div className="notice err" role="alert"><span>{formError}</span><button type="button" className="btn sm" onClick={() => submit(false)}>Retry</button></div>}
        <div className="row">
          <button type="button" className="btn primary lg" disabled={busy || locked || changedElsewhere} onClick={() => submit(true)}>{unscheduled ? 'Save and start again' : 'Save and start'}</button>
          <button type="submit" className="btn lg" disabled={busy || locked || changedElsewhere}>{unscheduled ? 'Save' : 'Save draft'}</button>
          <Link className="btn ghost lg" to={savedId ? `/runs/${savedId}` : '/'}>Cancel</Link>
        </div>
      </div>
    </form>
  );
}

export function LayerCard({ layer: l, index: i, count, errors, choices, options, onChange, onKind, onMove, onRemove }: {
  layer: Layer; index: number; count: number; errors: Errors; choices: ReturnType<typeof useConfigChoices>; options: Options;
  onChange: (patch: Partial<Layer>) => void; onKind: (k: LayerKind) => void; onMove: (d: -1 | 1) => void; onRemove: () => void;
}) {
  const err = errors[`config.${i}`];
  // A just-added layer starts empty; its parse error shows once it is edited (or on save).
  const live = isText(l) && !l.fresh ? textError(l.kind as TextFormat, l.text) : null;
  // Loading a file replaces this layer's text (as YAML); the last load can be undone.
  const [loaded, setLoaded] = useState<{ file: string; converted: boolean; prev: { kind: Layer['kind']; text: string; fresh?: boolean } } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadFile = async (file: File) => {
    setLoadError(null);
    try {
      const r = await readConfigFile(file);
      setLoaded({ file: file.name, converted: r.converted, prev: { kind: l.kind, text: l.text, fresh: l.fresh } });
      onChange({ kind: 'yaml', text: r.text, fresh: false });
    } catch (e) { setLoadError((e as Error).message); }
  };
  const drop = useFileDrop(f => { if (isText(l)) loadFile(f); });
  return (
    <div className={`layer${drop.over && isText(l) ? ' drop over' : ''}`} {...drop.props}>
      <div className="layer-head">
        <span className="num">{i + 1}</span>
        <span className="role">{count === 1 ? '' : i === 0 ? 'base' : `override ${i}`}</span>
        <Segmented label={`Layer ${i + 1} type`} value={l.kind} onChange={onKind} options={KIND_OPTIONS} />
        <span className="grow" />
        <div className="row tight">
          <button type="button" className="btn icon xs" aria-label={`Move layer ${i + 1} up`} title="Move up" disabled={i === 0} onClick={() => onMove(-1)}>↑</button>
          <button type="button" className="btn icon xs" aria-label={`Move layer ${i + 1} down`} title="Move down" disabled={i === count - 1} onClick={() => onMove(1)}>↓</button>
          <button type="button" className="btn icon xs" aria-label={`Remove layer ${i + 1}`} title="Remove" disabled={count === 1} onClick={onRemove}>✕</button>
        </div>
      </div>
      <div className="layer-body">
        {isText(l) && (
          <>
            <div className="row">
              <FileLoader onLoad={loadFile} />
              {loaded && !loadError && (
                <span className="dim xs">
                  Loaded <code>{loaded.file}</code>{loaded.converted ? ', converted from JSON to YAML' : ''}.{' '}
                  <button type="button" className="link" onClick={() => { onChange(loaded.prev); setLoaded(null); }}>Undo</button>
                </span>
              )}
              {loadError && <span className="field-error" role="alert">{loadError}</span>}
            </div>
            <CodeEditor label={`Config layer ${i + 1}`} language={l.kind as TextFormat} value={l.text} invalid={!!(live || err)} onChange={text => { setLoaded(null); onChange({ text, fresh: false }); }} />
            {(live || err) && <p className="field-error mono" role="alert">{live ?? err}</p>}
            <SaveToLibrary layer={l} disabled={!!textError(l.kind as TextFormat, l.text)} onSaved={configId => onChange({ kind: 'saved', configId })} />
          </>
        )}
        {l.kind === 'object' && (
          <div className="row-fields">
            <PathField label="Config file" kind="config" mode="object" title="Choose a config file" locations={options.configLocations} value={l.object} error={err} onPick={v => onChange({ object: v })} />
          </div>
        )}
        {l.kind === 'saved' && (
          <SavedPicker value={l.configId} choices={choices} error={err} onChange={configId => onChange({ configId })} />
        )}
      </div>
    </div>
  );
}

function SavedPicker({ value, choices, error, onChange }: {
  value: string; choices: ReturnType<typeof useConfigChoices>; error?: string; onChange: (id: string) => void;
}) {
  const [preview, setPreview] = useState(false);
  const list = choices.data?.configs ?? [];
  // The picker shows the newest 200; a selected config older than that is fetched on its own.
  const outside = !!value && !!choices.data && !list.some(c => c.id === value);
  const sel = useSavedConfig(value, { enabled: !!value && (preview || outside) });
  return (
    <>
      {choices.error != null && <ErrorBox error={choices.error} onRetry={() => choices.refetch()} />}
      {choices.isPending && <p className="dim xs">Loading saved configs…</p>}
      {choices.data && !list.length && <p className="dim xs">No saved configs yet. Save a layer to the library, or create one under Configs.</p>}
      {(list.length > 0 || outside) && (
        <div className={`picker${error ? ' invalid' : ''}`} role="radiogroup" aria-label="Saved config">
          {outside && sel.data && <PickerOption c={sel.data} on onPick={() => {}} />}
          {list.map(c => <PickerOption key={c.id} c={c} on={c.id === value} onPick={() => onChange(c.id)} />)}
        </div>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
      {value && <div><button type="button" className="link" aria-expanded={preview} onClick={() => setPreview(p => !p)}>{preview ? 'Hide contents' : 'Show contents'}</button></div>}
      {preview && sel.data && <div className="preview"><CodeEditor readOnly language={sel.data.format} value={toText(sel.data.format, sel.data.value)} /></div>}
      {(preview || outside) && isGone(sel.error) && <p className="field-error" role="alert">This saved config no longer exists</p>}
    </>
  );
}

function PickerOption({ c, on, onPick }: { c: SavedConfigSummary; on: boolean; onPick: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={on} onClick={onPick}>
      <span className="radio" aria-hidden="true" />
      <span className="pname">{c.name}</span>
      <span className="tag">{c.format.toUpperCase()}</span>
      <span className="pmeta">{c.locked ? `locked · ${c.usedBy.length} ${c.usedBy.length === 1 ? 'run' : 'runs'}` : 'editable'}</span>
    </button>
  );
}

/** Save an inline layer as a saved config, then use it by reference. */
function SaveToLibrary({ layer, disabled, onSaved }: { layer: Layer; disabled: boolean; onSaved: (id: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return <div><button type="button" className="link" disabled={disabled} onClick={() => setOpen(true)}>Save to library…</button></div>;

  const save = async () => {
    if (!name.trim()) { setError('Give it a name'); return; }
    setBusy(true); setError(null);
    try {
      const format = layer.kind as TextFormat;
      const c = await api.createConfig({ name: name.trim().slice(0, 128), format, value: fromText(format, layer.text) });
      qc.setQueryData(keys.config(c.id), c);
      qc.invalidateQueries({ queryKey: keys.configs() });
      toast(`Saved to the library as "${c.name}"`);
      onSaved(c.id);
    } catch (e) { setError(e instanceof ApiError ? e.message : 'Could not save the config'); } finally { setBusy(false); }
  };
  return (
    <div className="save-lib">
      <input aria-label="Name for the saved config" value={name} placeholder="Name in the library" autoFocus
        onChange={ev => setName(ev.target.value)} onKeyDown={ev => { if (ev.key === 'Enter') { ev.preventDefault(); save(); } }} />
      <button type="button" className="btn sm primary" disabled={busy || disabled} onClick={save}>Save to library</button>
      <button type="button" className="btn sm ghost" onClick={() => { setOpen(false); setError(null); }}>Cancel</button>
      {error && <p className="field-error full" role="alert">{error}</p>}
    </div>
  );
}
