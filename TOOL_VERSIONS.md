# Tool versions

Recorded on 3 December 2026 from each tool's own version command.

| Tool | Command | Output |
| :--- | :--- | :--- |
| Node.js (image `node:26.14.0-bookworm-slim`, and the host through nvm) | `node --version` | `v26.14.0` |
| Node.js (host default, not used by this workspace) | `node --version` | `v24.21.0` |
| pnpm (host and image) | `pnpm --version` | `11.10.0` |
| TypeScript | `pnpm exec tsc --version` | `Version 7.0.2` |
| Python (host, exclusive directory rename) | `python3 --version` | `Python 3.9.6` |
| Docker CLI | `docker --version` | `Docker version 29.5.2, build 79eb04c7d8` |
| Docker Engine | `docker version --format '{{.Server.Version}}'` | `29.9.3` |
| Docker Compose | `docker compose version` | `Docker Compose version v5.7.1` |
| yaml (workflow steps) | `node -p "require('yaml/package.json').version"` in `apps/services` | `2.9.1` |
| sh-syntax (shell commands) | `node -p "require('sh-syntax/package.json').version"` in `apps/services` | `0.8.7` |
| fast-check (service property tests) | `node -p "require('fast-check/package.json').version"` in `apps/services` | `4.10.2` |
| StrykerJS (service mutation tests) | `stryker --version` | `10.1.1` |

The services run in the Node 26 containers. On the host, run `nvm use` (reads `.nvmrc`) before any `pnpm` command. Node runs the TypeScript directly through type stripping; there is no build step.
