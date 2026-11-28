import { useId, type ReactNode } from 'react';

export function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="fsec">
      <div className="fsec-head"><h2>{title}</h2>{hint && <p>{hint}</p>}</div>
      <div className="fsec-body">{children}</div>
    </section>
  );
}

export function Input({ label, value, onChange, error, placeholder, type = 'text', min, max, grow = 1, basis = '200px', sans, narrow }: {
  label: string; value: string; onChange: (v: string) => void; error?: string; placeholder?: string;
  type?: 'text' | 'number'; min?: number; max?: number; grow?: number; basis?: string; sans?: boolean; narrow?: boolean;
}) {
  return (
    <label className="field" style={{ flex: `${grow} 1 ${basis}` }}>
      <span className="field-label">{label}</span>
      <input type={type} min={min} max={max} step={type === 'number' ? 1 : undefined} value={value} placeholder={placeholder} spellCheck={false} autoComplete="off"
        aria-invalid={!!error} className={`${sans ? 'sans' : ''}${narrow ? ' narrow' : ''}`} onChange={ev => onChange(ev.target.value)} />
      {error && <span className="field-error" role="alert">{error}</span>}
    </label>
  );
}

export function SelectField({ label, value, options, onChange, error, help, grow = 1, basis = '200px' }: {
  label: string; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void;
  error?: string; help?: string; grow?: number; basis?: string;
}) {
  const id = useId();
  return (
    <label className="field" style={{ flex: `${grow} 1 ${basis}` }}>
      <span className="field-label">{label}</span>
      <select value={value} aria-invalid={!!error} aria-describedby={help ? id : undefined} onChange={ev => onChange(ev.target.value)}>
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {help && <span id={id} className="field-help">{help}</span>}
      {error && <span className="field-error" role="alert">{error}</span>}
    </label>
  );
}
