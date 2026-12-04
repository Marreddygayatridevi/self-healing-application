# Self-Healing Application

Frontend prototype and backend-ready monorepo for the approval-first GitHub App workflow.

## Workspace layout

- `apps/frontend` — React/Vite dashboard and onboarding UI.
- `apps/backend` — future API, Google auth, GitHub App callback, and webhook receiver.
- `apps/worker` — durable, isolated repository analysis worker.
- `packages/shared` — shared contracts and domain types.
- `packages/github` — GitHub App authentication and webhook boundary.
- `packages/database` — shared persistence boundary.
- `packages/agent-core` — analysis workflow contracts and stages.
- `infra` — future local PostgreSQL, Redis, and runner configuration.

## Commands

```bash
pnpm install
pnpm dev
pnpm dev:backend
pnpm dev:worker
pnpm build
pnpm -r typecheck
```

Run `pnpm dev` and `pnpm dev:backend` in separate terminals for local GitHub App setup.

## GitHub App development flow

The backend runs at `http://localhost:3001`. Google OAuth creates a signed
Bearer token that the frontend stores under the app-specific
`rebound_access_token` key, then the user can install the GitHub App. The
backend saves that user's installation, fetches the repositories GitHub
permitted, and saves the user's monitoring selection.

For local Google sign-in, create a Google OAuth **Web application** client and
add `http://localhost:3001/api/auth/google/callback` as its authorised redirect
URI. Copy the client ID and secret into `apps/backend/.env` using the names in
`apps/backend/.env.example`.

## GitHub webhooks

The backend receives GitHub App events at `POST /api/github/webhooks`. It
validates the `X-Hub-Signature-256` signature against `GITHUB_WEBHOOK_SECRET`,
deduplicates each `X-GitHub-Delivery` in PostgreSQL, records an audit event,
and creates a queued analysis only when the repository is monitored and the
corresponding trigger is enabled:

- `push` on the repository's default branch
- `pull_request` for opened, reopened, synchronized, or ready-for-review PRs
- failed `workflow_run` events

For local testing, GitHub needs a publicly reachable HTTPS URL. Start an HTTPS
tunnel to port `3001`, then configure its `/api/github/webhooks` URL and the
same secret in the GitHub App's Webhook settings. The local application never
accepts an unsigned webhook delivery.

## Dashboard data

The dashboard, activity timeline, repository health, findings, and approval
decisions are read from PostgreSQL through authenticated backend APIs. A new
workspace therefore shows real connected repositories and an honest empty
findings state until the worker completes an `AnalysisRun` and saves a finding.
The manual **Run sync** action creates a durable `manual.sync` analysis run.

## Worker V1: isolated verification

Start the worker with `pnpm dev:worker`. It uses the same server-only GitHub
App and database environment as the backend. The worker atomically claims a
manual sync request, creates a short-lived installation token scoped to that
repository, clones the requested commit into a temporary directory, and runs
the supported checks in a short-lived Docker container.

V1 supports Node.js projects automatically: `package-lock.json` selects npm,
`pnpm-lock.yaml` selects pnpm, and `yarn.lock` selects Yarn. A missing lock file
falls back to the package manager declared in `package.json`, or npm when none
is declared. The worker performs a bounded search for `package.json` files in
the repository and common monorepo directories, while excluding dependency and
build folders. Workspace roots are skipped when their child packages are found,
so checks are not run twice.

For every detected project, the worker runs only available `lint`, `typecheck`,
`test`, and `build` scripts. Dependency preparation runs with lifecycle scripts
disabled (`npm ci` is used when an npm lock file is present); checks then run in
a separate container with no network access, dropped Linux capabilities, a
read-only root filesystem, resource limits, and a temporary workspace. GitHub,
database, and future LLM credentials remain in the worker and are never passed
to the container. Command output is stored as `AnalysisExecution` records and a
structured per-project result is recorded in the analysis audit event. The
worker always removes its local checkout after the run.

For this pilot, the worker accepts **manual syncs only**. Webhook deliveries
continue to be persisted and queued by the backend, but they will not execute
repository code until the manual path is validated. In production, the
dependency preparation step uses a local Docker proxy attached to an
internal-only Docker network. It permits only `registry.npmjs.org`; repository
checks still run with no network access. A short DNS/HTTPS/npm preflight fails
with `DEPENDENCY_NETWORK_UNAVAILABLE` instead of spending the full job timeout
on a package installation. Production should replace this local proxy with an
approved package-registry egress route or internal package mirror.
