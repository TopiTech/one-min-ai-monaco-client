# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `/api/health` reports per-provider model sync status (`ok`, `lastSync`,
  `error`, `source`) so the UI can explain why a catalog fell back to the
  built-in list.
- Image extraction falls back to `aiRecord.output` to support newer
  1min.ai response shapes.
- `docs/api-specifications.md` aligned with current 1min.ai field names.
- `.env.example` documents `LOG_TO_FILE`.
- Monaco Editor assets are served locally (`public/vs/`) instead of
  from a CDN, eliminating external dependency and allowing tighter CSP.
- CSP directives tightened: removed `cdn.jsdelivr.net` from
  `script-src`, `connect-src`, `font-src`, and `worker-src`.
- `server.js` `express.static` now sets `X-Content-Type-Options: nosniff`
  for `.js` files and excludes `.map` files from serving.
- `scripts/copy-monaco.js` improved with existence check to avoid
  redundant copy when `public/vs/` already matches `node_modules`.

### Added

- Per-model image parameters for both providers: 1min.ai's 46 generator /
  27 editor models and 1forall.ai's catalog `sizes` + `additional_fields` are
  described by `services/image-schema.js` and exposed through
  `GET /api/images/capabilities`, so the UI renders model-specific controls
  instead of a fixed form.
- `POST /api/images/feature` for the remaining 1min.ai image features
  (`IMAGE_VARIATOR`, `IMAGE_UPSCALER`, `IMAGE_INPAINTER`, background/object
  removal, face swap, 3D, image-to-prompt, ...).
- `scripts/sync-image-specs.js` regenerates `config/image-specs/1min.json`
  from the public docs (`--dry-run`, `--verbose`, `--report`), with
  `config/image-specs/1min-overrides.json` holding enums and ranges.
- 1forall.ai image editing now uploads the source to the model library before
  calling `image-to-image`, and job polling flattens `urls` /
  `child_conversions` into a single URL list.
- Image feature selector and dynamic parameter grid in the image panel
  (ja/en labels), plus `model-selected` event from the model picker.
- `tests/image-expansion.test.js` covering capabilities, per-model payloads,
  unknown-parameter rejection, upload hand-off, multi-output polling, docs
  transcription integrity, and frontend wiring/i18n.
- `LICENSE` (MIT) and `SECURITY.md` for public distribution.
- `.github/` issue and pull request templates and Dependabot config.
- `monaco-editor` added to Dependabot monitoring.
- `editor-tabs-bar` CSS for multi-tab editor UI.
- Integration tests for `/api/fs/*` routes (list, read, delete, rename)
  with protection checks.
- Unit tests for `api-client.js` retry and timeout logic.
- Unit tests for `server.js` multer error mapping and `/api/health`.
- Unit tests for `config/models.js` fetchModels fallback behavior.

### Fixed

Full-project review round 4 (security, data-loss, and robustness):

- Log scrubbing now redacts `key=`, `sig=`, `signature=`, `private_key=` and the
  `X-Amz-*` presigned-URL fields, and strips control bytes; it no longer swallows
  neighbouring query parameters.
- `readSpecificLines` enforces a byte budget and honours client aborts, so a
  ranged read of a huge file can no longer buffer the whole file (413 instead).
- The agent/fs read routes propagate request aborts; agent file stores refuse
  writes per store (sessions vs pending approvals) when that store could not be
  read, and a JSON file with an unusable root shape is copied aside instead of
  being replaced.
- Logging no longer dies on a closed stdout pipe (Node reports EPIPE as an
  asynchronous `error` event).
- Nested `.git` trees are protected for reads and writes; nested
  `node_modules`/`.venv`/`.github` trees are write-protected.
- Corrupt stores are copied aside when a rename is blocked; the API key store no
  longer treats an unreadable file as an empty authoritative store.
- The persisted BFF session token is only regenerated when the file is missing or
  empty, and is written with temp-file + fsync + rename.
- Malformed multipart requests return `400 INVALID_MULTIPART` (previously 500),
  and multer's `LIMIT_*` identifiers no longer replace the canonical `code`.
- A corrupt-but-parseable `config/models.json` list value degrades to empty
  catalogs instead of crashing at import.
- The legacy data migration retries after a transient failure instead of being
  permanently skipped.
- 1min chat rejects the unsupported `maxTokens` option instead of silently
  ignoring it; a "completed" job without an asset URL is reported as an upstream
  error.
- Paid/spawning endpoints (`/api/images/*`, `/api/videos/generate`,
  `/api/models/refresh`, `/api/code/run`) have a dedicated tighter rate limit
  (`RATE_LIMIT_GENERATION_MAX`, default 30/min).
- Syntax validation caps concurrent child processes and its stderr buffer.
- Chat keeps and persists a partial answer when the stream fails mid-answer, keeps
  attachments after a failed send, joins multi-line SSE `data:` frames, and no
  longer replaces a complete answer with stringified metadata. Streamed agent
  command/approval responses use the 10-minute command budget instead of the
  60-second default request deadline.
- The image panel no longer submits the previous model's parameter grid after a
  quick model switch, clamps numeric outputs, aborts in-flight generations on
  provider change, and uses a true LRU param store. The video panel blocks an
  unsupported Sora aspect ratio before sending the request.
- The model picker re-renders on catalog refresh without resetting the filter or
  stealing focus; only the newest prompt/confirm dialog reacts to Enter/Escape.
- `parseXMLTags` no longer rescans to end-of-input for each unclosed `<thought`
  (quadratic on runaway output); same-page `#anchor` links are left in the tab.
- The local pipeline stop (`SIGTERM`/`SIGINT`) exits 0 even when a long stream
  forces the timeout path.

## [1.0.0] - 2026-06-17

### Added

- BFF Express server that proxies the 1min.ai API without leaking the
  key to the browser.
- Normal chat (`/api/chat`, `/api/chat/stream` with SSE) and conversation
  history (`/api/conversations`).
- Image generation (`/api/images/generate`) and image text editor
  (`/api/images/text-editor`) with `gpt-image-*` size validation.
- Code generation, autocomplete, and inline chat (`/api/code/*`).
- Asset upload (`/api/assets/upload`) with MIME sniffing and size limit.
- File system access (`/api/fs/*`) confined to `ALLOWED_ROOTS` with
  symlink / TOCTOU protection.
- Coding agent (`/api/agent/*`) with session persistence, command
  approval flow, diff-based patching, and search.
- Monaco editor integration with tabs, theme, autocompletion, and
  inline chat widget.
- Model picker with provider grouping, tag filter, and credit-saving
  mode.
- Local BFF authentication (HttpOnly cookie + custom header + same-origin
  check) for dev servers.
- Helmet CSP, rate limiting, request logging, and an atomic-write
  session store.

### Security

- `command-runner` with allowlist + dangerous-pattern blocking + shell
  metacharacter blocking.
- MIME-type guard against binary spoofing as text.
- `fs-guard` with `realpathSync`-based path validation.

[Unreleased]: https://github.com/TopiTech/one-min-ai-monaco-client/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/TopiTech/one-min-ai-monaco-client/releases/tag/v1.0.0
