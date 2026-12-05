# Giskard Workbench UI

Control panel for the giskard-wb-api training-run API: a React single-page app (TypeScript, Vite,
TanStack Query, React Router, CodeMirror) and a small Node server that serves it and signs users in.

## How sign-in works

The UI server is a **confidential OIDC client**. It runs the authorization code flow with PKCE using
the client secret (from a Kubernetes Secret), and keeps the session in an encrypted, HttpOnly cookie.
The browser never sees the client secret or the refresh token. It gets only a short-lived access
token from `GET /auth/session`, and calls the API at its **public address** with it as a bearer token.
The server renews the access token with the refresh token when it is about to expire.

    browser ── /, /auth/* ──> UI server ── code + secret, refresh ──> Keycloak
       └────── Bearer <access token> ──────> API (public ingress, checks the audience)

## Server requirements

- **Keycloak:** a confidential client (`giskard-ui`) with client authentication on and the standard
  flow enabled. Valid redirect URI `<ui origin>/auth/callback`, post-logout redirect URI `<ui origin>/`.
- **Audience:** an Audience mapper (or a client scope the client requests) puts the API's audience in
  the access tokens. Set it as `oidc.audience`, and sign-in then fails with an explanation when tokens lack it.
- **API:** `server.cors_allowed_origins` lists the UI origin, because browsers call the API directly.
- **Issuer:** `oidc.issuer` is exactly the API's `oidc.issuer`, which is Keycloak's **public** URL.
  The API compares `iss` character for character, so the pods must reach Keycloak by that public
  hostname, not an internal Service name.

`docs/ui_auth.md` is the API's contract for UI clients. It describes a public client. This UI uses a
confidential one held by its server instead, which the API cannot tell apart: it sees the same
access tokens. The Keycloak client needs no Web origins entry, because browsers never call
Keycloak's token endpoint.

## Configuration

The server reads `/etc/giskard-ui/config.yaml` (`CONFIG_FILE` overrides the path). See
`config.example.yaml`. Browsers never see this file. Secrets come only from the environment:

| Setting | Meaning |
| --- | --- |
| `publicUrl` | Origin of this UI. The Helm chart defaults it from the Ingress host |
| `apiBaseUrl` | The API's public origin, handed to the browser |
| `oidc.issuer` | Keycloak realm URL, `https://<host>/realms/<realm>` |
| `oidc.clientId` | The confidential client |
| `oidc.scope` | Default `openid profile` |
| `oidc.audience` | Audience the API requires. Checked at sign-in when set |
| `session.maxAgeSeconds` | Longest sign-in, default 12 h (Keycloak's SSO limits can end it sooner) |
| `OIDC_CLIENT_SECRET` (env) | Client secret. Required |
| `SESSION_SECRET` (env) | Cookie encryption key, 32+ characters. Optional: defaults to the client secret |

Each setting can also be set by environment (`PUBLIC_URL`, `API_BASE_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`,
`OIDC_SCOPE`, `OIDC_AUDIENCE`). The server exits at startup with a list of what is missing or invalid.

## Build and run the container

    make config.yaml && $EDITOR config.yaml
    cp env.example .env.local && $EDITOR .env.local   # OIDC_CLIENT_SECRET
    make run                                           # http://localhost:8080

For this, the Keycloak client also needs the redirect URI `http://localhost:8080/auth/callback`.
`make push REGISTRY=registry.example.com/team` pushes the image, tagged with the chart `appVersion`
and `latest`. Other variables: `PORT`, `IMAGE`, `TAG`, `REGISTRY`, `CONFIG`, `ENV_FILE`. `make help`
lists every target. The image build also runs the server tests.

Makefile variables can also be kept in `config.mk` (git-ignored): `make config.mk` creates it from
`config.mk.example`, which lists them all. Command-line values (`make VAR=value`) override it, and
it overrides the environment. `CONFIG_MK=path` reads another file instead, for example one per cluster.

## Deploy to Kubernetes

The chart in `chart/` deploys the image behind **ingress-nginx**, with a TLS certificate from
**cert-manager**. Both must already be installed in the cluster, along with a ClusterIssuer
(default `letsencrypt-prod`). Create the client secret first. The chart only references it:

    make venv oidc-secret                          # prompts for the Keycloak client secret
    make values.yaml && $EDITOR values.yaml        # host, secret name, config, resources
    make push helm-install REGISTRY=registry.example.com/team
    make helm-test                                 # in-cluster checks against the release

These commands use the kubectl context's namespace, which must already exist. Set `NAMESPACE`
(on the command line or in `config.mk`) to use another; `oidc-secret`, `helm-install`, `helm-test`
and `helm-uninstall` all use it, so the Secret and the release stay together.

`make oidc-secret` runs `bin/create-oidc-secret.py`, which creates or updates the Secret
`giskard-wb-ui-oidc`. Run directly, the script also defaults to the context's namespace (`-n`
overrides it). It reads the client secret from a file (`CLIENT_SECRET_FILE=path`), from stdin
(`CLIENT_SECRET_FILE=-`), or from `--client-secret`. Without any of them, it prompts for it without
echoing. It generates a new session secret on every run. Run the script with `--help` for the
other options: `--dry-run`, `--context`, and the Secret name and keys. For example:

    pass show keycloak/giskard-ui | .venv/bin/python bin/create-oidc-secret.py -n <namespace> -

Running pods keep the old values: after updating the Secret of a running release, restart them
with `kubectl -n <namespace> rollout restart deployment -l app.kubernetes.io/name=giskard-wb-ui`.
That signs everyone out, because the session secret is new.

It uses the Kubernetes API through the official Python client (`kubernetes`, pinned in
`requirements.txt`), not kubectl: `make venv` installs it into `.venv`, which `make oidc-secret`
then uses, or run `uv run bin/create-oidc-secret.py`. It reads your kubeconfig (`$KUBECONFIG` or
`~/.kube/config`), or the service account in a pod. It applies the Secret server-side, so the
Secret carries no `last-applied-configuration` copy of the values. `--dry-run` contacts no cluster.
With `-n` it doesn't need the package either.

The image is tagged with the chart's `appVersion` (`chart/Chart.yaml`) and with `latest`, and the
release deploys the `appVersion` tag. Bump `appVersion` for each release, so the cluster pulls the
new image. `make tag` prints the tag.

`helm-install` runs `helm upgrade --install --wait` for the current kubectl context, into
`NAMESPACE` when set, otherwise into the context's namespace. The namespace must already exist. It reads `values.yaml` when it exists (see
`values.yaml.example`), and uses `./config.yaml`, when that exists, as the server config instead of
the `config:` block. `HOST=` and `ISSUER=` override the Ingress host and ClusterIssuer from the
values file. Other variables: `RELEASE`, `VALUES_FILE`, `CONFIG`, and `VALUES="-f more.yaml"`.
`make helm-template` prints the manifests without applying them, and `make helm-uninstall` removes
the release.

Without make: `helm upgrade --install giskard-wb-ui chart -n <namespace> -f values.yaml --set image.repository=...`.
Instead of the `config:` values you can pass the file (`--set-file configFile=config.yaml`), or point
`existingConfigMap` at a ConfigMap with a `config.yaml` key. The chart refuses to render without
`secret.name`, `ingress.host`, `apiBaseUrl`, `oidc.issuer` or `oidc.clientId`. A config change rolls
the pods. After rotating the Secret (or changing an `existingConfigMap`), run
`kubectl rollout restart`.

- **Pod security:** the pods run as non-root (uid 1000) with a read-only root filesystem, which meets
  the "restricted" Pod Security Standard. `/healthz` is the probe endpoint.
- **Session size:** the session cookie holds the refresh, access and ID tokens, compressed and
  encrypted, usually 3 to 6 KB split over cookies of under 4 KB each. The Ingress raises
  `proxy-buffer-size` to 16k for the `Set-Cookie` headers. If tokens are very large (many groups or
  roles in them), the browser's `Cookie` header can exceed ingress-nginx's
  `large-client-header-buffers` (8k by default) and requests fail with 400. Trim the token mappers,
  or raise that setting in the controller's ConfigMap.
- **Replicas:** they share nothing, because the session lives in the cookie. With Keycloak's "revoke
  refresh token" option on, two replicas refreshing the same session at once can sign the user out.
  Leave that option off, or run one replica.
- **`helm test`:** checks that the app is served, that `/auth/session` is 401 without a cookie, and
  that `/auth/login` redirects to the issuer with the right redirect URI. That proves the pod can
  reach Keycloak. A full sign-in needs a browser.

## Unscheduled runs

When SkyPilot can't place a queued job (e.g. no A10 in Lambda's catalog at that moment), the run
becomes **unscheduled** (amber badge, its own group in the runs list). Nothing ran, so it's neither
active nor finished. The run page shows SkyPilot's reason, a notice, and the earlier attempts with
their messages. It offers **Start again** (primary), **Edit** (e.g. another GPU type; the form then
offers **Save and start again**) and **Delete**. Starting it again keeps its parent, configs and
trainer, so it's the way to retry a fork or continuation; Duplicate would lose the parent. In the
Clade tab an unscheduled child appears dashed under its parent.

## Other clients

The UI assumes other clients (other browsers, scripts, CI) use the API at the same time:

- The runs list always polls (10 s with active runs, otherwise 30 s, plus on focus). New rows are highlighted,
  and on later pages a notice says when runs were added or removed since the page opened.
- A run's detail page polls it every 15 s when it is not active, and `/status` every 5 s when it is,
  so starts, stops and deletes from elsewhere show up. A deleted run stays visible read-only with a notice.
- `409` from an action means another client changed the state first: the page says so and refreshes.
  `404` means it was deleted. Deleting a run that is already gone counts as success.
- Editing a draft: the form polls it and warns when another client changed it
  (load their version or keep yours). It re-checks just before saving. If the draft was started or
  deleted elsewhere, your edits can be saved as a new run.

## Configs

A run's config is a list of up to 8 layers applied in order (base first, overrides last): inline JSON,
inline YAML, a MinIO object, or a saved config from the library (`/api/configs`). One layer is sent as a
plain entry, several as a list; the 256 KB limit covers all inline layers together. Optional assets
(up to 16 MinIO objects) are placed next to the configs under their file names.

Saved configs are managed under **Configs**. A config locks when the first run using it starts; locked
configs are read-only and offer **Copy to edit**. An inline layer can be saved to the library from the
run form. The UI refetches unlocked configs every 15 s, so locks and edits by other clients show up.
In the config editor, **Load from file…** (or dropping a file on the editor) replaces the value with a
local `.yaml`, `.yml` or `.json` file of up to 1 MB. JSON is converted to YAML, and YAML is kept as
written, comments included. An empty name is filled from the file name. Nothing is saved until you
press **Save config**, and **Undo** restores the previous text. Inline layers in the run form (and in
a run import) have the same **Load from file…** and drop support. A load replaces that layer's text,
and the 256 KB limit for all inline layers still applies.

## Extending runs

A finished run's page has **Extend…** (see `docs/run_extension.md`). It reads the run's checkpoints and
offers **Continue** (resume from the newest checkpoint) when there is one, and **Fork** (train on from a
chosen epoch with more moving-prototype epochs, as a new artifact) when an epoch before the freeze can
be forked. Compute is prefilled from the parent; give it a longer runtime limit. The new draft opens in
the run form for review. Extended runs show "Fork of … at epoch E (+N)" or "Continuation of …" with a
link to the parent, and a fork or continue tag in the runs list.

## Incremental workspaces and clades

Runs of `giskard_trainer` 0.7.1 or newer on a sealed base dataset, with a results location ending in
`runs/`, use an **incremental workspace** (see `docs/incremental_workspaces.md`): the trainer stages its
own verified inputs and publishes only the files it created or changed. The server decides when the run
is submitted. The run's Definition tab then shows:

- **Workspace:** the mode, and for a full workspace the reason it wasn't incremental. It also shows
  the base, results and cache store IDs (noting a legacy shared cache store), the parent run, and
  whether caches are published early.
- **Publication** (once the run has finished): published, `missing` (it published nothing, so it has
  no clade and can't be extended) or `invalid`. Then the clade and depth, the layout, the exit code,
  uploads per store, caches reused and built, cache conflicts, the lineages and the environment. The
  layout is `archives` for runs of `giskard_trainer` 0.9.0 or newer, which publish checkpoints,
  reports and logs as indexed tar archives; the clade tree tags those members **archives**.

Runs that have finished and published (`publication.clade`) have a **Clade** tab: the family tree of
runs that share one training history on one base dataset, rooted at the anchor.
- **Each member** shows its state, mode (anchor, fork with "from epoch E (+N)", continue, derived),
  and lineages (label, freeze epoch, `val_align`). It also shows an **imported** badge, a warning
  for a taxonomy status other than `pass`, and a warning when it trained in a different environment
  from the anchor (backend, torch, numpy or CUDA, e.g. a run imported from a Mac). Each member has
  **Open** and **Extend…**.
- **Children not yet published** (drafts, running, or ended without publishing) appear dashed under
  their parent. The tab refetches the clade when one of them finishes; it doesn't poll.
- **The header** shows the anchor, the base, the dataset fingerprint, the anchor's environment, and
  the caches used. A table compares every member's lineages by `val_align`.
- **A child of a full-workspace run** anchors a new clade, and the tab says so.

A child of an incremental run must stay incremental, and a child of an archived run needs
`giskard_trainer` 0.9.0 or newer (the server refuses an older one with `not_extendable`). The Extend
dialog says so. Editing such a draft shows a notice with the minimum trainer (0.7.1, or 0.9.0 for an
archived parent) and the same results destination. It warns when the destination was changed, or
when the chosen wheel's file name (`giskard_trainer-X.Y.Z-….whl`) shows an older version.

## Imports

**Imports** brings in datasets and runs built on a local machine (see `docs/imports.md`). It needs
staging locations on the server (`storage.staging_locations`); without them the page says imports are
turned off. Upload the files to a staging location (e.g. with `mc mirror`), then create an import:

- **Dataset:** a sealed base directory. Choose the staged folder and the dataset location; it becomes
  `<location>/<name>-<id8>/`.
- **Run:** either a **new clade** on a base dataset (with the trainer, configs, assets and compute it
  used), or a **child of a run** in the workbench (continue or fork, with the epoch it forked from).
  A child's trainer, configs, assets and compute come from the parent; its assets can be replaced.
  Assets are files the configs name, such as a regime map. The imported run records them, so its
  continuations inherit them. The staged run is either loose `branches/` and `runs/<name>/`
  directories or, with trainer 0.9.0+, the export of `artifact_workspace pack`. A packed run gets the
  `archives` layout, so continuing it needs trainer 0.9.0 or newer.

**Check** runs the server's check while the form stays open, and can be used as often as needed.
Under the form it lists problems, warnings, the files grouped by what happens to them, and the
lineages found. Fix the form or the staged files and check again. Imports can't be edited, so a check
after a form change replaces the previous attempt with a new import; with an unchanged form it checks
the staged files again. Once a check passes, the import's page opens. A failed attempt is deleted
when you leave the form. On the import's page, **Commit** transfers the files, with a progress bar,
and **Commit** again resumes a failed transfer. **Check again** there after changing the staged
files. **Delete** forgets the import; the staged objects stay. A completed import
links to the run or dataset it created, and an imported run shows an **Imported** badge linking back.

## Storage picker

Trainer, dataset, config-object and asset fields are chosen from the approved locations in
`/api/options` with a browser over `/api/browse` (folders, breadcrumbs, "Load more" by cursor).
Paths are never typed. GPU type and count, the results destination and the limits also come from
`/api/options`, fetched once per session.

## Local development

    make dev        # server on :8080 + Vite on http://localhost:5173; reads config.yaml and .env.local
    make typecheck  # SPA and server
    make test       # server tests against a mock identity provider (no network needed)
    make helm-lint  # lint and render the chart (no cluster needed)

`make dev` sets the server's `PUBLIC_URL` to `http://localhost:5173`, and Vite proxies `/auth/*` to
it, so the Keycloak client needs the redirect URI `http://localhost:5173/auth/callback`.

Commit the `package-lock.json` that `npm install` creates; the image build then uses `npm ci`.

## Layout

    server/app.ts      OIDC client (login, callback, session, logout) and routing
    server/session.ts  encrypted, chunked session cookies
    server/static.ts   the built SPA (cache headers, gzip, index.html fallback)
    server/config.ts   config file + environment
    server/test/       tests with a mock identity provider
    bin/create-oidc-secret.py  creates the Kubernetes Secret (client secret, new session secret)
    src/api.ts         types and HTTP client (bearer token, one renewal on 401)
    src/auth.ts        session from /auth/session; access token in memory only
    src/queries.ts     fetching and polling rules
    src/pages/         runs list, run detail (definition, logs, results), run form, configs, imports
    src/components/ExtendDialog.tsx  fork / continue a finished run
    src/components/CladeView.tsx     the Clade tab (family tree)
    src/configText.ts  JSON/YAML validation and conversion for config layers
    src/components/    badges, paths, confirmations, CodeMirror editor
    src/styles.css     theme tokens (light and dark) and component styles
