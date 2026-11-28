/**
 * Sign-in is handled by this app's own server (server/app.ts), the confidential OIDC client.
 * The browser holds only a short-lived access token from GET /auth/session; the refresh token
 * and client secret never reach it. The token is kept in memory, not in storage.
 */

interface SessionInfo {
  user: { name: string; sub: string };
  accessToken: string;
  expiresAt: string;
  signedInAt: string;
  apiBaseUrl: string;
}

let session: SessionInfo | null = null;
let refreshing: Promise<boolean> | null = null;

/** Validity left at which the token is renewed ahead of a request (docs/UI_AUTH.md: about 60 s). */
const RENEW_BEFORE_MS = 60_000;

async function fetchSession(force: boolean): Promise<SessionInfo | null> {
  const res = await fetch(`/auth/session${force ? '?refresh=1' : ''}`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (res.status === 401) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.message ?? `Could not load the session (${res.status})`);
  return data as SessionInfo;
}

/** Load the session. Returns false when the page is navigating to sign-in and the app should not render. */
export async function initAuth(): Promise<boolean> {
  session = await fetchSession(false);
  if (!session) { signIn(); return false; }
  return true;
}

/** Send the user through the identity provider, returning them to the page they were on. */
export function signIn(returnTo = location.pathname + location.search + location.hash): void {
  location.assign(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
}

/** POST, so another site cannot sign the user out with a link. */
export function signOut(): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/auth/logout';
  document.body.append(form);
  form.submit();
}

export const userName = (): string => session?.user.name ?? '';

/** Signed in within the last two minutes: a 401 now is a configuration problem, not an expired session. */
export const signedInRecently = (): boolean => !!session && Date.now() - Date.parse(session.signedInAt) < 120_000;
export const apiBaseUrl = (): string => session?.apiBaseUrl ?? '';

/** Get a new access token from the server, shared by concurrent callers. false: signed out. */
export function refresh(force = true): Promise<boolean> {
  refreshing ??= fetchSession(force)
    .then(s => { session = s; return !!s; })
    .catch(() => false)
    .finally(() => { refreshing = null; });
  return refreshing;
}

/** A current access token, renewed first when it is about to expire. Undefined when signed out. */
export async function accessToken(): Promise<string | undefined> {
  if (session && Date.parse(session.expiresAt) - Date.now() < RENEW_BEFORE_MS) await refresh(false);
  return session?.accessToken;
}
