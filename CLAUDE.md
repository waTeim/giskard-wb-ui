# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A control panel for the **giskard-wb-api** training-run API, in two parts:
- `src/`: a React + TypeScript + Vite single-page app. TanStack Query does the data fetching, React Router the routing, and CodeMirror the JSON/YAML editing.
- `server/`: a dependency-light Node server (`node:http`, `openid-client`, `yaml`). It serves the built SPA and is the **confidential OIDC client**.

See README.md for deployment, server requirements and user-facing behavior.

## Commands

```
make dev          # server (:8080, PUBLIC_URL=http://localhost:5173) + Vite on :5173, which proxies /auth; needs config.yaml + .env.local
make typecheck    # tsc for the SPA (tsconfig.json) and the server (tsconfig.server.json); there is no linter
make test         # npm test: compile server/ to dist-server/, then node --test dist-server/test/**/*.test.js
make build        # vite build -> dist/, tsc -> dist-server/
make image        # docker build (node:22-alpine; the build stage also runs npm test)
make run          # run the image with ./config.yaml at /etc/giskard-ui/config.yaml and secrets from .env.local
make help         # list targets
make config.mk    # site Makefile variables (REGISTRY, NAMESPACE, HOST, ...) from config.mk.example; CONFIG_MK=path picks another file

make helm-lint    # helm lint --strict + render with chart/ci/test-values.yaml; also asserts that rendering without host/config fails
make helm-template HOST=... CONFIG=config.example.yaml   # print the manifests helm-install would apply
make helm-install REGISTRY=...   # helm upgrade --install --wait into NAMESPACE (default: the kubectl context's namespace), using ./values.yaml and ./config.yaml if present
make venv         # .venv with requirements.txt (the kubernetes Python client)
make oidc-secret  # bin/create-oidc-secret.py: create/update the client Secret (CLIENT_SECRET_FILE=path or - for stdin; prompts without it)
make helm-test    # in-cluster smoke test pod (chart/templates/tests/test-serving.yaml)
```

Image tags come from `appVersion` in `chart/Chart.yaml` (plus `latest`), not from git. Bump it to release. `values.yaml.example` is the template for the git-ignored site `values.yaml`, and `helm-lint` also lints with it.

The target platform is Kubernetes. Docker is used only to build and push the image, and there is no docker-compose. To run a single test: `npm test -- --test-name-pattern='refresh'`. The tests cover only the server. They run a mock OIDC provider (`jose`-signed ID tokens, PKCE and client-secret checks, single-use refresh tokens) and drive the server like a browser with a cookie jar. The SPA has no tests, so verify it with `make typecheck`. Dependency layout: only the server's runtime packages are in `dependencies`. Everything that Vite bundles goes in `devDependencies`, and the image runs `npm prune --omit=dev`. Commit `package-lock.json`: when it is present, the image build uses `npm ci`.

## Architecture

**Auth model (backend-for-frontend, token-mediating)**: `server/app.ts` runs the authorization code flow with PKCE using the client secret (`OIDC_CLIENT_SECRET` env; there is no client secret anywhere in the SPA or the config file). The session (access, refresh and ID tokens) lives in an AES-GCM-encrypted, deflated, HttpOnly cookie (`server/session.ts`). Cookies over about 3.8 KB are split into `name.0`, `name.1`, and so on, and the names get the `__Host-` prefix on https. There is no server-side session store, so replicas are stateless. The browser calls `GET /auth/session` to get `{ user, accessToken, expiresAt, apiBaseUrl }`, and then calls the API's **public** origin directly with `Authorization: Bearer` (so the API needs CORS for the UI origin). The server does **not** proxy the API. Things to preserve when changing it:
- Refresh happens inside `/auth/session` when the access token is within `refreshSkewSeconds`, or always with `?refresh=1`. Concurrent refreshes of one refresh token are de-duplicated, and the result is kept for 10 s, because refresh tokens may be single-use.
- When `oidc.audience` is set, access tokens are checked for that `aud` at sign-in and on refresh (`AudienceError` gives an explanation that names the Keycloak mapper to add). The API does the real verification.
- `/auth/session` and `POST /auth/logout` refuse cross-site requests (`Origin` / `Sec-Fetch-Site`). Sign-out is POST only, and `returnTo` goes through `safeReturnTo`. The request log never includes query strings (they carry authorization codes).
- OIDC discovery is lazy and retried, so `/healthz` and static serving work while Keycloak is down. `/auth/login` returns 503 in that case.

`docs/ui_auth.md` is the API's contract for UI clients: what the API checks, which 401s to retry, CORS limits, and presigned links. Follow it, with one deliberate difference: it assumes a public client, while this UI uses a confidential client held by the server. Rules from it that the code relies on are to send only the access token, renew it about 60 s early in a single flight, retry a 401 once, and never loop through sign-in (`signedInRecently()` in `src/auth.ts`).

**Server config** (`server/config.ts`): YAML at `CONFIG_FILE` (default `/etc/giskard-ui/config.yaml`; see `config.example.yaml`), with environment overrides. `PUBLIC_URL` overrides the file, while `PUBLIC_URL_DEFAULT` (set by the chart from the Ingress host) only fills in a missing value. Startup fails with a list of all errors.

**Browser boot** (`src/main.tsx`, `src/auth.ts`): `initAuth()` fetches `/auth/session`. On a 401 it navigates to `/auth/login?returnTo=…` and returns `false`, and the app must not render. The access token is kept in memory only. `accessToken()` renews it 30 s before expiry, shared by concurrent callers.

**HTTP client** (`src/api.ts`): every endpoint goes through `request()`, which uses `apiBaseUrl()` from the session. On a 401 from the API it calls `/auth/session?refresh=1` once, and then redirects to sign-in, returning a never-resolving promise while the page navigates. Errors are thrown as `ApiError(status, code, message, details)`, and `status: 0` means a network error. This file also holds all API types, the run state machine (`ACTIVE` / `TERMINAL`, `isActive`; `unscheduled` is neither, and `EDITABLE` / `isEditable` = draft or unscheduled, which can be PATCHed and started, while `canDeleteRun` = editable or terminal), and `configLayers()`, which normalises the single-entry and list forms of a run config.

**Static serving** (`server/static.ts`): `/assets/*` is fingerprinted, `immutable`, and returns 404 when missing. Every other non-file path returns `index.html` with `no-cache` (client-side routes). Compressible files over 1 KB are gzipped and cached in memory.

**Queries and polling** (`src/queries.ts`): all fetching, cache keys (`keys`), polling intervals and mutations live here. Pages should not call `api` directly for reads. The design assumes **other clients change the same data at the same time**, and most of the logic follows from that:
- Global defaults: `retry: false` (errors surface with a Retry button), `staleTime: 2000`, refetch on focus. Polling pauses while the tab is hidden.
- `useAllRuns` pages through the whole list (200 per page, up to 10 pages), de-duplicates by id, and polls every 10 s while any run is active (otherwise every 30 s).
- `useRun` polls every 15 s only while the run is *not* active. `useStatusPolling` polls `/status` every 5 s while it is active, and `applyStatus` merges each result into the cached run and invalidates the run and the list when the state changes.
- 404 (`isGone`) stops polling, and the UI keeps showing deleted items read-only. In run actions, 409 or 404 means another client acted first: show a toast and refetch (`useConflictHandler`). Deleting something that is already gone counts as success.
- Starting a run locks the saved configs it uses, so call `onRunStarted(qc)` to invalidate config queries. Unlocked saved configs poll every 15 s.
- Results URLs expire, so `useResults` refetches on every mount, and every 2 s while collecting.

**Run configs** are an ordered list of up to 8 layers (inline JSON, inline YAML, MinIO object, or saved-config reference). All inline layers together are limited to 256 KB (`INLINE_LIMIT` in `src/configText.ts`, which also validates and converts JSON/YAML text). The run form (`src/pages/RunForm.tsx`, the largest file) handles layers and assets. When editing a draft it detects concurrent edits from other clients and can save the draft as a new run if it was started or deleted elsewhere.

**Extension and imports** (`docs/run_extension.md`, `docs/imports.md`, and the Imports section of `docs/frontend_brief.md`): `components/ExtendDialog.tsx` calls `GET /checkpoints` then `POST /extend` and opens the new draft in the run form (`/runs/:id/edit`). `pages/Imports.tsx` has the list, create form and detail; the run-import form reuses `LayerCard` and the layer helpers exported from `RunForm.tsx`, and has its own assets picker (a child import sends `assets` only to replace the parent's). Imports have no PATCH, so the form's **Check** creates the import and stays on the form showing the check result. A later Check either re-checks it (`POST /check`, same request body) or deletes it and creates a new one (form changed). The form navigates to the import only once it is `ready`, and deletes a not-passed attempt on unmount. Imports poll while `checking` or `transferring` (`useImport`, `useImports`); `IMPORT_BUSY` in `api.ts` lists those states. The Imports page shows a notice instead of the form when `options.stagingLocations` is empty. Runs may carry `extension`, `origin` (import), `workspace` and `publication`; the run page shows them. `docs/incremental_workspaces.md` explains `workspace` (decided at submit; `reason` says why a run is full), `publication` (`missing` means nothing was published: no clade, not extendable) and clades. The Definition tab shows them in `WorkspaceCard` and `PublicationCard`. The **Clade** tab (`components/CladeView.tsx`, `GET /clade`, the "Clades" section of the brief) appears when the run has `publication.clade`. It builds the tree from `members[].parent`. The clade record lacks each member's origin and `publication.environment` (used for drift warnings) and the not-yet-published children (shown dashed), so it takes them from `useAllRuns`. The clade is not polled: it is refetched when one of those children leaves the draft/active state. A child of an incremental run must stay incremental, keeping a 0.7.1+ trainer and the same destination. A child of a run with `publication.layout: 'archives'` (trainer 0.9.0+, indexed tar archives; also packed run imports) needs trainer 0.9.0+. `minChildTrainer()` in `api.ts` gives the minimum. The run form shows a notice when editing such a draft, and warns when the wheel's PEP 427 file name (`trainerWheelVersion`) is older. The brief documents the clade response only partly, so `CladeMember` and `Clade` in `api.ts` keep unknown fields and the view renders `environment` and `cachesUsed` generically.

**Logs** (`LogsTab` in `src/pages/RunDetail.tsx`): SkyPilot output carries ANSI color codes. `src/ansi.ts` turns them into HTML with `ansi_up` (which escapes the text; standard colors become `ansi-*-fg` classes styled in `styles.css`), and "Copy logs" copies the text with the codes stripped.

**Storage paths are never typed.** Trainer, dataset, config-object and asset fields are picked with `components/Browse.tsx` over `/api/browse`, inside the locations from `/api/options`. `useOptions` fetches options once per session.

**Styling**: plain CSS in `src/styles.css`, with oklch design tokens at the top (light, plus dark via `prefers-color-scheme`) and one color pair per run state (`--st-<state>` / `--st-<state>-bg`). Use these tokens rather than hard-coded colors. The fonts are IBM Plex Sans and Mono via @fontsource.

## Deployment (Helm chart in `chart/`)

- The chart assumes **ingress-nginx** (`ingress.className: nginx`) and **cert-manager**. The Ingress gets a `cert-manager.io/cluster-issuer` annotation (or `issuer`, depending on `ingress.tls.issuer.kind`), and its TLS Secret defaults to `<fullname>-tls`. It also sets `proxy-buffer-size` (default 16k) for the large `Set-Cookie` headers. It serves a single host, because the OIDC redirect URI and API CORS origin both depend on it.
- The client secret comes from an **existing** Secret (`secret.name` is required, the key defaults to `client-secret`, and `sessionSecretKey` is optional). The chart never creates it, and changing it needs a `rollout restart`. `bin/create-oidc-secret.py` creates it with the official `kubernetes` Python client, not kubectl. It does a server-side apply through `ApiClient.call_api`, because the generated `patch_namespaced_secret` in the pinned client cannot send `application/apply-patch+yaml`. It generates a new session secret on every run (no read of the existing Secret), and imports `kubernetes` lazily, so `--dry-run` works without it. Keep its default name and keys in sync with `chart/values.yaml` and `values.yaml.example`.
- Server config becomes a ConfigMap mounted at `/etc/giskard-ui/`. The source is `configFile` (a raw string; `make helm-install` passes `--set-file configFile=$(CONFIG)` when the file exists), otherwise the `config` map. `existingConfigMap` skips both. The `giskard-wb-ui.configYaml` helper in `_helpers.tpl` validates the required keys and fails the render if any are missing. The server reads the config once at startup, so the pod template carries a `checksum/config` annotation.
- The pods run as the node user (uid 1000) with a read-only root filesystem and an emptyDir at `/tmp`. `/healthz` is the probe endpoint. `templates/tests/test-serving.yaml` (curl) checks the SPA fallback, that `/auth/session` is 401, and that `/auth/login` redirects to the issuer with `redirect_uri=<publicUrl>/auth/callback`. Keep it in sync with the server's routes.
