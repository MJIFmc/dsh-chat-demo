# dsh-chat-demo

Embeds the official [DeepSeek chat-demo](https://github.com/deepseek-ai/chat-demo) (v0.1.4, MIT) in the DeepSeek Harness (DSH) Web UI.

**Phase 3**: chat-demo now doubles as an alternate front-end for DSH **Chat mode** conversations. The DSH Session repository is the single source of truth; chat-demo no longer keeps a second copy of those conversations in IndexedDB.

<img width="1440" height="900" alt="main page" src="https://github.com/user-attachments/assets/f647a649-5bb8-4584-8aad-426e47f94865" />

![Chat-demo opened as a standalone page](docs/new-page.png)

## What it does

- A floating **Chat** shortcut in the DSH window opens chat-demo in a right-sidebar tab; the adjacent **↗** opens the same page in a new browser tab.
- In DSH mode (the default whenever DSH provides `sessionController` + `sessionQuery`):
  - The conversation list is DSH's top-level sessions whose agent preset is `chat`.
  - Opening a conversation reads the DSH Session log and maps it to chat-demo's view: human user messages, assistant reasoning/text, and image/file attachments. `latest-reminder` and other injected user-role messages are filtered out.
  - Sending a message calls DSH `session/prompt` and streams the reply from DSH `session/follow`. Stop cancels that DSH turn (only if this bridge request started it).
  - Rename calls DSH `session/rename`; deleting a conversation archives it through the DSH workspace registry. Archived DSH sessions are hidden from the list (matching the DSH grouping surfaces), and an active chat-demo session is cleared when it is archived elsewhere.
  - DSH-originated images/files are served through the bridge from DSH attachment storage.
  - New conversations are created with agent preset `chat`. When the panel is opened from a DSH session, the new conversation is placed in that session's workspace; the iframe passes the host session id, and a new page opened from the panel carries it too.
  - Opening the panel from a DSH chat session auto-selects that same session in chat-demo.
  - DSH owns the model, reasoning effort, web-tool policy and titles of these sessions. chat-demo's local model/search/thinking/upload controls are hidden in DSH mode; use the DSH composer to change a session's model/tools. DSH's generated titles appear in the chat-demo list after the normal session refresh.
  - The page polls the DSH session list every 5 s (and on focus) so DSH-side changes appear.
- Local-only chat-demo operations are disabled in DSH mode to avoid a false second writer: branch switching, edit/regenerate/continue, attachments upload, chat-demo import/export/delete-all, and the local model selector.
- **Legacy mode**: `GET /chat-demo/?dsh-backend=local` (also reachable from Settings → “打开本机旧会话”) keeps the old behavior: chat-demo's own IndexedDB history plus the DSH-credentialed DeepSeek API proxy. This is how existing local chat-demo conversations remain accessible and exportable. They are not automatically migrated into DSH; once you use DSH mode, DSH is the only store for conversations shown there.

### Not rendered / not supported in DSH mode

- DSH tool-call and tool-result events (for example web search/fetch cards) are not mapped into chat-demo's transcript; the DSH UI shows the full trace. Assistant reasoning and final text are mapped.
- DSH sessions without a `chat` preset (including imported website chats before a preset is chosen) are not listed. Select/continue them in DSH if you need them.
- Branching in chat-demo is disabled; DSH's fork creates a separate new Session instead.
- Local chat-demo history attachment upload and local history import/export remain available only in legacy mode.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /chat-demo/…` | The built chat-demo static site (`dist/`). |
| `GET /chat-demo/config` | `{managed, auth: {mode}, models, defaultModel, sessionBackend}` for the page. `sessionBackend` is `dsh` when the bridge services are available. |
| `/chat-demo/api/*` | Same-origin proxy to `https://api.deepseek.com/*`, with DSH credentials injected server-side. Used by legacy chat-demo and by chat-demo helpers such as voice/TTS. |
| `GET /chat-demo/dsh/sessions` | List DSH `chat`-preset sessions in chat-demo summary shape. |
| `GET /chat-demo/dsh/sessions/:id` | Read one DSH chat session and convert its log to chat-demo's Session shape. |
| `POST /chat-demo/dsh/sessions/:id/prompt` | Create the session if absent (agent preset `chat`), submit text via DSH and stream the reply as chat-demo-compatible SSE. |
| `POST /chat-demo/dsh/sessions/:id/rename` | Rename through DSH. |
| `POST /chat-demo/dsh/sessions/:id/archive` | Archive the DSH session (stop any activity). |
| `GET /chat-demo/dsh/files/:attachmentId` | Serve a DSH image/file attachment seen in a session. |

All routes are fenced by `ctx.connection.requestRejection(req)`, the same authenticated browser-session fence used by the shipped `/api` routes.

## Layout

- `index.js` — Host half: static serving, `/chat-demo/config`, credential resolution, DeepSeek API proxy.
- `bridge.js` — Host half: DSH session bridge (`/chat-demo/dsh/*`). Uses `sessionController`, `sessionQuery`, `workspaceRegistry`, `attachments`, `llm` services. No DSH package imports are needed.
- `client.js` — Client half: floating launcher, right-sidebar tab type (`kind: chat-demo`), iframe panel; passes the host session id into the iframe/new-page URL.
- `dist/` — chat-demo build with `CHAT_DEMO_API_ORIGIN=/chat-demo/api`.
- `patches/chat-demo-dsh.patch` — source patch applied to upstream chat-demo v0.1.4 (shared-config bootstrap, DSH backend adapter, session bridge client, UI capability gating, legacy local mode).
- `third_party/` and `THIRD_PARTY_NOTICES.md` — upstream notices/license.

## Rebuild the embedded page

```sh
git clone --depth 1 https://github.com/deepseek-ai/chat-demo.git /tmp/chat-demo
cd /tmp/chat-demo && git apply /mnt/f/dsh-plugins/dsh-chat-demo/patches/chat-demo-dsh.patch
pnpm install
CHAT_DEMO_API_ORIGIN=/chat-demo/api pnpm build
rm -rf /mnt/f/dsh-plugins/dsh-chat-demo/dist && cp -r dist /mnt/f/dsh-plugins/dsh-chat-demo/dist
```

Host changes (`index.js`, `bridge.js`, profile dependencies/bundles) take effect after a DSH restart. The embedded page, `client.js` and the static shell are served fresh on the next page load.

## Install

The package is installed into a profile as a normal bundle (profile `package.json` `dsh.profile.bundles` + dependency). For the local `web` profile it is linked from this directory.

1. Add the package (as `link:` to this directory or as an installed copy) to the profile's `dependencies`.
2. Add `dsh-chat-demo` to `dsh.profile.bundles`.
3. Link/install it under the profile's `node_modules` if using a local `link:`.
4. Restart the DSH Web profile (Host routes are registered at process start). Reopen the new token URL logged by DSH.

## Requirements

- Validated against DSH `0.3.0-rc.1` (Chat mode preset and the `sessionController`/`sessionQuery` services).
- If those services are absent, `/chat-demo/config` reports `sessionBackend: "local"` and the page stays on legacy IndexedDB behavior.

## License

This project is released under the [MIT License](LICENSE). It redistributes the MIT-licensed DeepSeek chat-demo (patched and prebuilt) and its bundled front-end dependencies; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and `third_party/chat-demo/LICENSE`. This repository contains **no API keys, tokens, credentials, or personal data**.
