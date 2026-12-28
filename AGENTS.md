# AGENTS.md

Instructions for coding agents working in this repository.

## Project

pkg.pr.new publishes npm-compatible preview packages from GitHub Actions. A workflow runs `pkg-pr-new publish`; consumers install from URLs such as `https://pkg.pr.new/owner/repo/pkg@sha` without publishing to npm. The GitHub App posts PR comments and check runs. The hosted app is Nuxt/Nitro on Cloudflare Pages, with tarballs stored in R2.

This is a pnpm workspace. Use `pnpm`, not npm or yarn. The package manager is pinned in `package.json` (`pnpm@12.12.0`). Enable Corepack if `pnpm` is missing.

## Layout

| Path                | Role                                                                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/app`      | Nuxt UI + Nitro server. Package name: `app`.                                                                                              |
| `packages/cli`      | Published CLI `pkg-pr-new`. Package name: `pkg-pr-new`. Bin loads `packages/cli/dist/index.js`.                                           |
| `packages/utils`    | Shared `@pkg-pr-new/utils` (TypeScript source, no build).                                                                                 |
| `playgrounds/`      | Dogfood packages used by e2e and CI publish. `private-playground` is private and must be skipped.                                         |
| `templates/`        | StackBlitz template fixtures for `--template`.                                                                                            |
| `script/release.ts` | CLI version bump / tag helper (`pnpm release`).                                                                                           |
| `.whitelist`        | Repos allowed larger payloads and multipart uploads. Runtime reads `main/.whitelist` from GitHub, so local edits do nothing until merged. |

Filter with the package names above: `pnpm --filter=app`, `pnpm --filter=pkg-pr-new`.

## Commands

```sh
pnpm install
pnpm --filter=app run dev          # local Nuxt app
pnpm --filter=pkg-pr-new run dev   # CLI watch build
pnpm build                         # app + CLI
pnpm --filter=pkg-pr-new run build
pnpm test                          # app e2e only
pnpm test:unit                     # vitest across packages/* (includes e2e)
pnpm exec vitest run packages/cli/catalog.test.ts packages/utils/index.test.ts
pnpm run lint:js
pnpm run lint:format
pnpm --filter=app run typecheck
```

`pnpm install` runs the app `postinstall`, which writes `packages/app/.dev.vars` via `packages/app/script/generate-dev-vars.ts`. Do not commit `.dev.vars`.

`pnpm lint` rewrites files with Prettier (`lint:fix`) before checking. Prefer `lint:js` and `lint:format` when you only need to verify.

`pnpm run lint:types` is non-blocking in CI.

The CLI binary needs a prior `pnpm --filter=pkg-pr-new run build`. Default tsup `API_URL` is `https://localhost:3000`. Production CLI builds use `pnpm --filter=pkg-pr-new run build:publish`.

## Testing

`pnpm test` runs `packages/app/e2e.test.ts` only. That suite:

1. Starts a GitHub API simulator on port `3300`
2. Builds the app with `TEST=true` and `NITRO_GH_BASE_URL=http://localhost:3300`
3. Serves `packages/app/dist/_worker.js` with Wrangler
4. Rebuilds the CLI against the worker URL
5. Publishes playgrounds and templates

Expect several minutes. Port `3300` must be free.

Unit tests live in `packages/cli/catalog.test.ts` and `packages/utils/index.test.ts`. `pnpm test:unit` also discovers `packages/app/e2e.test.ts`. For a fast unit-only run, use the two file paths in the commands block.

After CLI, publish, webhook, tarball URL, or catalog changes, run `pnpm test`. After utils/catalog-only changes, the matching unit file is enough, then still run `pnpm test` if publish behavior changed.

CI checks: `.github/workflows/test.yml` (`pnpm test`), `.github/workflows/lint-check.yml` (`lint:js`, `lint:format`).

## Runtime flow

1. GitHub sends `pull_request` and `workflow_run` events to `POST /webhook`.
2. The app stores a one-shot workflow slot in R2, keyed by `ohash({ owner, repo, run, attempt, actor })`.
3. The CLI requires `GITHUB_ACTIONS=true` or `TEST`. It calls `POST /check`, packs packages, then `POST /publish`.
4. Payloads over ~99MB use `/multipart/*`. Multipart and the 120MB cap bypass require `.whitelist`.
5. `packages/app/server/middleware/tarball-resolver.ts` serves `GET`/`HEAD` URLs like `/owner/repo/pkg@ref` and compact `/pkg@sha`.
6. Commit previews are immutable: republishing the same package + SHA returns 409.

`sb-sha` overrides are rejected for `pull_request` workflows. Compact URLs resolve the npm `repository` field and are case-sensitive. Ambiguous compact hash prefixes return 409.

Local `pkg-pr-new publish` is blocked unless `TEST` is set. The product is meant to run in GitHub Actions.

## Where to edit

- CLI publish, packing, templates, flags: `packages/cli/index.ts`
- pnpm catalog resolution for templates: `packages/cli/catalog.ts`
- Shared URL/hash/whitelist helpers: `packages/utils/index.ts`
- Webhook slot + PR mapping: `packages/app/server/routes/webhook.post.ts`
- Publish auth, immutability, comments, checks: `packages/app/server/routes/publish.post.ts`
- Install URL parsing: `packages/app/server/middleware/tarball-resolver.ts`
- R2 bindings: `packages/app/wrangler.toml`, `packages/app/server/utils/bucket.ts`
- GitHub App client: `packages/app/server/utils/octokit.ts`
- UI: `packages/app/app/`
- User-facing CLI docs: `README.md`

Nitro file-based routes live under `packages/app/server/`. Nuxt uses `future.compatibilityVersion: 4`, so UI files live under `packages/app/app/`.

## Environment

Local/server secrets use the `NITRO_` prefix (`packages/app/nuxt.config.ts` sets `runtimeConfig.nitro.envPrefix`). Authoritative local file: `packages/app/.dev.vars`.

`packages/app/.env.example` still lists `NUXT_*` names. Treat those as stale; do not switch the app to `NUXT_*`.

Important keys: `NITRO_APP_ID`, `NITRO_PRIVATE_KEY`, `NITRO_WEBHOOK_SECRET`, `NITRO_GH_BASE_URL`, `NITRO_TEST`, `NITRO_GITHUB_TOKEN`. When `NITRO_TEST` is set, webhook signature verification is skipped.

Never commit `.env*`, `.dev.vars`, private keys, or tokens. Report vulnerabilities via `SECURITY.md`.

## Conventions

- TypeScript ESM (`"type": "module"`). Vue SFCs in the app.
- Match existing style. Root Prettier config is `{}`. Indent 2 spaces, LF.
- CI lint uses root `eslint.config.js`. The app also has `packages/app/eslint.config.mjs` for Nuxt; PR CI does not run that script.
- Keep `unicorn/no-process-exit` in mind; the CLI disables it at the top of `index.ts`.
- Commit messages in this repo use Conventional Commits: `feat:`, `fix(cli):`, `fix(app):`, `chore:`, `ci:`, `release: vX.Y.Z`.
- CLI user-facing flags and workflow examples belong in `README.md` when behavior changes.

## Do not edit unless the task requires it

- Generated output: `dist/`, `.nuxt/`, `.output/`, `.wrangler/`, `.cache/`
- `pnpm-lock.yaml`, unless dependencies or patches change
- `patches/` and `pnpm-workspace.yaml` `patchedDependencies` / `overrides`
- `.whitelist`, unless onboarding a repo for larger uploads
- GitHub Action SHAs and the pinned Wrangler version in `.github/workflows/ci.yml`
- `packages/cli/bin/cli.js` (committed shim, not tsup output)
- Empty root `wrangler.toml`; real Cloudflare config is `packages/app/wrangler.toml`

`packages/app/server/api/repo/index.get.ts` returns `releaseCount: 0` on purpose. Do not restore the full R2 scan unless asked.

## Consumer CLI notes that affect this repo

- Publish all workspace packages in one `pkg-pr-new publish` invocation.
- `--pnpm` is required when a consumer repo uses pnpm `catalog:` dependencies.
- Do not mix source directories and prebuilt `.tgz` inputs.
- `--previewVersion` works only with source directories.
- In CI, run the lockfile binary (`pnpm exec pkg-pr-new`), not `npx` / `dlx`.
