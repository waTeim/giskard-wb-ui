import { useEffect } from 'react';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError, IMPORT_BUSY, api, isActive, isTerminal, type BrowseKind, type Import, type Results, type Run, type RunStatus } from './api';
import { useToast } from './components/ui';

// Polling pauses while the browser tab is hidden: TanStack Query's
// refetchIntervalInBackground defaults to false.

export const keys = {
  runs: (p?: object) => (p ? ['runs', p] : ['runs']) as readonly unknown[],
  run: (id: string) => ['run', id] as const,
  status: (id: string) => ['run', id, 'status'] as const,
  logs: (id: string, tail: number) => ['run', id, 'logs', tail] as const,
  results: (id: string) => ['run', id, 'results'] as const,
  configs: (p?: object) => (p ? ['configs', p] : ['configs']) as readonly unknown[],
  config: (id: string) => ['config', id] as const,
  checkpoints: (id: string) => ['run', id, 'checkpoints'] as const,
  clade: (id: string) => ['run', id, 'clade'] as const,
  imports: () => ['imports'] as const,
  import: (id: string) => ['import', id] as const,
};

/** GPUs, locations, destinations and limits. Fetched once per session. */
export function useOptions() {
  return useQuery({ queryKey: ['options'], queryFn: api.options, staleTime: Infinity, gcTime: Infinity });
}

/** One folder level of a location, for the file picker. "Load more" fetches the next page by cursor. */
export function useBrowse(kind: BrowseKind, location: string, path: string) {
  return useInfiniteQuery({
    queryKey: ['browse', kind, location, path],
    queryFn: ({ pageParam }) => api.browse({ kind, location, path, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: last => last.nextCursor,
    enabled: !!location,
    staleTime: 30_000,
  });
}

/** Starting a run locks the saved configs it uses. */
export function onRunStarted(qc: QueryClient): void {
  qc.invalidateQueries({ queryKey: ['config'] });
  qc.invalidateQueries({ queryKey: keys.configs() });
}

/** Saved configs, newest first. Other clients add and lock them, so the list polls every 30 s. */
export function useConfigs(p: { limit: number; offset: number; mine: boolean }) {
  return useQuery({ queryKey: keys.configs(p), queryFn: () => api.listConfigs(p), placeholderData: keepPreviousData, refetchInterval: 30_000 });
}

/** The newest 200 saved configs, for the run form's layer picker. */
export function useConfigChoices() {
  return useQuery({ queryKey: keys.configs({ choices: true }), queryFn: () => api.listConfigs({ limit: 200, offset: 0, mine: false }), staleTime: 30_000 });
}

/** One saved config. While unlocked it is refetched every 15 s: a run started by any client locks it. */
export function useSavedConfig(id: string, opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: keys.config(id),
    queryFn: () => api.getConfig(id),
    enabled: (opts.enabled ?? true) && !!id,
    refetchInterval: q => (isGone(q.state.error) || q.state.data?.locked ? false : 15_000),
  });
}

export const isGone = (e: unknown): boolean => e instanceof ApiError && e.status === 404;

const PAGE = 200;       // API maximum
const MAX_PAGES = 10;   // up to 2000 runs

/** All runs (the API lists newest first, with no state filter), so the list can group by state.
 *  Other clients create, start and delete runs at any time, so it always polls: every 10 s while
 *  any run is active, otherwise every 30 s (plus on focus). */
export function useAllRuns(mine: boolean) {
  return useQuery({
    queryKey: keys.runs({ mine }),
    queryFn: async () => {
      const runs: Run[] = [];
      let total = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await api.listRuns({ limit: PAGE, offset: page * PAGE, mine });
        total = r.total;
        runs.push(...r.runs);
        if (runs.length >= total || r.runs.length < PAGE) break;
      }
      // Pages are fetched one after another; a run created meanwhile can appear on two pages.
      const unique = [...new Map(runs.map(r => [r.id, r])).values()];
      return { runs: unique, total, truncated: unique.length < total };
    },
    placeholderData: keepPreviousData,
    refetchInterval: q => (q.state.data?.runs.some(r => isActive(r.execution.state)) ? 10_000 : 30_000),
  });
}

/** One run. While it is not active (status polling covers active runs) it is refetched every 15 s,
 *  so edits, starts and deletes made by other clients show up. Polling stops once it is gone (404). */
export function useRun(id: string, opts: { enabled?: boolean; poll?: boolean } = {}) {
  const { enabled = true, poll = true } = opts;
  return useQuery({
    queryKey: keys.run(id),
    queryFn: () => api.getRun(id),
    enabled: enabled && !!id,
    refetchInterval: q => {
      if (!poll || isGone(q.state.error)) return false;
      const s = q.state.data?.execution.state;
      return s && isActive(s) ? false : 15_000;
    },
  });
}

/** Merge a status response into the cached run; refetch the full run when the state changed. */
export function applyStatus(qc: QueryClient, s: RunStatus): void {
  const { id, ...execution } = s;
  const prev = qc.getQueryData<Run>(keys.run(id));
  if (prev) qc.setQueryData<Run>(keys.run(id), { ...prev, execution });
  if (!prev || prev.execution.state !== s.state) {
    qc.invalidateQueries({ queryKey: keys.run(id), exact: true });
    qc.invalidateQueries({ queryKey: keys.runs() });
  }
}

/** Poll /status every 5 s while the run is active; stops at a terminal state. */
export function useStatusPolling(run?: Run): void {
  const qc = useQueryClient();
  const id = run?.id ?? '';
  const q = useQuery({
    queryKey: keys.status(id),
    queryFn: () => api.status(id),
    enabled: !!run && isActive(run.execution.state),
    refetchInterval: q => (isGone(q.state.error) ? false : 5000),
    gcTime: 0,
  });
  useEffect(() => { if (q.data) applyStatus(qc, q.data); }, [q.data, qc]);
  // Deleted by another client while active: refetch the run so the page learns it is gone.
  useEffect(() => { if (isGone(q.error)) qc.invalidateQueries({ queryKey: keys.run(id), exact: true }); }, [q.error, qc, id]);
}

function useConflictHandler(id: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return (e: unknown) => {
    // 409: another client changed the run's state first. 404: another client deleted it.
    if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
      toast(e.status === 404 ? 'This run was deleted by another client' : `${e.message}. Showing its current state.`);
      qc.invalidateQueries({ queryKey: keys.run(id), exact: true });
    }
  };
}

/** start / stop / abort. The 202 response is applied at once, then polling confirms it. */
export function useRunAction(id: string) {
  const qc = useQueryClient();
  const onError = useConflictHandler(id);
  return useMutation({
    mutationFn: (action: 'start' | 'stop' | 'abort') => api[action](id),
    onMutate: () => qc.cancelQueries({ queryKey: keys.status(id) }),
    onSuccess: (s, action) => { applyStatus(qc, s); if (action === 'start') onRunStarted(qc); },
    onError,
  });
}

export function useDeleteRun(id: string) {
  const qc = useQueryClient();
  const onError = useConflictHandler(id);
  return useMutation({
    // Already deleted by another client counts as success.
    mutationFn: async () => { try { await api.deleteRun(id); } catch (e) { if (!isGone(e)) throw e; } },
    onSuccess: () => { qc.invalidateQueries({ queryKey: keys.runs() }); },
    onError,
  });
}

/** Logs: every 5 s while the run is active. Mounted only while the Logs tab is open. */
export function useLogs(id: string, tail: number, active: boolean) {
  return useQuery({
    queryKey: keys.logs(id, tail),
    queryFn: () => api.logs(id, tail),
    refetchInterval: active ? 5000 : false,
    placeholderData: keepPreviousData,
  });
}

/** Results: fetched each time the tab opens (URLs expire), every 2 s while collecting. */
export function useResults(id: string) {
  return useQuery({
    queryKey: keys.results(id),
    queryFn: () => api.results(id),
    refetchOnMount: 'always',
    refetchInterval: q => (q.state.data?.collecting ? 2000 : false),
  });
}

export function useCollect(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.collect(id),
    onSuccess: c => {
      qc.setQueryData<Results>(keys.results(id), r => (r ? { ...r, collecting: c.collecting } : r));
      qc.setQueryData<Run>(keys.run(id), r => (r ? { ...r, resultsListing: { ...r.resultsListing, collecting: c.collecting, collectedAt: c.collectedAt ?? r.resultsListing.collectedAt } } : r));
      qc.invalidateQueries({ queryKey: keys.results(id) });
    },
    // 409: another client is already collecting. Just pick up its listing.
    onError: e => { if (e instanceof ApiError && e.status === 409) qc.invalidateQueries({ queryKey: keys.results(id) }); },
  });
}

/** A finished run's training histories and resumable checkpoints, for the Extend dialog and imports. */
export function useCheckpoints(id: string, enabled = true) {
  return useQuery({ queryKey: keys.checkpoints(id), queryFn: () => api.checkpoints(id), enabled: enabled && !!id, staleTime: 60_000, retry: false });
}

/** Finished runs only, for parent pickers: extend and child imports need a terminal parent. */
export function useFinishedRuns() {
  const q = useAllRuns(false);
  return { ...q, runs: (q.data?.runs ?? []).filter(r => isTerminal(r.execution.state)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
}

const importBusy = (i?: Import) => !!i && IMPORT_BUSY.includes(i.state);

/** Imports, newest first (one page of 200). Every 3 s while any is checking or transferring, otherwise 30 s. */
export function useImports() {
  return useQuery({
    queryKey: keys.imports(),
    queryFn: () => api.listImports({ limit: 200, offset: 0 }),
    placeholderData: keepPreviousData,
    refetchInterval: q => (q.state.data?.imports.some(importBusy) ? 3000 : 30_000),
  });
}

/** One import. Every 2 s while checking or transferring (progress), otherwise every 15 s. */
export function useImport(id: string) {
  return useQuery({
    queryKey: keys.import(id),
    queryFn: () => api.getImport(id),
    enabled: !!id,
    refetchInterval: q => (isGone(q.state.error) ? false : importBusy(q.state.data) ? 2000 : 15_000),
  });
}

/** check / commit / delete. 409 or 404 mean another client acted first: refetch and say so. */
export function useImportAction(id: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: async (action: 'check' | 'commit' | 'delete') => {
      if (action === 'check') return api.checkImport(id);
      if (action === 'commit') return api.commitImport(id);
      try { await api.deleteImport(id); } catch (e) { if (!isGone(e)) throw e; }
    },
    onSuccess: (_, action) => {
      if (action === 'delete') qc.removeQueries({ queryKey: keys.import(id) });
      else qc.invalidateQueries({ queryKey: keys.import(id) });
      qc.invalidateQueries({ queryKey: keys.imports() });
    },
    onError: e => {
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
        toast(e.status === 404 ? 'This import was deleted by another client' : `${e.message}. Showing its current state.`);
        qc.invalidateQueries({ queryKey: keys.import(id) });
      }
    },
  });
}

/** The run's clade (family tree). Fetched each time the tab opens; no polling (the Clade tab refetches
 *  when a child run finishes). */
export function useClade(id: string, enabled = true) {
  return useQuery({ queryKey: keys.clade(id), queryFn: () => api.clade(id), enabled: enabled && !!id, refetchOnMount: 'always' });
}
