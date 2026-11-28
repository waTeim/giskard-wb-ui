import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import * as oidc from 'openid-client';
import type { ServerConfig } from './config.js';
import { clearChunked, deriveKey, parseCookies, readChunked, seal, serializeCookie, unseal, writeChunked } from './session.js';
import { createStatic } from './static.js';

/**
 * Backend for the SPA. This server is the confidential OIDC client: it runs the authorization code
 * flow (with PKCE) using the client secret, and keeps the refresh token in an encrypted, HttpOnly
 * session cookie. The browser only ever gets a short-lived access token (GET /auth/session), which
 * it sends to the API's public address as a bearer token.
 *
 *   GET  /auth/login?returnTo=/path   start sign-in
 *   GET  /auth/callback               redirect URI registered with the identity provider
 *   GET  /auth/session[?refresh=1]    { user, accessToken, expiresAt, signedInAt, apiBaseUrl } or 401
 *   POST /auth/logout                 end the session here and at the identity provider
 *   GET  /healthz                     liveness/readiness
 *   anything else                     the built SPA (index.html for client-side routes)
 */

interface Session {
  at: string;        // access token
  rt?: string;       // refresh token
  it?: string;       // ID token, the id_token_hint on sign-out
  exp: number;       // access token expiry (ms)
  sexp: number;      // session expiry (ms)
  iat: number;       // signed in at (ms)
  name: string;
  sub: string;
}

interface LoginState { v: string; s: string; n: string; r: string }

type Tokens = oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers;

export interface AppOptions {
  /** Clock, in ms. Tests move it forward to expire tokens. */
  now?: () => number;
  log?: (msg: string) => void;
}

export class AudienceError extends Error {}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** Only same-origin paths: no scheme, no host, no protocol-relative "//" or "/\". */
export function safeReturnTo(v: string | null): string {
  if (!v || !v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\') || v.startsWith('/auth/')) return '/';
  return /[\u0000-\u001f]/.test(v) ? '/' : v;
}

/** `aud` of a JWT access token (not verified; the API verifies it). null when not a JWT. */
export function tokenAudience(token: string): string[] | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    const aud = payload?.aud;
    return Array.isArray(aud) ? aud.map(String) : aud !== undefined ? [String(aud)] : [];
  } catch {
    return null;
  }
}

export function createApp(cfg: ServerConfig, opts: AppOptions = {}): RequestListener {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((m: string) => console.log(m));
  const publicOrigin = new URL(cfg.publicUrl).origin;
  const secure = publicOrigin.startsWith('https:');
  // __Host- cookies must be Secure, Path=/ and host-only: they cannot be set by a sibling subdomain.
  const SESSION = secure ? '__Host-gw_session' : 'gw_session';
  const LOGIN = secure ? '__Host-gw_login' : 'gw_login';
  const sessionKey = deriveKey(cfg.sessionSecret, 'session');
  const loginKey = deriveKey(cfg.sessionSecret, 'login');
  const redirectUri = `${cfg.publicUrl}/auth/callback`;
  const serveStatic = createStatic(cfg.staticDir);

  // Discovery happens on first use and is retried after a failure, so the server starts (and
  // passes probes) while the identity provider is unreachable.
  let discovered: Promise<oidc.Configuration> | null = null;
  function provider(): Promise<oidc.Configuration> {
    if (!discovered) {
      const issuer = new URL(cfg.oidc.issuer);
      discovered = oidc
        .discovery(issuer, cfg.oidc.clientId, cfg.oidc.clientSecret, undefined,
          issuer.protocol === 'http:' ? { execute: [oidc.allowInsecureRequests] } : undefined)
        .catch(e => { discovered = null; throw e; });
    }
    return discovered;
  }

  function checkAudience(accessToken: string): void {
    if (!cfg.oidc.audience) return;
    const aud = tokenAudience(accessToken);
    if (aud && !aud.includes(cfg.oidc.audience)) {
      throw new AudienceError(
        `The access token's audience is ${JSON.stringify(aud)}, which does not include "${cfg.oidc.audience}". ` +
        `Add an Audience mapper for "${cfg.oidc.audience}" to the "${cfg.oidc.clientId}" client (or a client scope it requests).`,
      );
    }
  }

  function sessionFromTokens(t: Tokens, prev?: Session): Session {
    const at = now();
    checkAudience(t.access_token);
    const claims = t.claims();
    const iat = prev?.iat ?? at;
    // Keycloak reports how long the refresh token (the SSO session) lasts; 0 means it does not expire.
    const refreshExpiresIn = Number((t as Record<string, unknown>).refresh_expires_in);
    let sexp = iat + cfg.sessionMaxAgeSeconds * 1000;
    if (refreshExpiresIn > 0) sexp = Math.min(sexp, at + refreshExpiresIn * 1000);
    return {
      at: t.access_token,
      rt: t.refresh_token ?? prev?.rt,
      it: t.id_token ?? prev?.it,
      exp: at + (t.expires_in ?? 300) * 1000,
      sexp,
      iat,
      name: String(claims?.preferred_username ?? claims?.name ?? claims?.sub ?? prev?.name ?? ''),
      sub: String(claims?.sub ?? prev?.sub ?? ''),
    };
  }

  // Concurrent requests with the same refresh token share one refresh, and its result is kept
  // briefly: with refresh-token rotation, the old token stops working once it has been used.
  const refreshes = new Map<string, Promise<Session | null>>();
  function refresh(s: Session): Promise<Session | null> {
    const rt = s.rt;
    if (!rt) return Promise.resolve(null);
    let p = refreshes.get(rt);
    if (!p) {
      p = (async () => {
        try {
          return sessionFromTokens(await oidc.refreshTokenGrant(await provider(), rt), s);
        } catch (e) {
          // The provider refused the refresh token (expired, revoked, session ended): signed out.
          if (e instanceof oidc.ResponseBodyError) { log(`refresh refused: ${e.error}`); return null; }
          throw e;
        } finally {
          setTimeout(() => refreshes.delete(rt), 10_000).unref();
        }
      })();
      refreshes.set(rt, p);
    }
    return p;
  }

  function writeSession(s: Session, cookies: Map<string, string>): string[] {
    return writeChunked(SESSION, seal(sessionKey, SESSION, s), cookies, { secure, maxAge: (s.sexp - now()) / 1000 });
  }

  /** The current session, refreshed when its access token is about to expire (or `force`). */
  async function currentSession(cookies: Map<string, string>, setCookies: string[], force = false): Promise<Session | null> {
    const s = unseal<Session>(sessionKey, SESSION, readChunked(SESSION, cookies));
    if (!s || s.sexp <= now()) {
      if (s) setCookies.push(...clearChunked(SESSION, cookies, secure));
      return null;
    }
    if (!force && s.exp - now() > cfg.refreshSkewSeconds * 1000) return s;
    const next = await refresh(s);
    setCookies.push(...(next ? writeSession(next, cookies) : clearChunked(SESSION, cookies, secure)));
    return next;
  }

  function send(res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string | string[]> = {}): void {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }
  const json = (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string | string[]>) =>
    send(res, status, 'application/json', JSON.stringify(body), headers);
  const redirect = (res: ServerResponse, location: string, setCookies: string[] = [], status = 302) =>
    send(res, status, 'text/plain', '', { Location: location, 'Set-Cookie': setCookies });

  function page(res: ServerResponse, status: number, title: string, detail: string, setCookies: string[] = []): void {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem}a{font-weight:600}</style></head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p><p><a href="/auth/login">Try again</a></p></body></html>`;
    send(res, status, 'text/html; charset=utf-8', html, { 'Set-Cookie': setCookies });
  }

  /** A request made by another site (or a form on one). Browsers always send these headers on such requests. */
  function crossSite(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin && origin !== publicOrigin) return true;
    const site = req.headers['sec-fetch-site'];
    return !!site && site !== 'same-origin' && site !== 'none';
  }

  async function login(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    let c: oidc.Configuration;
    try { c = await provider(); } catch (e) {
      // Also when the discovered issuer differs from oidc.issuer (for example an internal hostname
      // was configured); the API compares `iss` exactly, so that must not be papered over.
      log(`discovery failed for ${cfg.oidc.issuer}: ${(e as Error).message}`);
      return page(res, 503, 'Sign-in is unavailable', 'The identity provider could not be reached, or did not identify itself as the configured issuer. Try again in a moment.');
    }
    const state: LoginState = {
      v: oidc.randomPKCECodeVerifier(),
      s: oidc.randomState(),
      n: oidc.randomNonce(),
      r: safeReturnTo(url.searchParams.get('returnTo')),
    };
    const target = oidc.buildAuthorizationUrl(c, {
      redirect_uri: redirectUri,
      scope: cfg.oidc.scope,
      code_challenge: await oidc.calculatePKCECodeChallenge(state.v),
      code_challenge_method: 'S256',
      state: state.s,
      nonce: state.n,
    });
    redirect(res, target.href, [serializeCookie(LOGIN, seal(loginKey, LOGIN, state), { secure, maxAge: 600 })]);
  }

  async function callback(req: IncomingMessage, res: ServerResponse, url: URL, cookies: Map<string, string>): Promise<void> {
    const setCookies = [serializeCookie(LOGIN, '', { secure, maxAge: 0 })];
    const st = unseal<LoginState>(loginKey, LOGIN, cookies.get(LOGIN));
    const error = url.searchParams.get('error');
    if (error) {
      return page(res, 400, 'Sign-in failed', url.searchParams.get('error_description') || error, setCookies);
    }
    if (!st) {
      // Another tab finished signing in first (it consumed the login cookie), or this took over 10 minutes.
      const s = unseal<Session>(sessionKey, SESSION, readChunked(SESSION, cookies));
      if (s && s.sexp > now()) return redirect(res, '/', setCookies);
      return page(res, 400, 'Sign-in expired', 'The sign-in took too long or was started in another browser.', setCookies);
    }
    let s: Session;
    try {
      const tokens = await oidc.authorizationCodeGrant(await provider(), new URL(req.url ?? '/', cfg.publicUrl), {
        pkceCodeVerifier: st.v,
        expectedState: st.s,
        expectedNonce: st.n,
        idTokenExpected: true,
      });
      s = sessionFromTokens(tokens);
    } catch (e) {
      if (e instanceof AudienceError) {
        log(e.message);
        return page(res, 502, 'Sign-in is misconfigured', e.message, setCookies);
      }
      log(`callback failed: ${(e as Error).message}`);
      return page(res, 400, 'Sign-in failed', 'The identity provider response could not be verified.', setCookies);
    }
    setCookies.push(...writeSession(s, cookies));
    log(`signed in: ${s.name} (${s.sub})`);
    redirect(res, st.r, setCookies);
  }

  async function sessionInfo(req: IncomingMessage, res: ServerResponse, url: URL, cookies: Map<string, string>): Promise<void> {
    if (crossSite(req)) return json(res, 403, { error: 'forbidden', message: 'Cross-site request refused' });
    const setCookies: string[] = [];
    let s: Session | null;
    try {
      s = await currentSession(cookies, setCookies, url.searchParams.get('refresh') === '1');
    } catch (e) {
      if (e instanceof AudienceError) {
        log(e.message);
        return json(res, 502, { error: 'misconfigured', message: e.message }, { 'Set-Cookie': clearChunked(SESSION, cookies, secure) });
      }
      log(`refresh failed: ${(e as Error).message}`);
      return json(res, 503, { error: 'unavailable', message: 'The identity provider could not be reached' });
    }
    if (!s) return json(res, 401, { error: 'unauthenticated', message: 'Not signed in' }, { 'Set-Cookie': setCookies });
    json(res, 200, {
      user: { name: s.name, sub: s.sub },
      accessToken: s.at,
      expiresAt: new Date(s.exp).toISOString(),
      signedInAt: new Date(s.iat).toISOString(),
      apiBaseUrl: cfg.apiBaseUrl,
    }, { 'Set-Cookie': setCookies });
  }

  async function logout(req: IncomingMessage, res: ServerResponse, cookies: Map<string, string>): Promise<void> {
    if (crossSite(req)) return json(res, 403, { error: 'forbidden', message: 'Cross-site request refused' });
    const s = unseal<Session>(sessionKey, SESSION, readChunked(SESSION, cookies));
    const setCookies = [...clearChunked(SESSION, cookies, secure), serializeCookie(LOGIN, '', { secure, maxAge: 0 })];
    const end = await provider().then(c => c.serverMetadata().end_session_endpoint, () => undefined);
    if (!end) return redirect(res, '/', setCookies, 303);
    const u = new URL(end);
    u.searchParams.set('client_id', cfg.oidc.clientId);
    u.searchParams.set('post_logout_redirect_uri', `${cfg.publicUrl}/`);
    if (s?.it) u.searchParams.set('id_token_hint', s.it);
    if (s) log(`signed out: ${s.name} (${s.sub})`);
    redirect(res, u.href, setCookies, 303);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', cfg.publicUrl);
    const p = url.pathname;
    const cookies = parseCookies(req.headers.cookie);
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (p === '/healthz') return send(res, 200, 'text/plain', 'ok\n');
    if (p.startsWith('/auth/')) {
      if (p === '/auth/login' && get) return login(req, res, url);
      if (p === '/auth/callback' && get) return callback(req, res, url, cookies);
      if (p === '/auth/session' && get) return sessionInfo(req, res, url, cookies);
      if (p === '/auth/logout' && req.method === 'POST') return logout(req, res, cookies);
      return json(res, 404, { error: 'not_found', message: 'Not found' });
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    return serveStatic(req, res, p);
  }

  return (req, res) => {
    const started = now();
    res.on('finish', () => {
      // Path only: query strings on /auth/callback carry authorization codes.
      const path = (req.url ?? '/').split('?')[0];
      if (path !== '/healthz') log(`${req.method} ${path} ${res.statusCode} ${now() - started}ms`);
    });
    route(req, res).catch(e => {
      log(`error: ${(e as Error).stack ?? e}`);
      if (!res.headersSent) json(res, 500, { error: 'internal_error', message: 'Internal error' });
      else res.destroy();
    });
  };
}
