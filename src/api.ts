import { accessToken, apiBaseUrl, refresh, signedInRecently, signIn } from './auth';

export type RunState = 'draft' | 'submitting' | 'queued' | 'running' | 'stopping' | 'stopped' | 'succeeded' | 'failed' | 'aborting' | 'aborted' | 'unscheduled';

export const ACTIVE: RunState[] = ['submitting', 'queued', 'running', 'stopping', 'aborting'];
export const TERMINAL: RunState[] = ['succeeded', 'failed', 'stopped', 'aborted'];
/** SkyPilot sub-statuses worth showing next to the run state. The API has no "booting" state;
 *  SkyPilot reports a Lambda instance that is still booting as STARTING (managed jobs) or INIT. */
export const SKY_PHASE: Record<string, string> = { INIT: 'booting', STARTING: 'booting', SETTING_UP: 'setting up', RECOVERING: 'recovering' };
export const isActive = (s: RunState) => ACTIVE.includes(s);
export const isTerminal = (s: RunState) => TERMINAL.includes(s);
/** States a run can be edited (PATCH) and started in. `unscheduled` (SkyPilot couldn't place the job)
 *  is neither active nor terminal: nothing ran, so it is edited and started again like a draft. */
export const EDITABLE: RunState[] = ['draft', 'unscheduled'];
export const isEditable = (s: RunState) => EDITABLE.includes(s);
/** States a run can be deleted in. */
export const canDeleteRun = (s: RunState) => isEditable(s) || isTerminal(s);

/** `store` is optional in requests; the server fills it in on saved runs. */
export interface Location { store?: string; bucket: string; key: string }
export type Dataset = { store?: string; bucket: string; prefix: string } | { store?: string; bucket: string; key: string };
export type ConfigEntry =
  | { format: 'json'; value: object }
  | { format: 'yaml'; value: string }
  | { object: Location }
  | { configId: string };
/** One entry, or a list of 1 to 8 applied in order (base first, overrides last). */
export type RunConfig = ConfigEntry | ConfigEntry[];
export const configLayers = (c: RunConfig): ConfigEntry[] => (Array.isArray(c) ? c : [c]);
export interface Compute { gpuType: string; gpuCount: number; maxRuntimeMinutes?: number }
export interface Cancellation { requestedAt: string; accepted: boolean; error?: string }

export interface Execution {
  state: RunState; message?: string; lastError?: string;
  skyJobName?: string; skyJobId?: number; skyStatus?: string;
  submittedAt?: string; startedAt?: string; finishedAt?: string; lastCheckedAt?: string;
  statusUncertain?: boolean; stopRequestedAt?: string; abortRequestedAt?: string;
  cancellation?: Cancellation;
  /** Earlier attempts of an unscheduled run that was started again, oldest first. */
  previousAttempts?: { skyJobId?: number; skyStatus?: string; submittedAt?: string; finishedAt?: string; message?: string }[];
}
export interface ResultObject { key: string; path: string; size: number; lastModified?: string; etag?: string }
export type Trainer = { store?: string; bucket: string; key: string; entrypoint: string };
/** Set on runs created by POST /extend (see docs/run_extension.md). */
export interface Extension {
  mode: 'fork' | 'continue'; parentRunId: string;
  // fork only: what was forked and the values generated for the child
  parentArtifactLabel?: string; checkpoint?: string; fromEpoch?: number; moreEpochs?: number;
  artifactLabel?: string; runName?: string; minMovingEpochs?: number; maxMovingEpochs?: number; epochs?: number;
}
export interface Workspace { mode: 'full' | 'incremental'; reason?: string; base?: string; cache?: string; results?: string; parentRun?: string; publishCachesEarly?: boolean }
/** As the trainer records it; any field may be null. */
export interface Environment {
  python?: string | null; torch?: string | null; numpy?: string | null; h5py?: string | null; trainer?: string | null;
  /** 'cuda', 'cuda:0', 'mps', 'cpu' */
  backend?: string | null;
  cuda?: string | null; cpu?: string | null; gpu?: string | null; driver?: string | null;
}
/** One training history a run wrote, from its brancher summary. */
export interface PublishedLineage {
  label: string | null; summary: string; freezeEpoch: number | null;
  /** Final validation alignment loss (lower is better). */
  val_align: number | null;
  /** e.g. 'pass'; anything else is worth a warning. */
  taxonomyLineageStatus: string | null;
}
export type UploadCategory = 'inherited' | 'runArtifact' | 'newCache' | 'reusedCache' | 'unknown';
/** Set when an incremental run has finished (or was imported). 'missing': it ended without publishing;
 *  'invalid': its provenance.json couldn't be read (`error`). The rest only when 'published'. */
export interface Publication {
  state: 'published' | 'missing' | 'invalid'; checkedAt: string; error?: string;
  /** The clade's id = its anchor's run id. */
  clade?: string;
  /** The run it continued or forked from; null for the anchor. */
  parent?: string | null;
  depth?: number; exitCode?: number;
  datasetFingerprint?: string; base?: string; cache?: string;
  uploaded?: Partial<Record<UploadCategory, { objects: number; bytes: number }>>;
  caches?: { hit: string[]; built: string[] }; cacheConflicts?: string[];
  lineages?: PublishedLineage[];
  environment?: Environment;
  anchorEnvironment?: Environment;
  /** 'archives' (giskard_trainer 0.9.0+): checkpoints, reports and logs were published as indexed tar
   *  archives. Continuing or forking such a run needs trainer 0.9.0 or newer. */
  layout?: 'files' | 'archives';
}

/** The trainer a child of `parent` needs at least (docs/incremental_workspaces.md), or null. */
export function minChildTrainer(parent: Run | undefined): string | null {
  if (parent?.publication?.layout === 'archives') return '0.9.0';
  if (parent?.workspace?.mode === 'incremental') return '0.7.1';
  return null;
}

/** The version in a `giskard_trainer-X.Y.Z-….whl` file name (PEP 427), or null for another wheel. */
export function trainerWheelVersion(path: string | undefined): string | null {
  const m = (path ?? '').split('/').pop()?.match(/^giskard_trainer-(\d+(?:\.\d+)*)/i);
  return m ? m[1] : null;
}

/** Compares dotted versions numerically: <0, 0, >0. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
export interface Run {
  id: string; name: string;
  owner: { issuer: string; subject: string; name?: string };
  createdAt: string; updatedAt: string;
  trainer: Trainer;
  dataset: Dataset; config: RunConfig; assets?: Location[]; compute: Compute;
  /** `location` is the id of the results destination it was saved to. */
  results: { store?: string; bucket: string; prefix: string; location?: string };
  execution: Execution;
  resultsListing: { collecting: boolean; collectedAt?: string; truncated: boolean; error?: string; objects: ResultObject[] };
  extension?: Extension;
  /** Set on runs created by an import: never submitted to SkyPilot, state `succeeded`. */
  origin?: { kind: 'import'; importId: string };
  /** Set when submitted: how inputs are staged and outputs saved. */
  workspace?: Workspace;
  /** Set when an incremental run has finished: its published provenance. */
  publication?: Publication;
}
export interface RunStatus extends Execution { id: string; statusUncertain: boolean }
export interface Results {
  runId: string; bucket: string; prefix: string;
  collecting: boolean; collectedAt?: string; truncated: boolean; error?: string;
  objects: (ResultObject & { url: string; expiresAt: string })[];
}
export interface RunInput {
  name: string;
  trainer: { store?: string; bucket: string; key: string; entrypoint: string };
  dataset: Dataset; config: RunConfig; assets?: Location[]; compute: Compute;
  /** A results destination id from /api/options. The default is used when omitted. */
  destination?: string;
}

/** An approved place in storage, from /api/options. */
export interface StorageLocation { id: string; label: string; description?: string; store: string; bucket: string; prefix: string }
export type BrowseKind = 'trainer' | 'dataset' | 'config' | 'staging';
/** Dropdown data. Fetched once per session. */
export interface Options {
  gpus: { type: string; label: string; counts: number[] }[];
  stores: { name: string; label: string; default?: boolean }[];
  trainerLocations: StorageLocation[]; datasetLocations: StorageLocation[]; configLocations: StorageLocation[];
  resultsLocations: (StorageLocation & { default?: boolean })[];
  /** Where local datasets and runs are uploaded for import. Empty (or absent) when imports are disabled. */
  stagingLocations?: StorageLocation[];
  limits: { maxRuntimeMinutes: number; maxInlineConfigBytes: number; maxConfigs: number; maxAssets: number };
  defaults: { entrypoint: string };
}
/** One folder level of a location. `path` is relative to the location; `prefix` is the full key prefix. */
export interface Listing {
  kind: BrowseKind; location: string; store: string; bucket: string; path: string; prefix: string;
  folders: { name: string; path: string; prefix: string }[];
  objects: { name: string; key: string; size: number; lastModified?: string }[];
  nextCursor?: string;
}
export interface RunList { runs: Run[]; total: number; limit: number; offset: number }
export interface Logs { id: string; skyJobId: number; tail: number; logs: string }
export interface CollectResult { id: string; collecting: boolean; collectedAt?: string }
export interface FieldIssue { path: string; message: string }

/** A saved config. The list endpoint omits `value`. It locks when the first run using it starts. */
export interface SavedConfigSummary {
  id: string; name: string; description?: string;
  owner: { issuer: string; subject: string; name?: string };
  createdAt: string; updatedAt: string;
  format: 'json' | 'yaml'; locked: boolean; lockedAt?: string; usedBy: string[];
}
export interface SavedConfig extends SavedConfigSummary { value: object | string }
export interface SavedConfigInput { name: string; description?: string; format: 'json' | 'yaml'; value: object | string }
export interface ConfigList { configs: SavedConfigSummary[]; total: number; limit: number; offset: number }

/** One training history in a run's outputs, from GET /checkpoints (or an import's check). */
export interface Lineage {
  checkpointDir: string; artifactLabel?: string; runName?: string;
  epochs?: number; minMovingEpochs?: number; maxMovingEpochs?: number; freezeEpoch?: number;
  latest?: { path: string; size: number };
  checkpoints: { epoch: number; path: string; size: number; forkable: boolean }[];
}
export interface Checkpoints { runId: string; dataset: { store?: string; bucket: string; prefix: string }; lineages: Lineage[] }
export type ExtendInput =
  | { mode: 'fork'; fromEpoch: number; moreEpochs: number; lineage?: string; maxMovingEpochs?: number; artifactLabel?: string; runName?: string; name?: string; compute?: Compute }
  | { mode: 'continue'; name?: string; compute?: Compute };

export interface CladeMember {
  runId: string; name: string;
  /** runId of the member it came from; null for the anchor. */
  parent: string | null;
  depth: number;
  /** 'derived': a child with no extension record. */
  mode: 'anchor' | 'fork' | 'continue' | 'derived';
  state: RunState;
  exitCode: number | null;
  lineages: PublishedLineage[];
  // From the run's extension, for children made by /extend or imported as a child:
  fromEpoch?: number; moreEpochs?: number; artifactLabel?: string; runName?: string;
}
/** A family of runs sharing one training history on one base dataset (frontend_brief.md, "Clades"). */
export interface Clade {
  version: 1;
  /** = the anchor's runId */
  id: string;
  /** the anchor's run name */
  name: string | null;
  datasetFingerprint: string;
  /** store id of the base dataset, e.g. 'r2:giskard-datasets/t41-e71f442c' */
  base: string;
  cache: string;
  /** the anchor's */
  environment: Environment | null;
  /** anchor first, then by depth, then by creation time */
  members: CladeMember[];
  /** context-cache file names any member hit or built */
  cachesUsed: string[];
}

/** Imports of locally built datasets and runs (see docs/imports.md). */
export type ImportState = 'checking' | 'ready' | 'rejected' | 'transferring' | 'completed' | 'failed';
export const IMPORT_BUSY: ImportState[] = ['checking', 'transferring'];
export type ImportKind = 'dataset' | 'run';
export type FileAction = 'transfer' | 'skip' | 'ignore' | 'metadata';
export interface ImportInput {
  kind: ImportKind;
  name: string;
  /** `prefix` is the folder's full key prefix; `location` a stagingLocations id. */
  staging: { prefix: string; location?: string; store?: string; bucket?: string };
  /** dataset: a datasetLocations id; run: a resultsLocations id. */
  destination?: string;
  // run only. A new clade: dataset + trainer + config + compute. A child: parentRunId and extension.
  dataset?: { bucket: string; prefix: string; store?: string };
  parentRunId?: string;
  extension?: { mode: 'fork' | 'continue'; fromEpoch?: number; artifactLabel?: string };
  trainer?: Trainer; config?: RunConfig; compute?: Compute;
  /** Files the configs refer to by base name (e.g. a regime map). A child defaults to its parent's. */
  assets?: Location[];
}
export interface Import {
  id: string; kind: ImportKind; name: string;
  owner: { issuer: string; subject: string; name?: string };
  createdAt: string; updatedAt: string;
  state: ImportState;
  staging: { store: string; bucket: string; prefix: string };
  destination?: { store: string; bucket: string; prefix: string };
  /** The run the import will create (its id is fixed at creation). */
  run?: { id: string; name: string; parentRunId?: string; extension?: Extension; trainer: Trainer; dataset: Dataset; config: RunConfig; compute: Compute; assets?: Location[]; results: Run['results'] };
  check?: {
    checkedAt?: string;
    problems: string[]; warnings: string[];
    files: { path: string; size: number; action: FileAction; reason?: string }[];
    transfer: { files: number; bytes: number };
    destination?: string; fingerprint?: string;
    lineages?: Lineage[];
  };
  transfer?: { startedAt: string; files: number; bytes: number; doneFiles: number; doneBytes: number; currentFileBytes?: number; finishedAt?: string; error?: string };
  result?: { runId: string } | { dataset: { store: string; bucket: string; prefix: string } };
}
export interface ImportList { imports: Import[]; total: number; limit: number; offset: number }

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}

async function request<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
  let res: Response;
  try {
    const token = await accessToken();
    res = await fetch(apiBaseUrl() + path, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token ?? ''}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Could not reach the API');
  }
  if (res.status === 401) {
    if (!retried && (await refresh())) return request<T>(method, path, body, true);
    // A 401 that survives a fresh sign-in means the API does not accept this identity provider
    // setup (issuer, audience, keys): show an error instead of looping through sign-in.
    if (signedInRecently()) {
      throw new ApiError(401, 'unauthorized', 'The API rejected the sign-in. Ask an administrator to check the issuer and audience configuration.');
    }
    signIn();
    return new Promise<T>(() => {}); // the page is navigating to sign-in
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? 'internal_error', data?.message ?? (res.statusText || 'Request failed'), data?.details);
  return data as T;
}

const run = (id: string) => `/api/runs/${encodeURIComponent(id)}`;
const imp = (id: string) => `/api/imports/${encodeURIComponent(id)}`;
const cfg = (id: string) => `/api/configs/${encodeURIComponent(id)}`;

export const api = {
  listRuns: (p: { limit: number; offset: number; mine: boolean }) =>
    request<RunList>('GET', `/api/runs?limit=${p.limit}&offset=${p.offset}${p.mine ? '&mine=true' : ''}`),
  createRun: (body: RunInput) => request<Run>('POST', '/api/runs', body),
  getRun: (id: string) => request<Run>('GET', run(id)),
  patchRun: (id: string, body: Partial<RunInput>) => request<Run>('PATCH', run(id), body),
  deleteRun: (id: string) => request<void>('DELETE', run(id)),
  start: (id: string) => request<RunStatus>('POST', `${run(id)}/start`),
  stop: (id: string) => request<RunStatus>('POST', `${run(id)}/stop`),
  abort: (id: string) => request<RunStatus>('POST', `${run(id)}/abort`),
  status: (id: string) => request<RunStatus>('GET', `${run(id)}/status`),
  logs: (id: string, tail: number) => request<Logs>('GET', `${run(id)}/logs?tail=${tail}`),
  collect: (id: string) => request<CollectResult>('POST', `${run(id)}/collect`),
  results: (id: string) => request<Results>('GET', `${run(id)}/results`),
  /** Terminal runs only (409 otherwise). */
  checkpoints: (id: string) => request<Checkpoints>('GET', `${run(id)}/checkpoints`),
  /** The clade a finished incremental run belongs to. 404 when it has none. */
  clade: (id: string) => request<Clade>('GET', `${run(id)}/clade`),
  /** A new draft that forks or continues the run. 422 not_extendable with the reason in details. */
  extend: (id: string, body: ExtendInput) => request<Run>('POST', `${run(id)}/extend`, body),
  listImports: (p: { limit: number; offset: number }) => request<ImportList>('GET', `/api/imports?limit=${p.limit}&offset=${p.offset}`),
  createImport: (body: ImportInput) => request<Import>('POST', '/api/imports', body),
  getImport: (id: string) => request<Import>('GET', imp(id)),
  checkImport: (id: string) => request<unknown>('POST', `${imp(id)}/check`),
  commitImport: (id: string) => request<unknown>('POST', `${imp(id)}/commit`),
  deleteImport: (id: string) => request<void>('DELETE', imp(id)),
  listConfigs: (p: { limit: number; offset: number; mine: boolean }) =>
    request<ConfigList>('GET', `/api/configs?limit=${p.limit}&offset=${p.offset}${p.mine ? '&mine=true' : ''}`),
  createConfig: (body: SavedConfigInput) => request<SavedConfig>('POST', '/api/configs', body),
  getConfig: (id: string) => request<SavedConfig>('GET', cfg(id)),
  /** `format` and `value` must be sent together. 409 config_locked once a run using it started. */
  patchConfig: (id: string, body: Partial<SavedConfigInput>) => request<SavedConfig>('PATCH', cfg(id), body),
  deleteConfig: (id: string) => request<void>('DELETE', cfg(id)),
  options: () => request<Options>('GET', '/api/options'),
  browse: (p: { kind: BrowseKind; location: string; path: string; cursor?: string; limit?: number }) => {
    const q = new URLSearchParams({ kind: p.kind, location: p.location, path: p.path, limit: String(p.limit ?? 100) });
    if (p.cursor) q.set('cursor', p.cursor);
    return request<Listing>('GET', `/api/browse?${q}`);
  },
  copyConfig: (id: string, name?: string) => request<SavedConfig>('POST', `${cfg(id)}/copy`, name ? { name } : undefined),
};
