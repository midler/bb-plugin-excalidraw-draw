Excalidraw diagrams inside BB: open any `.excalidraw` file in a real
Excalidraw editor with automatic saves, and let an agent draw into the same
files.

## What you get

- A full Excalidraw canvas in the file tab, with BB light/dark themes.
- Three agent tools to create, read and edit drawings from semantic nodes and
  edges, with automatic layout.
- Conflict-safe saves: a tab or an agent that started from an older revision
  is asked to reload or keep its version instead of overwriting.
- A `bb excalidraw-draw` command for terminals and scripts.

## For agents

The bundled `excalidraw-draw` skill tells an agent when to draw, the node and
edge schema, how to read a revision before editing, and how to keep diagrams
readable.
