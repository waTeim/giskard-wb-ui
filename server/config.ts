import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

export interface ServerConfig {
  /** Origin this UI is served from, e.g. https://giskard.example.com (no path, no trailing slash). */
  publicUrl: string;
  /** Public API origin the browser calls with the access token. */
  apiBaseUrl: string;
  oidc: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    scope: string;
    /** Required `aud` value in access tokens (the API's audience). Empty: not checked. */
    audience: string;
  };
  /** Keys the session cookies are encrypted with (HKDF input). */
  sessionSecret: string;
  /** Upper bound on a session, from sign-in. The identity provider's refresh expiry can end it sooner. */
  sessionMaxAgeSeconds: number;
  /** Refresh the access token when it expires within this many seconds. */
  refreshSkewSeconds: number;
  staticDir: string;
  port: number;
}

type Env = Record<string, string | undefined>;

const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v).trim());

function origin(name: string, value: string, errors: string[]): string {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('not http(s)');
    return u.href.replace(/\/+$/, '');
  } catch {
    errors.push(`${name} is not a valid http(s) URL: ${JSON.stringify(value)}`);
    return value;
  }
}

/**
 * Read the YAML config file (CONFIG_FILE, default /etc/giskard-ui/config.yaml), then apply
 * environment overrides. Secrets come only from the environment.
 */
export function loadConfig(env: Env = process.env): ServerConfig {
  const file = env.CONFIG_FILE || '/etc/giskard-ui/config.yaml';
  let raw: Record<string, any> = {};
  try {
    raw = (parse(readFileSync(file, 'utf8')) as Record<string, any>) ?? {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`${file}: ${(e as Error).message}`);
  }
  const o = raw.oidc ?? {};
  const errors: string[] = [];

  // PUBLIC_URL overrides the file; PUBLIC_URL_DEFAULT (set by the Helm chart from the Ingress host) does not.
  const publicUrl = str(env.PUBLIC_URL || raw.publicUrl || env.PUBLIC_URL_DEFAULT);
  const apiBaseUrl = str(env.API_BASE_URL || raw.apiBaseUrl);
  const issuer = str(env.OIDC_ISSUER || o.issuer);
  const clientId = str(env.OIDC_CLIENT_ID || o.clientId);
  const clientSecret = str(env.OIDC_CLIENT_SECRET);
  const sessionSecret = str(env.SESSION_SECRET);

  for (const [k, v] of Object.entries({ publicUrl, apiBaseUrl, 'oidc.issuer': issuer, 'oidc.clientId': clientId, OIDC_CLIENT_SECRET: clientSecret })) {
    if (!v) errors.push(`${k} is required`);
  }
  const cfg: ServerConfig = {
    publicUrl: publicUrl && origin('publicUrl', publicUrl, errors),
    apiBaseUrl: apiBaseUrl && origin('apiBaseUrl', apiBaseUrl, errors),
    oidc: {
      issuer: issuer && origin('oidc.issuer', issuer, errors),
      clientId,
      clientSecret,
      scope: str(env.OIDC_SCOPE || o.scope) || 'openid profile',
      audience: str(env.OIDC_AUDIENCE || o.audience),
    },
    // Without SESSION_SECRET the cookie key is derived from the client secret, so rotating
    // the client secret signs everyone out.
    sessionSecret: sessionSecret || clientSecret,
    sessionMaxAgeSeconds: Number(raw.session?.maxAgeSeconds ?? 12 * 3600),
    refreshSkewSeconds: Number(raw.session?.refreshSkewSeconds ?? 60),
    staticDir: env.STATIC_DIR || 'dist',
    port: Number(env.PORT || 8080),
  };
  if (publicUrl && !errors.length && new URL(cfg.publicUrl).pathname !== '/') errors.push('publicUrl must be an origin without a path');
  if (sessionSecret && sessionSecret.length < 32) errors.push('SESSION_SECRET must be at least 32 characters');
  if (!(cfg.sessionMaxAgeSeconds > 0)) errors.push('session.maxAgeSeconds must be a positive number');
  if (errors.length) throw new Error(`Invalid configuration (${file}):\n  - ${errors.join('\n  - ')}`);
  return cfg;
}
