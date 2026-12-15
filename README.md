# bb-plugin-excalidraw-draw

Excalidraw inside BB, for people and agents.

## Install
```sh
bb plugin install git:https://github.com/midler/bb-plugin-excalidraw-draw.git --yes
```
This plugin claims the `.excalidraw` extension. Disable any other plugin that
claims it, for example `bb plugin disable excalidraw`, before enabling this one.

- Every `.excalidraw` file in the workspace opens in a full Excalidraw editor
  in the file tab, with automatic saves.
- Agents create and revise the same files with three tools:
  `excalidraw_draw_create`, `excalidraw_draw_read`, `excalidraw_draw_edit`.
- `bb excalidraw-draw` exposes the same operations from a terminal.
- Saves are revision-guarded: an editor tab and an agent cannot silently
  overwrite each other. A conflict offers Reload or Keep mine.

## How it works

- `server.ts` resolves workspace, project and host files through the BB files
  SDK, validates scenes, enforces workspace authority, and serves the editor
  RPC plus the Excalidraw canvas fonts.
- `scene.ts` is the pure semantic model: nodes and edges in, valid native
  Excalidraw elements out; operations for later edits.
- `app.tsx` registers the file opener and the embedded editor.
- `skills/excalidraw-draw/SKILL.md` teaches agents the tool contract.

No account, API key or external service is needed.

## Commands

```sh
bb excalidraw-draw read docs/flow.excalidraw
bb excalidraw-draw draw docs/flow.excalidraw --scene '{"nodes":[{"key":"a","text":"Start"}],"edges":[]}'
bb excalidraw-draw edit docs/flow.excalidraw --expected-sha256 <revision> \
  --operations '[{"op":"update_node","target":"a","text":"Begin"}]'
```

All commands accept `--json`.

## Build

```sh
npm install
bb plugin build
```

Install the folder as a plugin (`bb plugin install <path>`) or publish it.

## License
MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
