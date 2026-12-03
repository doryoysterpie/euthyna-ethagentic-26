# Tool versions

Recorded on 3 December 2026 from each tool's own version command.

| Tool | Command | Output |
| :--- | :--- | :--- |
| Node.js (image `node:26.14.0-bookworm-slim`, and the host through nvm) | `node --version` | `v26.14.0` |
| Node.js (host default, not used by this workspace) | `node --version` | `v24.21.0` |
| pnpm (host and image) | `pnpm --version` | `11.10.0` |
| TypeScript | `pnpm exec tsc --version` | `Version 7.0.2` |
| Docker CLI | `docker --version` | `Docker version 29.5.2, build 79eb04c7d8` |
| Docker Engine | `docker version --format '{{.Server.Version}}'` | `29.9.3` |
| Docker Compose | `docker compose version` | `Docker Compose version v5.7.1` |

Node 26 is the current LTS line. The host's default Node is 24.21.0, so the services run in the Node 26 containers; on the host, run `nvm use` (reads `.nvmrc`) before any `pnpm` command. The services run TypeScript directly through Node's type stripping, so there is no build step.
