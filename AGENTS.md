# opencode-codex-usage

OpenCode V2 (2.4.x+) **TUI plugin** that shows Codex / ChatGPT subscription usage (5-hour and weekly %) in the prompt footer. The whole plugin is `src/tui.tsx`.

## How it runs
- There's no build step; the raw `.tsx` is what gets published. OpenCode loads `src/tui.tsx` directly through the `"./tui"` export in `package.json`, and it provides `@opencode/plugin/tui`, `solid-js` and `@opentui/*` at runtime. The local `node_modules` is only for type-checking.
- Package name `@itzfaisal/opencode-codex-usage` (repo folder `opencode-codex-usage`). It's configured in the user's `~/.config/opencode/cli.json` (not `opencode.json`) under `plugins`. Check whether the entry points at this folder's absolute path (local testing; edits reload automatically) or the npm name (edits have no effect until published). It can be installed alongside `@itzfaisal/opencode-claude-usage`; each plugin only shows/makes requests for its own provider.
- For temporary local testing without touching the global `cli.json`, OpenCode discovers plugin directories under `.opencode/plugins/` from the project cwd (a relative symlink to the repo root works; remove it before publishing). Verify with `opencode plugin list` and the `role=cli` "plugin reconciliation completed ... plugins=N" log line.
- Options set in that entry: `intervalSeconds` (minimum 60), `showReset`, `hideCost` (default `true`), `providers` (default `["openai"]`). If you rename an option, update that entry and the README.
- `cli.json` changes reload plugins automatically; otherwise use `/reload`. Look for load errors in `~/.local/share/opencode/log/opencode.log` (the `role=cli` lines, "plugin reconciliation completed ... plugins=N").

## Credentials
- The default provider is OpenCode's `openai` provider (ChatGPT subscription OAuth, not an API key). The plugin reads the active `openai` OAuth credential through `context.client.credential.list()` so it gets the current credential store (OpenCode v2.5+ migrated legacy `auth.json` into `opencode.db`'s `credential` table). Do not read the token into the cache or log/display it.
- Fallbacks when the client API is unavailable or has no OpenAI OAuth entry: `$XDG_DATA_HOME/opencode/auth.json` (or `~/.local/share/opencode/auth.json`) legacy format `openai: { type: "oauth", access, accountId }`, then Codex CLI `$CODEX_HOME/auth.json` (or `~/.codex/auth.json`) format `tokens: { access_token, account_id }`.
- Account ID comes from credential metadata `accountID` (or `accountId`), Codex CLI `tokens.account_id`, or JWT claim `chatgpt_account_id` / `https://api.openai.com/auth.chatgpt_account_id` / `organizations[0].id`. It is sent as `chatgpt-account-id`.
- Token refresh is OpenCode's job. The plugin checks the credential's `expires` locally (shows `token expired` without a request), listens for `credential.updated` for `openai`, and retries auth errors after credential refresh or a successful session even within the one-minute gap. On a real 401 the README tells the user to use the OpenAI provider once or reconnect.

## Endpoint
- `GET https://chatgpt.com/backend-api/wham/usage` with `Authorization: Bearer <token>`, `chatgpt-account-id: <account id>`, `Accept: application/json`, `originator: opencode`, and an honest `User-Agent: opencode-codex-usage`. Don't spoof Codex CLI's User-Agent to dodge rate limits.
- Response shape (OpenAI codex backend client): `{ plan_type, rate_limit: { allowed, limit_reached, primary_window: { used_percent, limit_window_seconds, reset_after_seconds, reset_at }, secondary_window: {...} }, ... }`. `primary_window` is the 5-hour window and `secondary_window` is the weekly window. `reset_at` is a Unix timestamp in seconds; `reset_after_seconds` is a fallback. The endpoint is undocumented and rate limited.
- `refresh()` coordinates all OpenCode windows through `~/.cache/opencode-codex-usage/usage.json`: at most one request per minute in total, and an exponential backoff after 429 (5 to 30 minutes). Don't bypass these. Make no network calls while `isActive()` is false. The cache holds normalized usage numbers only.

## Verify
- `npx tsc -p .` type-checks only (`noEmit`). There are no tests or linter.
- JSX is OpenTUI Solid (`jsxImportSource @opentui/solid`), not React or DOM. Use `<box>`/`<text>` and Solid primitives.
- The plugin API types are in `node_modules/@opencode/plugin/dist/tui/context.d.ts` (slots, `ui.model`, `data.*`, `keymap`, `theme`, `client`). Check them there rather than guessing.

## Release
- `npx tsc -p .`, then `npm version patch|minor|major` (commits and tags), then `npm publish`, then `git push --follow-tags`. `publishConfig.access` is already `public`.
- Publishing requires 2FA: the user runs `npm publish --otp=<code>` or uses a granular token with 2FA bypass. Don't try to work around it.
- `"files"` limits the tarball to `src`, `README.md` and `LICENSE`. Check with `npm pack --dry-run`.

## Gotchas
- Footer placement is deliberate: `append: "prompt.footer"` keeps the text at the right edge, so it doesn't shift when the built-in shell or background counts appear. The built-in `opencode.prompt.footer` draws counts, context, cost and the commands hint as one component, so you can't insert anything between them without disabling and reimplementing it. The user rejected that approach.
- The built-in OpenCode also has a `/usage` command, so this plugin's slash command is `/codex-usage` (the sibling plugins use `/claude-usage` and `/token-pass-usage`). Don't rename it back to `/usage`; the command palette entry is "Refresh Codex usage".
- `hideCost` wraps the host's shared `context.data.session.cost()` so it returns 0 while `isActive()`; the built-in footer then omits both dollar amounts. Don't replace the `prompt.footer` slot to hide them: that also removes the spinner, interrupt hint, counts, shortcut hints and other plugins' items. The claude, codex and token-pass usage plugins all wrap the same function, so cleanup must switch the wrapper off as well as unwrap it.
