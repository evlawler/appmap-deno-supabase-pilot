> This page describes the first pilot. The current files and options are in the
> README at the top of the repository.

# Deno AppMap recording (pilot)

Closes the gap flagged in `docs/NOTES_FOR_APPMAP_TEAM.md`: appmap-node covers
the vitest/Node side of this repo, but never the Deno edge-function handlers
themselves, where runtime-critical code actually lives.

`appmap.ts` + `recorder/` are vendored (dependency-free, no `node:*` imports)
from https://github.com/evlawler/funwithappmapreact — the recorder core plus
a Deno session driver. `recorder/` intentionally omits that project's
`vitePlugin.ts`, `vitest.ts`, `testRecording.ts`, and `transform.ts`, which
pull in `node:fs`/`vite`/`vitest`/`@babel/core` and aren't needed at Deno
runtime.

## What's here

- `recorder/` — the recorder core (`Recording`, `startRecording`,
  `autoInstrument`, etc.), copied from that repo's `recorder/src/`.
- `appmap.ts` — `withAppMap(handler, opts)`, the per-request Deno.serve
  wrapper. Records only requests carrying a `traceparent` header (so
  production traffic is silent by default), one file per request under
  `APPMAP_DIR` (default `tmp/appmap/requests`, gitignored) or POSTed to
  `APPMAP_COLLECTOR` if the edge runtime doesn't allow file writes.

## Instrumenting a function

1. Extract the `Deno.serve(...)` handler into a named top-level function —
   an inline arrow passed straight to `Deno.serve` is invisible to the
   transform (it only wraps top-level function/const declarations, see
   `recorder/src/transform.ts` in the source repo).
2. Run the transform (from the repo root, once `evlawler/funwithappmapreact`
   is available locally or mirrored — see the note below):
   ```sh
   node --experimental-strip-types <funwithappmapreact>/recorder/bin/transform-file.ts \
     supabase/functions/<fn>/index.ts supabase/functions/<fn>/index.ts \
     --runtime ../_shared/appmap/appmap.ts
   ```
3. Change the entry point: `Deno.serve(withAppMap(handleTheThing, { app: '<fn>' }))`.

## Local testing gotcha

`deno run` at this repo's root auto-detects the top-level `package.json` and
switches `npm:` specifier resolution to expect a local `node_modules/`
directory, which doesn't exist here — pass `--node-modules-dir=none` to make
it resolve `npm:` imports from Deno's global cache instead:

```sh
deno run -A --unstable-sloppy-imports --node-modules-dir=none supabase/functions/<fn>/index.ts
```

This is a local-CLI-only wrinkle; Supabase's own edge runtime already serves
these functions' `npm:` imports today and is unaffected.

## Pilot status

`waitlist-submit` is instrumented as the first pilot (chosen for being
public, self-contained, and not touching brand/security-critical logic).
Verified locally: a stamped request through the honeypot branch produces a
trace showing `handleWaitlistRequest` → `getClientIp` → `json`, and an
unstamped request produces no file. Not yet promoted to a committed gold
trace — the project's own policy is to sanitize captured values first (see
`.claude/skills/appmap-gold-traces/SKILL.md`), and this batch of Deno traces
hasn't gone through that pipeline yet.
