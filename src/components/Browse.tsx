import { useEffect, useRef, useState } from 'react';
import type { BrowseKind, StorageLocation } from '../api';
import { useBrowse } from '../queries';
import { bytes, middle } from '../format';
import { ErrorBox, Segmented, Time } from './ui';

/** A chosen object or folder. `path` is the full key (object) or prefix (folder). */
export interface Pick { store?: string; bucket: string; path: string }
type PickMode = 'object' | 'folder';

const TITLES: Record<BrowseKind, Record<PickMode, string>> = {
  trainer: { object: 'Choose a trainer wheel', folder: 'Choose a folder' },
  dataset: { object: 'Choose a dataset file', folder: 'Choose a dataset folder' },
  config: { object: 'Choose a file', folder: 'Choose a folder' },
  staging: { object: 'Choose a file', folder: 'Choose a staged folder' },
};

export const matchLocation = (locations: StorageLocation[], v: Pick | null) =>
  v ? locations.find(l => l.bucket === v.bucket && v.path.startsWith(l.prefix) && (!v.store || l.store === v.store)) : undefined;

/**
 * Shows the chosen location and path, and opens the browser. Paths are never typed:
 * the API only accepts locations from /api/options.
 */
export function PathField({ label, kind, mode, locations, value, error, onPick, title, grow = 1, basis = '100%' }: {
  label: string; kind: BrowseKind; mode: PickMode; locations: StorageLocation[]; value: Pick | null;
  error?: string; onPick: (v: Pick) => void; title?: string; grow?: number; basis?: string;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const has = !!value && (mode === 'folder' || !!value.path);
  const loc = has ? matchLocation(locations, value) : undefined;
  const rel = loc && value ? value.path.slice(loc.prefix.length) : value?.path ?? '';
  const outside = has && !loc;
  const close = () => { setOpen(false); opener.current?.focus(); };
  return (
    <div className="field" style={{ flex: `${grow} 1 ${basis}` }}>
      <span className="field-label">{label}</span>
      <button ref={opener} type="button" className={`pathfield${error ? ' invalid' : outside ? ' outside' : ''}`} aria-haspopup="dialog" aria-invalid={!!error} onClick={() => setOpen(true)}>
        {has && <span className="pf-loc">{loc ? loc.label : value!.bucket}</span>}
        <span className={`pf-path${has ? '' : ' empty'}`} title={has ? `${value!.bucket}/${value!.path}` : undefined}>{!has ? 'Not chosen' : rel ? middle(rel, 64) : 'whole location'}</span>
        <span className="pf-btn">Browse…</span>
      </button>
      {error ? <span className="field-error" role="alert">{error}</span>
        : outside && <span className="field-warn">Outside the approved locations. Browse to choose again.</span>}
      {open && <BrowseDialog kind={kind} mode={mode} locations={locations} initial={has ? value : null} title={title ?? TITLES[kind][mode]}
        onClose={close} onPick={v => { onPick(v); close(); }} />}
    </div>
  );
}

function BrowseDialog({ kind, mode, locations, initial, title, onPick, onClose }: {
  kind: BrowseKind; mode: PickMode; locations: StorageLocation[]; initial: Pick | null; title: string;
  onPick: (v: Pick) => void; onClose: () => void;
}) {
  // Open where the current value lives: its folder (object) or itself (folder).
  const start = matchLocation(locations, initial) ?? locations[0];
  const startRel = initial && start && matchLocation(locations, initial) === start ? initial.path.slice(start.prefix.length) : '';
  const [locId, setLocId] = useState(start?.id ?? '');
  const [path, setPath] = useState(mode === 'folder' ? startRel : startRel.slice(0, startRel.lastIndexOf('/') + 1));
  const [selected, setSelected] = useState<string | null>(mode === 'object' && initial?.path ? initial.path : null);
  const dialog = useRef<HTMLDivElement>(null);
  const loc = locations.find(l => l.id === locId);
  const q = useBrowse(kind, locId, path);
  const pages = q.data?.pages ?? [];
  const folders = pages.flatMap(p => p.folders);
  const objects = pages.flatMap(p => p.objects);
  const prefix = pages[0]?.prefix ?? (loc ? loc.prefix + path : '');

  useEffect(() => { dialog.current?.focus(); }, []);
  const go = (p: string) => { setPath(p); setSelected(null); };
  const selectable = (name: string) => mode === 'object' && (kind !== 'trainer' || name.endsWith('.whl'));
  const choose = (key?: string) => {
    if (!loc) return;
    const k = mode === 'folder' ? prefix : key ?? selected;
    if (k == null || (mode === 'object' && !k)) return;
    onPick({ store: loc.store, bucket: loc.bucket, path: k });
  };
  const segs = path ? path.replace(/\/$/, '').split('/') : [];

  return (
    <div className="overlay" onMouseDown={ev => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div ref={dialog} className="dialog" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
        onKeyDown={ev => { if (ev.key === 'Escape') { ev.stopPropagation(); onClose(); } }}>
        <div className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="btn icon xs" aria-label="Close" title="Close" onClick={onClose}>✕</button>
        </div>
        <div className="dialog-nav">
          {locations.length > 1 && (
            <Segmented label="Location" value={locId} onChange={id => { setLocId(id); go(''); }} options={locations.map(l => ({ value: l.id, label: l.label }))} />
          )}
          {loc && <div className="loc-meta">{loc.description && <span>{loc.description}</span>}<code>{loc.bucket}/{loc.prefix}</code></div>}
          <nav className="crumbs-b" aria-label="Folder">
            <button type="button" onClick={() => go('')}>{loc?.label ?? 'Location'}</button>
            {segs.map((n, i) => <span key={i}><span className="dim">/</span><button type="button" onClick={() => go(segs.slice(0, i + 1).join('/') + '/')}>{n}</button></span>)}
          </nav>
        </div>
        <div className="dialog-body">
          {!locations.length && <p className="empty">No approved locations are configured for this field.</p>}
          {q.error != null && <div className="pad"><ErrorBox error={q.error} onRetry={() => q.refetch()} /></div>}
          {q.isPending && !!locId && <p className="empty">Loading…</p>}
          {folders.map(f => (
            <button key={f.prefix} type="button" className="brow" title="Open folder" onClick={() => go(f.path)}>
              <span className="glyph" aria-hidden="true">▸</span><span className="bname">{f.name}/</span><span className="bsize" /><span className="bmod" />
            </button>
          ))}
          {objects.map(o => {
            const ok = selectable(o.name);
            return (
              <button key={o.key} type="button" className="brow" disabled={!ok} aria-pressed={selected === o.key}
                title={ok ? 'Double-click to choose' : mode === 'folder' ? 'Choose a folder, not a file' : 'Only .whl files can be chosen'}
                onClick={() => ok && setSelected(o.key)} onDoubleClick={() => ok && choose(o.key)}>
                <span className="glyph" aria-hidden="true" /><span className="bname">{o.name}</span>
                <span className="bsize">{bytes(o.size)}</span><span className="bmod">{o.lastModified ? <Time iso={o.lastModified} /> : ''}</span>
              </button>
            );
          })}
          {q.data && !folders.length && !objects.length && <p className="empty">This folder is empty</p>}
          {q.hasNextPage && (
            <div className="row center pad">
              <button type="button" className="btn sm" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>{q.isFetchingNextPage ? 'Loading…' : 'Load more'}</button>
              <span className="dim xs">{folders.length + objects.length} shown</span>
            </div>
          )}
        </div>
        <div className="dialog-foot">
          <code className="summary-path">{mode === 'folder' ? `${loc?.bucket ?? ''}/${prefix}` : selected ? `${loc?.bucket ?? ''}/${selected}` : 'No file chosen'}</code>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={!loc || (mode === 'object' && !selected)} onClick={() => choose()}>{mode === 'folder' ? 'Use this folder' : 'Choose file'}</button>
        </div>
      </div>
    </div>
  );
}
