## What and why

## Checklist

- [ ] `npm run check` passes in `mcp/`, and the regenerated `plugins/defold/dist/*.mjs` are committed
- [ ] Tool names or input schemas changed? Skills and evals updated to match (`npx tsx scripts/check-skills.ts`)
- [ ] Anything under `plugins/defold/` changed for users? Version bumped in `plugin.json`, `mcp/package.json`,
      `package-lock.json` and `SERVER_VERSION` (installed plugins only update when the version changes)
- [ ] Generated data regenerated and committed if its inputs changed (see CLAUDE.md)
