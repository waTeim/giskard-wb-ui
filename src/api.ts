import { accessToken, apiBaseUrl, refresh, signedInRecently, signIn } from './auth';

export type RunState = 'draft' | 'submitting' | 'queued' | 'running' | 'stopping' | 'stopped' | 'succeeded' | 'failed' | 'aborting' | 'aborted';

export const ACTIVE: RunState[] = ['submitting', 'queued', 'running', 'stopping', 'aborting'];
export const TERMINAL: RunState[] = ['succeeded', 'failed', 'stopped', 'aborted'];
/** SkyPilot sub-statuses worth showing next to the run state. The API has no "booting" state;
 *  SkyPilot reports a Lambda instance that is still booting as STARTING (managed jobs) or INIT. */
export const SKY_PHASE: Record<string, string> = { INIT: 'booting', STARTING: 'booting', SETTING_UP: 'setting up', RECOVERING: 'recovering' };
export const isActive = (s: RunState) => ACTIVE.includes(s);
export const isTerminal = (s: RunState) => TERMINAL.includes(s);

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
}
export interface ResultObject { key: string; path: string; size: number; lastModified?: string; etag?: string }
export interface Run {
  id: string; name: string;
  owner: { issuer: string; subject: string; name?: string };
  createdAt: string; updatedAt: string;
  trainer: { store?: string; bucket: string; key: string; entrypoint: string };
  dataset: Dataset; config: RunConfig; assets?: Location[]; compute: Compute;
  /** `location` is the id of the results destination it was saved to. */
  results: { store?: string; bucket: string; prefix: string; location?: string };
  execution: Execution;
  resultsListing: { collecting: boolean; collectedAt?: string; truncated: boolean; error?: string; objects: ResultObject[] };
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
export type BrowseKind = 'trainer' | 'dataset' | 'config';
/** Dropdown data. Fetched once per session. */
export interface Options {
  gpus: { type: string; label: string; counts: number[] }[];
  stores: { name: string; label: string; default?: boolean }[];
  trainerLocations: StorageLocation[]; datasetLocations: StorageLocation[]; configLocations: StorageLocation[];
  resultsLocations: (StorageLocation & { default?: boolean })[];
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
