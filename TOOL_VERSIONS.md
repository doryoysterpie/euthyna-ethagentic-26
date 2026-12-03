# Tool versions

Recorded on 3 December 2026 from each tool's own version command.

| Tool | Command | Output |
| :--- | :--- | :--- |
| Node.js (host and image `node:26.14.0-bookworm-slim`) | `node --version` | `v26.14.0` |
| pnpm (host and image) | `pnpm --version` | `11.10.0` |
| TypeScript | `pnpm exec tsc --version` | `Version 7.0.2` |
| Docker CLI | `docker --version` | `Docker version 29.5.2, build 79eb04c7d8` |
| Docker Engine | `docker version --format '{{.Server.Version}}'` | `29.9.3` |
| Docker Compose | `docker compose version` | `Docker Compose version v5.7.1` |

Node 26 is the current LTS line. The services run TypeScript directly through Node's type stripping, so there is no build step.
