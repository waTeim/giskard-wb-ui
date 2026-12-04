# TODO

## Keep a half-filled run form across re-sign-in

`docs/ui_auth.md` §3 asks the UI not to throw away unsaved form input when the session ends. Today,
when the session can't be renewed, `src/api.ts` calls `signIn()`, which navigates to
`/auth/login?returnTo=…`, and everything typed into the run form (`src/pages/RunForm.tsx`) is lost.

- Before `signIn()` navigates away, save the run form's state to `sessionStorage`. Key it by route:
  `/runs/new`, or `/runs/:id/edit` with the draft id.
- On mount, if a saved draft exists for this route, restore it and show a notice ("Restored your
  unsaved changes") with a way to discard them.
- Clear the saved draft when the form is saved, submitted or discarded. Drop drafts older than about
  an hour.
- When editing a draft, keep the existing concurrent-edit check: compare the restored state against
  the server's current version, and warn if another client changed it in the meantime.
- Store only form state. It holds no tokens, but inline config layers can be up to 256 KB, so
  handle `sessionStorage` quota errors without failing the redirect.
- The saved config editor (`ConfigPage` in `src/pages/Configs.tsx`) could use the same mechanism.
