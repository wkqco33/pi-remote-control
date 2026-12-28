# AGENTS.md — pi-remote-control development guide

This document takes precedence over global instructions and the root `AGENTS.md` (direct user instructions in the current session take highest priority). The extension (`extension/`) uses `npm` as its package manager.

## Scope

`pi-remote-control` is a project that remotely controls and approves multiple pi sessions from a browser, using a Go relay server and a TypeScript pi extension.

## Layout

- `server/` — Go `1.26.1+` relay server and web UI tests (`server/webtest/`)
- `extension/` — Node `22.19+` pi extension (`src/core/`, `src/client/`, `src/launcher/`, `src/index.ts`)
- `scripts/` — cross-language E2E and browser smoke scripts
- `Taskfile.yml` — orchestration for the full build, test, and E2E flow

## Contracts that must hold

1. **Layer separation**: `extension/src/core/` stays pure TypeScript and does not directly import `node:*` or `@earendil-works/pi-coding-agent`.
2. **Zero runtime dependencies**: `extension/` adds no runtime npm dependencies (it uses the Node built-in `WebSocket`).
3. **Security invariants**: never pass tokens in query strings, send pairing codes remotely, or store plaintext secrets in config files.

## Verification and commits

```bash
task check         # Go test/vet/build + web test + extension check + E2E + smoke
```

To verify only `extension/` in isolation:

```bash
cd extension && npm run check && npm run pack:check
```

- Before committing, the gate matching your change scope (`task check` or `npm run check` in `extension`) must pass.
- Write commit messages in Korean with an English Conventional Commits prefix (`feat:`, `fix:`, `test:`, `docs:`, `chore:`) (e.g. `feat(server): 세션 목록 필터 추가`).
- See `CONTRIBUTING.md` for detailed manual commands and PR criteria.
