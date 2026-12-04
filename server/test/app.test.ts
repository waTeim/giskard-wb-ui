import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp, safeReturnTo, tokenAudience } from '../app.js';
import type { ServerConfig } from '../config.js';
import { CHUNK_SIZE, deriveKey, parseCookies, readChunked, seal, unseal, writeChunked } from '../session.js';

const CLIENT_ID = 'giskard-ui';
const CLIENT_SECRET = 'top-secret';
const AUDIENCE = 'giskard-api';

const listen = (s: Server) => new Promise<number>(r => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const body = (req: IncomingMessage) => new Promise<string>(r => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => r(b)); });
const b64url = (b: Buffer) => b.toString('base64url');
const jwt = (payload: object) => `${b64url(Buffer.from('{"alg":"none"}'))}.${b64url(Buffer.from(JSON.stringify(payload)))}.sig`;

/** A minimal OIDC provider: discovery, JWKS, and a token endpoint checking the client secret and PKCE. */
async function mockProvider() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, { challenge: string; nonce: string; redirectUri: string }>();
  const refreshTokens = new Set<string>();
  const state = { n: 0, audience: [AUDIENCE, 'account'] as string[], expiresIn: 300, tokenRequests: [] as URLSearchParams[] };
  let issuer = '';

  async function tokens(nonce?: string) {
    const n = ++state.n;
    // Long and distinctive, so the "not in plain text" check cannot match encrypted cookie text by chance.
    const rt = `refresh-token-plaintext-${n}`;
    refreshTokens.add(rt);
    const idToken = await new SignJWT({ preferred_username: 'alice', ...(nonce ? { nonce } : {}) })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer).setAudience(CLIENT_ID).setSubject('user-1').setIssuedAt().setExpirationTime('5m')
      .sign(privateKey);
    return {
      access_token: jwt({ aud: state.audience, sub: 'user-1', n }),
      token_type: 'Bearer', expires_in: state.expiresIn, refresh_token: rt, refresh_expires_in: 1800, id_token: idToken,
    };
  }

  const server = createServer(async (req, res) => {
    const send = (status: number, b: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
    const path = new URL(req.url!, 'http://x').pathname;
    if (path === '/realms/test/.well-known/openid-configuration') {
      return send(200, {
        issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/certs`,
        end_session_endpoint: `${issuer}/logout`, response_types_supported: ['code'], subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
      });
    }
    if (path === '/realms/test/certs') return send(200, { keys: [jwk] });
    if (path === '/realms/test/token' && req.method === 'POST') {
      const p = new URLSearchParams(await body(req));
      state.tokenRequests.push(p);
      const basic = req.headers.authorization?.startsWith('Basic ')
        ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':').map(decodeURIComponent) : [];
      const [id, secret] = basic.length ? basic : [p.get('client_id'), p.get('client_secret')];
      if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return send(401, { error: 'invalid_client' });
      if (p.get('grant_type') === 'authorization_code') {
        const c = codes.get(p.get('code') ?? '');
        codes.delete(p.get('code') ?? '');
        const challenge = b64url(createHash('sha256').update(p.get('code_verifier') ?? '').digest());
        if (!c || c.challenge !== challenge || c.redirectUri !== p.get('redirect_uri')) return send(400, { error: 'invalid_grant' });
        return send(200, await tokens(c.nonce));
      }
      if (p.get('grant_type') === 'refresh_token') {
        const rt = p.get('refresh_token') ?? '';
        if (!refreshTokens.delete(rt)) return send(400, { error: 'invalid_grant' }); // rotation: single use
        return send(200, await tokens());
      }
      return send(400, { error: 'unsupported_grant_type' });
    }
    send(404, {});
  });
  const port = await listen(server);
  issuer = `http://127.0.0.1:${port}/realms/test`;

  /** What the provider does when the user signs in at the authorization URL. */
  function authorize(authUrl: URL): string {
    assert.equal(authUrl.origin + authUrl.pathname, `${issuer}/auth`);
    assert.equal(authUrl.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    const code = `code-${codes.size}-${Math.random()}`;
    codes.set(code, {
      challenge: authUrl.searchParams.get('code_challenge')!,
      nonce: authUrl.searchParams.get('nonce')!,
      redirectUri: authUrl.searchParams.get('redirect_uri')!,
    });
    return code;
  }

  return { server, get issuer() { return issuer; }, state, authorize, refreshTokens };
}

/** A browser: a cookie jar and same-origin requests that do not follow redirects. */
function browser(base: string) {
  const jar = new Map<string, string>();
  async function request(path: string, init: RequestInit & { origin?: string } = {}): Promise<Omit<Response, 'json'> & { json(): Promise<any> }> {
    const headers = new Headers(init.headers);
    if (jar.size) headers.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.origin) headers.set('Origin', init.origin);
    const res = await fetch(base + path, { ...init, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      if (attrs.some(a => a.trim() === 'Max-Age=0')) jar.delete(name);
      else jar.set(name, pair.slice(i + 1));
    }
    return res;
  }
  return { jar, request };
}

describe('session cookies', () => {
  const key = deriveKey('k'.repeat(32), 'session');

  test('seal and unseal round-trip; tampering, another key or another name fail', () => {
    const v = seal(key, 'a', { hello: 'world' });
    assert.deepEqual(unseal(key, 'a', v), { hello: 'world' });
    assert.equal(unseal(key, 'b', v), null);
    assert.equal(unseal(deriveKey('x'.repeat(32), 'session'), 'a', v), null);
    const flipped = Buffer.from(v, 'base64url'); flipped[flipped.length - 1] ^= 1;
    assert.equal(unseal(key, 'a', flipped.toString('base64url')), null);
    assert.equal(unseal(key, 'a', 'garbage'), null);
  });

  test('large values are chunked, and leftover chunks are cleared', () => {
    const value = 'x'.repeat(CHUNK_SIZE * 2 + 10);
    const set = writeChunked('s', value, new Map([['s.0', ''], ['s.1', ''], ['s.2', ''], ['s.3', '']]), { secure: true, maxAge: 60 });
    assert.equal(set.length, 4);
    assert.match(set[3], /^s\.3=; .*Max-Age=0/);
    assert.match(set[0], /HttpOnly; SameSite=Lax; Secure; Max-Age=60/);
    const jar = new Map(set.slice(0, 3).map(c => { const p = c.split(';')[0]; return [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)] as [string, string]; }));
    assert.equal(readChunked('s', jar), value);
  });

  test('cookie header parsing', () => {
    assert.deepEqual([...parseCookies('a=1; b=x=y;c=')], [['a', '1'], ['b', 'x=y'], ['c', '']]);
  });
});

describe('helpers', () => {
  test('safeReturnTo keeps same-origin paths only', () => {
    assert.equal(safeReturnTo('/runs/1?x=1#y'), '/runs/1?x=1#y');
    for (const bad of [null, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/auth/logout', '/a\nb']) {
      assert.equal(safeReturnTo(bad), '/', String(bad));
    }
  });

  test('tokenAudience reads aud as a list', () => {
    assert.deepEqual(tokenAudience(jwt({ aud: 'a' })), ['a']);
    assert.deepEqual(tokenAudience(jwt({ aud: ['a', 'b'] })), ['a', 'b']);
    assert.equal(tokenAudience('opaque'), null);
  });
});

describe('server', () => {
  let idp: Awaited<ReturnType<typeof mockProvider>>;
  let app: Server;
  let base: string;
  let clock = Date.now();
  const logs: string[] = [];

  before(async () => {
    idp = await mockProvider();
    const dir = mkdtempSync(join(tmpdir(), 'gw-static-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'app-1234.js'), `console.log(${JSON.stringify('x'.repeat(4000))});`);
    app = createServer();
    const port = await listen(app);
    base = `http://127.0.0.1:${port}`;
    const cfg: ServerConfig = {
      publicUrl: base,
      apiBaseUrl: 'https://giskard-api.example.com',
      oidc: { issuer: idp.issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, scope: 'openid profile', audience: AUDIENCE },
      sessionSecret: 's'.repeat(32),
      sessionMaxAgeSeconds: 3600,
      refreshSkewSeconds: 60,
      staticDir: dir,
      port,
    };
    app.on('request', createApp(cfg, { now: () => clock, log: m => logs.push(m) }));
  });
  after(() => { app.close(); idp.server.close(); });

  async function signIn(b: ReturnType<typeof browser>, returnTo = '/runs/42') {
    const start = await b.request(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    assert.equal(start.status, 302);
    const authUrl = new URL(start.headers.get('location')!);
    assert.equal(authUrl.searchParams.get('redirect_uri'), `${base}/auth/callback`);
    const code = idp.authorize(authUrl);
    return b.request(`/auth/callback?code=${encodeURIComponent(code)}&state=${authUrl.searchParams.get('state')}`);
  }

  test('static: SPA fallback, cached assets, 404 for missing assets, no traversal', async () => {
    const b = browser(base);
    for (const p of ['/', '/runs/abc', '/configs/new']) {
      const r = await b.request(p);
      assert.equal(r.status, 200, p);
      assert.match(await r.text(), /id="root"/);
      assert.equal(r.headers.get('cache-control'), 'no-cache');
    }
    const asset = await b.request('/assets/app-1234.js', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('cache-control')!, /immutable/);
    assert.match(asset.headers.get('content-type')!, /javascript/);
    assert.equal((await b.request('/assets/missing.js')).status, 404);
    const traversal = await b.request('/..%2f..%2fetc%2fpasswd');
    assert.match(await traversal.text(), /id="root"/);
    assert.equal((await b.request('/healthz')).status, 200);
  });

  test('without a session, /auth/session is 401', async () => {
    const r = await browser(base).request('/auth/session');
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error, 'unauthenticated');
  });

  test('sign-in: code flow with the client secret and PKCE, then a session with an access token', async () => {
    const b = browser(base);
    const cb = await signIn(b);
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/runs/42');
    const tokenRequest = idp.state.tokenRequests.at(-1)!;
    assert.equal(tokenRequest.get('grant_type'), 'authorization_code');
    assert.ok(tokenRequest.get('code_verifier'));
    // The secret, refresh token and ID token stay in the encrypted cookie, never in plain text.
    const cookieText = [...b.jar.values()].join(';');
    assert.ok(!cookieText.includes('refresh-token-plaintext') && !cookieText.includes(CLIENT_SECRET));
    for (const name of b.jar.keys()) assert.match(name, /^gw_session\.\d$/);

    const r = await b.request('/auth/session');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const s = await r.json();
    assert.deepEqual(s.user, { name: 'alice', sub: 'user-1' });
    assert.deepEqual(tokenAudience(s.accessToken), [AUDIENCE, 'account']);
    assert.equal(s.apiBaseUrl, 'https://giskard-api.example.com');
    assert.ok(Date.parse(s.signedInAt) <= Date.parse(s.expiresAt));
    assert.equal(s.refreshToken, undefined);
  });

  test('the access token is refreshed near expiry, and with ?refresh=1', async () => {
    const b = browser(base);
    await signIn(b);
    const first = (await (await b.request('/auth/session')).json()).accessToken;
    assert.equal((await (await b.request('/auth/session')).json()).accessToken, first, 'still fresh: same token');

    clock += 250_000; // 50 s left on a 300 s token, inside the 60 s skew
    const second = (await (await b.request('/auth/session')).json()).accessToken;
    assert.notEqual(second, first);
    assert.equal(idp.state.tokenRequests.at(-1)!.get('grant_type'), 'refresh_token');

    const forced = (await (await b.request('/auth/session?refresh=1')).json()).accessToken;
    assert.notEqual(forced, second);
  });

  test('concurrent refreshes share one token request (refresh tokens are single-use)', async () => {
    const b = browser(base);
    await signIn(b);
    clock += 280_000;
    const before = idp.state.tokenRequests.length;
    const results = await Promise.all([1, 2, 3].map(() => b.request('/auth/session')));
    assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
    assert.equal(idp.state.tokenRequests.length - before, 1);
  });

  test('a refused refresh token ends the session', async () => {
    const b = browser(base);
    await signIn(b);
    idp.refreshTokens.clear(); // revoked at the provider
    clock += 280_000;
    const r = await b.request('/auth/session');
    assert.equal(r.status, 401);
    assert.equal(b.jar.size, 0, 'session cookies cleared');
  });

  test('tokens without the API audience are rejected with an explanation', async () => {
    idp.state.audience = ['account'];
    try {
      const r = await signIn(browser(base));
      assert.equal(r.status, 502);
      assert.match(await r.text(), /Audience mapper for &#34;giskard-api&#34;/);
    } finally {
      idp.state.audience = [AUDIENCE, 'account'];
    }
  });

  test('callback: wrong state, missing login cookie and provider errors fail without a session', async () => {
    const b = browser(base);
    const start = await b.request('/auth/login');
    const code = idp.authorize(new URL(start.headers.get('location')!));
    const wrong = await b.request(`/auth/callback?code=${code}&state=forged`);
    assert.equal(wrong.status, 400);
    assert.ok(![...b.jar.keys()].some(k => k.startsWith('gw_session')));

    assert.equal((await browser(base).request('/auth/callback?code=x&state=y')).status, 400);
    const denied = await browser(base).request('/auth/callback?error=access_denied&error_description=No%20%3Cb%3E');
    assert.equal(denied.status, 400);
    assert.match(await denied.text(), /No &#60;b&#62;/);
  });

  test('cross-site requests to /auth/session and /auth/logout are refused', async () => {
    const b = browser(base);
    await signIn(b);
    assert.equal((await b.request('/auth/session', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await b.request('/auth/logout', { method: 'POST', origin: 'https://evil.example' })).status, 403);
    assert.equal((await b.request('/auth/session')).status, 200, 'session untouched');
  });

  test('sign-out clears the session and redirects to the provider with an id_token_hint', async () => {
    const b = browser(base);
    await signIn(b);
    assert.equal((await b.request('/auth/logout')).status, 404, 'GET is not sign-out');
    const r = await b.request('/auth/logout', { method: 'POST', origin: base });
    assert.equal(r.status, 303);
    const to = new URL(r.headers.get('location')!);
    assert.equal(to.href.split('?')[0], `${idp.issuer}/logout`);
    assert.equal(to.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(to.searchParams.get('post_logout_redirect_uri'), `${base}/`);
    assert.ok(to.searchParams.get('id_token_hint'));
    assert.equal(b.jar.size, 0);
    assert.equal((await b.request('/auth/session')).status, 401);
  });

  test('the session ends at its maximum age', async () => {
    const b = browser(base);
    await signIn(b);
    clock += 3601_000;
    assert.equal((await b.request('/auth/session')).status, 401);
  });

  test('logs never contain authorization codes', () => {
    assert.ok(logs.some(l => l.startsWith('GET /auth/callback ')));
    assert.ok(!logs.some(l => l.includes('code=')));
  });
});
