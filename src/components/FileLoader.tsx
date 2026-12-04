import { useRef, useState, type DragEvent } from 'react';
import { convertText, textError } from '../configText';

/** Request bodies are limited to 1 MB. */
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Read a local .yaml/.yml/.json file as YAML text for the editor. JSON (by extension, or content
 * that parses as JSON) is converted to YAML; YAML is kept as written, comments included.
 */
export async function readConfigFile(file: File): Promise<{ text: string; converted: boolean }> {
  if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is ${Math.ceil(file.size / 1024)} KB; the limit is 1 MB`);
  const raw = (await file.text()).replace(/^\uFEFF/, '');
  const ext = file.name.toLowerCase().split('.').pop();
  let isJson = ext === 'json';
  if (!isJson && ext !== 'yaml' && ext !== 'yml') { try { JSON.parse(raw); isJson = true; } catch { /* treat as YAML */ } }
  if (isJson) {
    const err = textError('json', raw);
    if (err) throw new Error(`${file.name} is not a valid JSON object: ${err}`);
    return { text: convertText('json', 'yaml', raw), converted: true };
  }
  return { text: raw, converted: false };
}

export const fileStem = (name: string) => name.replace(/\.(ya?ml|json)$/i, '').slice(0, 128);

/** "Load from file…" button, plus drop support on the area around the editor. */
export function FileLoader({ onLoad }: { onLoad: (file: File) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={input} type="file" accept=".yaml,.yml,.json,application/json,application/yaml,text/yaml,text/plain" hidden
        onChange={ev => { const f = ev.target.files?.[0]; ev.target.value = ''; if (f) onLoad(f); }} />
      <button type="button" className="btn sm" onClick={() => input.current?.click()}>Load from file…</button>
    </>
  );
}

/** Drag-and-drop of one file onto an area: spread the returned props on it. */
export function useFileDrop(onFile: (file: File) => void) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: {
      onDragOver: (ev: DragEvent<HTMLElement>) => { if (ev.dataTransfer.types.includes('Files')) { ev.preventDefault(); setOver(true); } },
      onDragLeave: (ev: DragEvent<HTMLElement>) => { if (!ev.currentTarget.contains(ev.relatedTarget as Node)) setOver(false); },
      onDrop: (ev: DragEvent<HTMLElement>) => { const f = ev.dataTransfer.files?.[0]; if (!f) return; ev.preventDefault(); setOver(false); onFile(f); },
    },
  };
}
