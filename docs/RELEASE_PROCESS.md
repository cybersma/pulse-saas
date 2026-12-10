# CyberSMA Pulse release process

GitHub is the release source of truth. Production must never be deployed from
an uncommitted local working tree.

## Normal flow

1. Develop and test locally.
2. Commit the change and push it to the CyberSMA Pulse repository.
3. Open a pull request and wait for `ci.yml` to pass.
4. Merge to `main`.
5. Create a release tag such as `v0.2.0`, or run the production workflow with
   `workflow_dispatch` after review.
6. GitHub Actions checks out that exact commit, installs the lockfile, runs
   typecheck/tests/build, applies D1 migrations, deploys the Worker and checks
   `/api/health`.

The production workflow uses only the scoped `CLOUDFLARE_API_TOKEN` GitHub
Environment secret. It does not copy `.env`, local sessions, database files or
other credentials into the build.

## Local deploys

Local `wrangler deploy` is for development or emergency recovery only. It is
not a release and must not be used as the normal production path. A production
deployment is considered valid only when its source commit is visible in the
GitHub Actions run that deployed it.

## Repository requirement

The canonical repository is:

```text
https://github.com/cybersma/pulse-saas
```

All CyberSMA SaaS repositories belong under the `cybersma` GitHub workspace.
The repository remote must point to `cybersma/pulse-saas`, not the upstream Blip
repository. Before enabling production Actions, configure the production
Environment approval rule and add the scoped Cloudflare token to that
repository's Environment secrets.
