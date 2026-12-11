import { getFileExtension, isImageExtension } from '../../lib/helpers.js';

/**
 * Builder for tab component configurations that GoldenLayout needs.
 *
 * @param {object} [config] - item config: `kind` selects the
 * component (default 'editor') and `componentState` is merged into the
 * defaults
 * @param {object} [stateDefaults] - default componentState (font size, theme)
 * @returns {object} the complete item config
 */
export function createTabConfig(config = {}, stateDefaults = {}) {
  const { kind, componentState, ...rest } = config;

  return {
    type: 'component',
    componentType: kind || 'editor',
    title: 'Untitled',
    ...rest,
    componentState: {
      ...stateDefaults,
      ...componentState,
    },
  };
}

/**
 * Maps a file extension to the tab that opens it, for the files that neither
 * the text editor nor the image tab handles.
 *
 * @type {Map<string, { kind: string, TabClass: function }>}
 */
const fileTabs = new Map();

/**
 * Register a tab that opens files with the given extension in the editor area.
 * The layout treats it as an editor, so it must offer the methods and events
 * of EditorTab that the app uses.
 *
 * @param {string} ext - The file extension.
 * @param {string} kind - The component type.
 * @param {function} TabClass - Extends FileTab.
 */
export function registerFileTab(ext, kind, TabClass) {
  fileTabs.set(ext, { kind, TabClass });
}

/** @returns {Array<{ kind: string, TabClass: function }>} */
export function getFileTabs() {
  return [...fileTabs.values()];
}

/**
 * Find the component type that opens a file.
 *
 * @param {string} filename
 * @returns {string}
 */
export function fileTabKindFor(filename) {
  if (isImageExtension(filename)) return 'image';
  return fileTabs.get(getFileExtension(filename))?.kind ?? 'editor';
}

/**
 * Whether a component type belongs in the editor area.
 *
 * @param {?string} kind
 * @returns {boolean}
 */
export function isEditorKind(kind) {
  return kind === 'editor' || getFileTabs().some((tab) => tab.kind === kind);
}

/**
 * The component type of a GoldenLayout node.
 *
 * @param {ComponentItem|object} item - an item object or raw item config
 * @returns {?string} the component type, or null for non-component nodes
 */
export function componentTypeOf(item) {
  return item?.componentType ?? null;
}

/**
 * Whether the given GoldenLayout node is an editor.
 *
 * @param {ContentItem|object} item - an item object or raw item config
 * @returns {boolean}
 */
export function isEditorItem(item) {
  return isEditorKind(componentTypeOf(item));
}

/**
 * Whether the given GoldenLayout node is an output tab (terminal, canvas or
 * image). Non-component nodes are also not output tabs.
 *
 * @param {ContentItem|object} item - an item object or raw item config
 * @returns {boolean}
 */
export function isOutputItem(item) {
  const type = componentTypeOf(item);
  return type !== null && !isEditorKind(type);
}
