# Contributing

Bug reports, false positives from the validator, and missing Defold knowledge are all useful; please use the issue
forms. For code changes, [CLAUDE.md](CLAUDE.md) is the developer guide: layout, commands, generators and rules.

## Before you open a pull request

In `mcp/`:

```bash
npm ci
npm run check
```

`npm run check` typechecks, runs the unit tests and rebuilds the bundles in `plugins/defold/dist/`. Commit those
bundles with your source change; CI fails when they are stale. Never edit them by hand.

Changes to tool names or input schemas (`mcp/src/tools/schemas.ts`) also need the skills and evals that mention them
updated. Tests must not modify a real Defold project; copy it to a temp folder first.

## Releasing (maintainers)

Installed plugins only update when the version in `plugins/defold/.claude-plugin/plugin.json` changes.

1. Bump the version in `plugin.json`, `mcp/package.json` (`npm version <x.y.z> --no-git-tag-version` also updates
   `package-lock.json`) and `SERVER_VERSION` in `mcp/src/server.ts`. A unit test checks they agree.
2. Run `npm run check`, merge to `main`.
3. On an up-to-date `main`, tag the release with `claude plugin tag plugins/defold --push`
   (creates `defold--v<version>`).
