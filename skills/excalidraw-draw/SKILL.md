---
name: excalidraw-draw
description: "Draw and revise Excalidraw diagrams in the thread workspace: architecture, flows, timelines, concept maps. Use when the user asks for a diagram, drawing, schema, or Excalidraw file."
---

# Draw Excalidraw diagrams

This plugin owns `.excalidraw` files in the thread workspace. You create and
edit real Excalidraw scenes; the user opens the same file in BB's embedded
editor and can keep drawing by hand.

## Tools

- `excalidraw_draw_create` — create a scene from semantic nodes and edges.
- `excalidraw_draw_read` — compact node/edge listing plus a `revision`
  (`sha256`). Call before every edit.
- `excalidraw_draw_edit` — revision-guarded batch of operations.

All paths are workspace-relative and must end in `.excalidraw`
(`docs/architecture.excalidraw`). Scenes live in the current environment only.

## Create

```json
{
  "path": "docs/auth-flow.excalidraw",
  "nodes": [
    { "key": "ui", "text": "Web UI", "shape": "rectangle" },
    { "key": "api", "text": "API", "shape": "rectangle" },
    { "key": "auth", "text": "Auth service", "shape": "rectangle" },
    { "key": "db", "text": "Sessions DB", "shape": "ellipse" }
  ],
  "edges": [
    { "from": "ui", "to": "api", "text": "HTTPS" },
    { "from": "api", "to": "auth", "text": "verify" },
    { "from": "auth", "to": "db" }
  ],
  "layout": "vertical"
}
```

- `key` is your stable handle for later edits; labels are separate.
- `layout`: `auto` (default), `vertical`, `horizontal`, `grid`.
- Leave `x`/`y` out unless placement matters; auto layout avoids overlaps.
- Shapes: `rectangle` (default), `ellipse`, `diamond`.
- Optional style: `color` (stroke), `background`, `fontSize`, `width`,
  `height`.
- Edges: `text`, `style` (`solid`, `dashed`, `dotted`), `arrowhead`
  (`false` to remove).
- `create` refuses to overwrite. Read and `edit` an existing file, or pass
  `overwrite: true` only when replacing it wholesale.

`background` sets the scene background color (`#ffffff` default).

## Edit

1. `excalidraw_draw_read` the file.
2. Pass its `revision` as `expectedSha256`.

Operations:

```json
{"op":"add_node","key":"cache","text":"Redis","shape":"rectangle"}
{"op":"add_edge","from":"api","to":"cache","text":"miss"}
{"op":"update_node","target":"api","text":"API gateway","background":"#fff4e6"}
{"op":"remove_element","target":"legacy"}
{"op":"add_text","text":"Phase 2","x":0,"y":600,"fontSize":24}
```

- `target` accepts the node `key` or the element `id` from `read`.
- On `conflict`, the file changed. Read it again and redo the edit on the new
  revision; never guess the new content.
- Add several operations in one call; it is atomic.

## Read

The result lists `nodes` (`key`, `id`, `text`, `shape`) and `edges` (`from`,
`to`, `text`) plus `revision`. Use it as the source of truth for later edits;
do not parse the raw JSON unless the user asks.

## Diagram quality

- Label nodes with nouns the user used; keep 1–5 words per box.
- One diagram, one idea. Split a plan with phases into several scenes rather
  than one crowded canvas.
- Prefer `vertical` for request/response flows, `horizontal` for pipelines,
  `grid` for inventories and comparisons.
- Use `diamond` for decisions, `ellipse` for stores or external systems.
- Label an edge only when the relationship is not obvious from the node names.
- Do not invent components the user did not mention; ask when the system is
  unknown.

## Finish

Report the file path and a one-line summary (nodes, edges). The user can open
the file directly; no need to paste scene JSON.
