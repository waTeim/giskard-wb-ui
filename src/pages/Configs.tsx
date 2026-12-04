import { useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, api, type FieldIssue, type SavedConfig, type SavedConfigInput } from '../api';
import { isGone, keys, useConfigs, useSavedConfig } from '../queries';
import { convertText, fromText, textError, toText, type TextFormat } from '../configText';
import { absTime } from '../format';
import { CodeEditor } from '../components/CodeEditor';
import { FileLoader, fileStem, readConfigFile, useFileDrop } from '../components/FileLoader';
import { Input, Section } from '../components/form';
import { CopyButton, ErrorBox, NotFound, Segmented, Time, useToast } from '../components/ui';

const LIMIT = 50;
const ownerName = (o: { name?: string; subject: string }) => o.name ?? o.subject;
const yamlText = (c: SavedConfig) => (c.format === 'json' ? convertText('json', 'yaml', toText('json', c.value)) : String(c.value));

function StatusBadge({ locked }: { locked: boolean }) {
  return <span className={`badge ${locked ? 'cfg-locked' : 'cfg-editable'}`}>{locked ? 'locked' : 'editable'}</span>;
}

export function ConfigsList() {
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const mine = sp.get('mine') === 'true';
  const offset = Math.max(0, Number(sp.get('offset')) || 0);
  const q = useConfigs({ limit: LIMIT, offset, mine });
  const go = (m: boolean, o: number) => {
    const p: Record<string, string> = {};
    if (m) p.mine = 'true';
    if (o) p.offset = String(o);
    setSp(p);
  };
  const configs = q.data?.configs ?? [];
  const total = q.data?.total ?? 0;

  return (
    <>
      <div className="list-head">
        <h1>Configs</h1>
        {q.data && <span className="dim">{total} {total === 1 ? 'config' : 'configs'}</span>}
        <span className="grow" />
        <Segmented label="Filter configs" value={mine ? 'mine' : 'all'} onChange={v => go(v === 'mine', 0)}
          options={[{ value: 'all', label: 'All configs' }, { value: 'mine', label: 'My configs' }]} />
        <Link className="btn primary" to="/configs/new">New config</Link>
      </div>
      <p className="dim lead">Saved configs can be used as layers in any run. A config locks when the first run using it starts; copy it to make changes.</p>

      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}

      <div className="surface">
        <table className="runs">
          <thead><tr><th>Name</th><th>Format</th><th>Status</th><th>Used by</th><th>Owner</th><th>Updated</th></tr></thead>
          <tbody>
            {configs.map(c => (
              <tr key={c.id} className="clickable" onClick={ev => { if (!(ev.target as HTMLElement).closest('a,button')) nav(`/configs/${c.id}`); }}>
                <td className="name"><Link to={`/configs/${c.id}`}>{c.name}</Link>{c.description && <div className="desc">{c.description}</div>}</td>
                <td><span className="tag">{c.format.toUpperCase()}</span></td>
                <td><StatusBadge locked={c.locked} /></td>
                <td data-label="Used by" className="num">{c.usedBy.length ? `${c.usedBy.length} ${c.usedBy.length === 1 ? 'run' : 'runs'}` : '—'}</td>
                <td data-label="Owner" title={c.owner.subject}>{ownerName(c.owner)}</td>
                <td data-label="Updated" title={absTime(c.updatedAt)}><Time iso={c.updatedAt} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        {q.isPending && <p className="empty">Loading configs…</p>}
        {q.data && !configs.length && <p className="empty">No saved configs yet. Create one with New config, or save a layer from the run form.</p>}
        <div className="pager">
          <span className="num">{total ? `${offset + 1}–${Math.min(total, offset + configs.length)} of ${total}` : ''}</span>
          <span className="grow" />
          <button type="button" className="btn sm" disabled={offset === 0} onClick={() => go(mine, Math.max(0, offset - LIMIT))}>Previous</button>
          <button type="button" className="btn sm" disabled={offset + LIMIT >= total} onClick={() => go(mine, offset + LIMIT)}>Next</button>
        </div>
      </div>
    </>
  );
}

/** Route wrapper for /configs/new and /configs/:id. */
export function ConfigPage({ mode }: { mode: 'create' | 'edit' }) {
  const { id = '' } = useParams();
  const q = useSavedConfig(id, { enabled: mode === 'edit' });
  const initial = useRef<SavedConfig>();
  if (mode === 'edit' && !initial.current) {
    if (isGone(q.error)) return <NotFound what="Config" />;
    if (q.error) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
    if (!q.data) return <p className="dim">Loading config…</p>;
    initial.current = q.data;
  }
  return <ConfigEditor key={`${mode}:${id}`} source={initial.current} latest={mode === 'edit' ? q.data : undefined} gone={mode === 'edit' && isGone(q.error)} />;
}

function ConfigEditor({ source, latest, gone }: { source?: SavedConfig; latest?: SavedConfig; gone: boolean }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(source?.name ?? '');
  const [description, setDescription] = useState(source?.description ?? '');
  // Saved configs are edited as YAML only; a JSON one opens converted and is saved back as YAML.
  const format: TextFormat = 'yaml';
  const [text, setText] = useState(source ? yamlText(source) : '# base config\nepochs: 3\n');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Version this editor is based on, and a newer one the user chose to overwrite.
  const [base, setBase] = useState(source?.updatedAt);
  const [overwrite, setOverwrite] = useState<string | null>(null);

  const c = latest ?? source;
  const locked = !!c?.locked;
  const liveErr = textError(format, text);
  const changedElsewhere = !!source && !!latest && !locked && !busy && latest.updatedAt !== base && overwrite !== latest.updatedAt;

  const edit = (fn: () => void) => { fn(); setDirty(true); setErrors({}); setFormError(null); };
  // The last file load, so it can be undone.
  const [loaded, setLoaded] = useState<{ file: string; converted: boolean; prevText: string; prevName: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadFile = async (file: File) => {
    setLoadError(null);
    try {
      const r = await readConfigFile(file);
      const prev = { prevText: text, prevName: name };
      edit(() => { setText(r.text); if (!name.trim()) setName(fileStem(file.name)); });
      setLoaded({ file: file.name, converted: r.converted, ...prev });
    } catch (e) { setLoadError((e as Error).message); }
  };
  const drop = useFileDrop(f => { loadFile(f); });
  const undoLoad = () => {
    if (!loaded) return;
    edit(() => { setText(loaded.prevText); setName(loaded.prevName); });
    setLoaded(null);
  };
  const loadTheirs = () => {
    if (!latest) return;
    setName(latest.name); setDescription(latest.description ?? ''); setText(yamlText(latest));
    setBase(latest.updatedAt); setOverwrite(null); setDirty(false);
  };
  const refetch = () => { if (source) qc.invalidateQueries({ queryKey: keys.config(source.id) }); };

  const fail = (e: unknown) => {
    if (!(e instanceof ApiError)) { setFormError('Something went wrong.'); return; }
    // Another client started a run using this config first.
    if (e.code === 'config_locked') { toast(e.message); refetch(); return; }
    if (isGone(e)) { refetch(); return; }
    if (e.code === 'invalid_request' && Array.isArray(e.details)) {
      const fe: Record<string, string> = {}, rest: string[] = [];
      for (const d of e.details as FieldIssue[]) {
        const k = ['name', 'description', 'format', 'value'].find(f => d.path === f || d.path?.startsWith(`${f}.`));
        if (k) fe[k === 'format' ? 'value' : k] = d.message; else rest.push(d.message);
      }
      setErrors(fe);
      if (rest.length || !Object.keys(fe).length) setFormError(rest.join('; ') || e.message);
      return;
    }
    setFormError(e.status === 413 ? 'The config is over the 1 MB request limit.' : e.message);
  };

  const body = (): SavedConfigInput => ({
    name: name.trim(), format, value: fromText(format, text),
    ...(description.trim() ? { description: description.trim() } : {}),
  });

  const save = async () => {
    const E: Record<string, string> = {};
    if (!name.trim() || name.trim().length > 128) E.name = 'Name must be 1 to 128 characters';
    if (liveErr) E.value = liveErr;
    setErrors(E); setFormError(null);
    if (Object.keys(E).length || changedElsewhere || locked) return;
    setBusy(true);
    try {
      let saved: SavedConfig;
      if (source) {
        // Re-check just before saving: it may have been edited or locked since the last poll.
        const fresh = await api.getConfig(source.id);
        qc.setQueryData(keys.config(source.id), fresh);
        if (fresh.locked || (fresh.updatedAt !== base && fresh.updatedAt !== overwrite)) return;
        // Clearing the description sends "" (the API takes no nulls).
        saved = await api.patchConfig(source.id, { ...body(), ...(!description.trim() && source.description ? { description: '' } : {}) });
      } else saved = await api.createConfig(body());
      qc.setQueryData(keys.config(saved.id), saved);
      qc.invalidateQueries({ queryKey: keys.configs() });
      setBase(saved.updatedAt); setOverwrite(null); setDirty(false);
      toast('Config saved');
      if (!source) nav(`/configs/${saved.id}`, { replace: true });
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  /** Copy the saved version (server-side copy), or the user's unsaved edits as a new config. */
  const copy = async (mine: boolean) => {
    if (!c) return;
    if (mine && liveErr) { setErrors({ value: liveErr }); return; }
    setBusy(true);
    try {
      const n = mine ? await api.createConfig({ ...body(), name: `${name.trim() || c.name} (copy)`.slice(0, 128) }) : await api.copyConfig(c.id);
      qc.setQueryData(keys.config(n.id), n);
      qc.invalidateQueries({ queryKey: keys.configs() });
      toast('Copied. The copy is editable');
      nav(`/configs/${n.id}`);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const remove = async () => {
    if (!c) return;
    setConfirmDelete(false); setBusy(true);
    try {
      try { await api.deleteConfig(c.id); } catch (e) { if (!isGone(e)) throw e; }
      qc.removeQueries({ queryKey: keys.config(c.id) });
      qc.invalidateQueries({ queryKey: keys.configs() });
      toast('Config deleted');
      nav('/configs');
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  return (
    <div className="form">
      <nav className="crumbs" aria-label="Breadcrumb"><Link to="/configs">Configs</Link><span>/</span><span>{c?.name ?? 'New config'}</span></nav>
      <div className="title-row"><h1>{c?.name ?? 'New config'}</h1>{c && <StatusBadge locked={locked} />}</div>
      {c && (
        <div className="sub">
          <code>{c.id}</code><CopyButton text={c.id} label="Copy config ID" />
          <span>Created by {ownerName(c.owner)} · updated <Time iso={c.updatedAt} /></span>
        </div>
      )}

      {gone && <div className="notice err" role="alert"><span><strong>This config was deleted, possibly by another client.</strong> You can save your version as a new config.</span><button type="button" className="btn sm" disabled={busy} onClick={() => copy(true)}>Save as new config</button></div>}
      {locked && dirty && (
        <div className="notice warn" role="alert">
          <span><strong>A run using this config started while you were editing.</strong> It is now locked, so your changes can't be saved to it.</span>
          <button type="button" className="btn sm" disabled={busy} onClick={() => copy(true)}>Save my changes as a copy</button>
        </div>
      )}
      {locked && c && (
        <div className="notice neutral">
          <span>Locked {c.lockedAt ? <Time iso={c.lockedAt} /> : ''}, when the first run using it started. Locked configs can't be edited or deleted.</span>
          <button type="button" className="btn sm primary" disabled={busy} onClick={() => copy(false)}>Copy to edit</button>
        </div>
      )}
      {changedElsewhere && latest && (
        <div className="notice warn" role="alert">
          <span><strong>Another client changed this config</strong> (<Time iso={latest.updatedAt} />). Saving now would overwrite their changes.</span>
          <div className="row">
            <button type="button" className="btn sm" onClick={loadTheirs}>Load their version</button>
            <button type="button" className="btn sm" onClick={() => setOverwrite(latest.updatedAt)}>Keep mine</button>
          </div>
        </div>
      )}

      {locked && c ? (
        <>
          <Section title="Description"><p className="full dim">{c.description || 'No description'}</p></Section>
          <Section title="Value" hint={c.format.toUpperCase()}>
            <div className="code-box"><CodeEditor readOnly language={c.format} value={toText(c.format, c.value)} /></div>
          </Section>
        </>
      ) : (
        <>
          <Section title="Name">
            <Input label="Name" sans basis="100%" value={name} error={errors.name} placeholder="sentiment baseline" onChange={v => edit(() => setName(v))} />
            <Input label="Description (optional)" sans basis="100%" value={description} error={errors.description} placeholder="What it is for" onChange={v => edit(() => setDescription(v))} />
          </Section>
          <Section title="Value" hint="A YAML mapping. Load or drop a .yaml or .json file">
            <div className={`full drop${drop.over ? ' over' : ''}`} {...drop.props}>
              <div className="row load-row">
                <FileLoader onLoad={loadFile} />
                {loaded && !loadError && (
                  <span className="dim xs">
                    Loaded <code>{loaded.file}</code>{loaded.converted ? ', converted from JSON to YAML' : ''}. Not saved yet.{' '}
                    <button type="button" className="link" onClick={undoLoad}>Undo</button>
                  </span>
                )}
                {loadError && <span className="field-error" role="alert">{loadError}</span>}
              </div>
              <CodeEditor label="Config value" language={format} value={text} invalid={!!(liveErr || errors.value)} onChange={v => { setLoaded(null); edit(() => setText(v)); }} />
              {(liveErr || errors.value) && <p className="field-error mono" role="alert">{liveErr ?? errors.value}</p>}
            </div>
          </Section>
        </>
      )}

      <Section title="Used by" hint="Runs that started with it">
        {c?.usedBy.length ? (
          <ul className="used-by full">{c.usedBy.map(id => <li key={id}><Link className="mono" to={`/runs/${id}`}>{id}</Link></li>)}</ul>
        ) : (
          <p className="full dim">{c ? 'Not used by a started run yet. It locks when the first run using it starts.' : 'Save it to use it as a layer in runs.'}</p>
        )}
      </Section>

      {!locked && !gone && (
        <div className="form-foot">
          {confirmDelete && (
            <div className="confirm" role="alertdialog" aria-label="Delete this config?" onKeyDown={ev => { if (ev.key === 'Escape') setConfirmDelete(false); }}>
              <div className="confirm-text"><strong>Delete this config?</strong><p>Draft runs that use it as a layer will fail to start until you replace it.</p></div>
              <div className="row">
                <button type="button" className="btn" autoFocus onClick={() => setConfirmDelete(false)}>Cancel</button>
                <button type="button" className="btn danger" disabled={busy} onClick={remove}>Delete config</button>
              </div>
            </div>
          )}
          {formError && <div className="notice err" role="alert"><span>{formError}</span><button type="button" className="btn sm" onClick={save}>Retry</button></div>}
          <div className="row">
            <button type="button" className="btn primary lg" disabled={busy || changedElsewhere} onClick={save}>Save config</button>
            {c && <button type="button" className="btn lg" disabled={busy} onClick={() => copy(false)}>Make a copy</button>}
            {c && <button type="button" className="btn danger lg" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete</button>}
            <Link className="btn ghost lg" to="/configs">Cancel</Link>
          </div>
        </div>
      )}
    </div>
  );
}
