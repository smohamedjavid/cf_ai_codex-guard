# Engineering Codex (example)

This is a sample standards document for a large TypeScript monorepo with packages under `packages/`. It mixes rules a machine can check with advice it can't, on purpose: the compiler should turn the first kind into rules and leave the second kind alone.

## Release hygiene

Every change to a package's source code ships with a changeset in `.changeset/`. Release notes are written for users, not for the team. We cut releases from main only.

## Tests

Never commit a focused test such as `it.only` or `describe.only`. Flaky tests get a tracking issue, not a retry loop. A new public API ships with at least one test.

## Logging and output

Package source uses the shared logger, never `console.log` directly. Log messages are sentences that tell the user what to do next.

## Secrets

Never commit credentials: no private keys, access tokens or API keys in code, fixtures or tests. Secrets come from the environment or the secret store.

## Error handling

Errors are never silently swallowed: a catch block must log, rethrow or return the error. User-facing errors explain what went wrong and how to fix it.

## Type safety

New code does not use `as any` to silence the type checker. Prefer `unknown` and narrow it.

## Reviewability

Keep pull requests reviewable: a single PR changes no more than 60 files, lockfiles and generated fixtures excluded. Large refactors are split into a sequence of PRs.

## Work in progress

A TODO comment names the issue that tracks it. We review the oldest open issues every quarter.
