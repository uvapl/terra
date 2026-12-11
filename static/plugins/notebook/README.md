# Notebook plugin

Opens Jupyter notebooks (`.ipynb`, format version 4) in the IDE and runs their
cells. An empty `.ipynb` file becomes a new notebook.

- Run in the main toolbar restarts Python and runs all cells.
- Cmd/Ctrl-Enter runs a cell. Shift-Enter runs it and moves to the next one.
- Every notebook has its own Python worker, which keeps its variables until the
  tab is closed or Stop/Restart is pressed.
- Cells marked as not editable or not deletable (as nbgrader does) stay that way.
- `%` commands are ignored. `!` commands, widgets, formulas and top-level
  `await` are not supported.

Notebooks can come from anyone, so `cell.js` shows Markdown and HTML only after
DOMPurify has cleaned it, and SVG only as an image.

## Adding a tab type from a plugin

This plugin uses `app.registerFileTab(ext, kind, TabClass)`, called from
`onAppInit`. The class extends `FileTab` and offers the methods and events of
`EditorTab` that the app uses; see `notebook.tab.js`.
