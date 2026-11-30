# Security policy

## Reporting a problem

Please report security problems privately through
[GitHub's private vulnerability reporting](https://github.com/Infuscy/DefoldClaude/security/advisories/new),
not in a public issue. Include the plugin version, what an attacker could do, and how to reproduce it.

## Supported versions

Only the latest released version of the `defold` plugin gets fixes. Update with `/plugin` or
`claude plugin update defold@defold-tools`.

## What is in scope

The plugin runs on your machine with your permissions. Reports are especially welcome about:

- the MCP server or hooks running commands, reading or writing files outside the Defold project or the plugin's
  cache, or following paths a project file controls;
- the connection to the local Defold editor or to debug engine services (token handling, what is exposed);
- downloads (`bob.jar`, API docs, manuals, templates): where they come from and how they are checked;
- Lua or scene-file content that makes a tool or hook misbehave.

The README's "Security notes" section describes what the plugin talks to.
