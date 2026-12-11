import Terra from '../../js/terra.js';
import FileTab from '../../js/ui/components/file.tab.js';
import { BASE_FONT_SIZE } from '../../js/constants.js';
import { getPartsFromPath, seconds } from '../../js/lib/helpers.js';
import Cell from './cell.js';
import Kernel from './kernel.js';

/** Creates the id that notebook files need for a cell from version 4.5. */
function createCellId() {
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0');
}

function createCellData(type) {
  const data = { cell_type: type, id: createCellId(), metadata: {}, source: [] };
  if (type === 'code') Object.assign(data, { execution_count: null, outputs: [] });
  return data;
}

/**
 * Read a notebook file. An empty file is a new notebook.
 *
 * @param {string} content
 * @throws {Error} When the file is not a notebook that can be shown.
 */
function parseNotebook(content) {
  if (content.trim() === '') {
    return {
      cells: [createCellData('code')],
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python' },
      },
      nbformat: 4,
      nbformat_minor: 5,
    };
  }

  const notebook = JSON.parse(content);
  if (notebook?.nbformat !== 4 || !Array.isArray(notebook.cells)) {
    throw new Error('only notebooks in format version 4 are supported');
  }
  return notebook;
}

/**
 * Shows a notebook. Offers the methods and events of EditorTab that the app
 * uses, so the app treats it as an editor.
 */
export default class NotebookTab extends FileTab {
  ready = true;
  proglang = 'ipynb';
  locked = false;

  /** Stays null, so plugins that work on a single Ace editor skip this tab. */
  editor = null;

  cells = [];
  notebook = null;

  /** Holds the file as last read or changed here. */
  savedContent = null;

  _changedAt = -Infinity;
  _commands = [];
  _execCallbacks = [];
  _selectedCell = null;

  constructor(container) {
    super(container);

    const { theme, fontSize, value } = container.getState();
    this.theme = theme || 'light';
    this.fontSize = fontSize || BASE_FONT_SIZE;

    this.kernel = new Kernel({
      getFolder: () => getPartsFromPath(this.getPath()).parentPath ?? '',
      onRunEnded: () => this.onCellChanged(),
      onStateChanged: () => {
        Terra.app.view.invalidateActions();
        if (!this.kernel.busy) this._showDone();
      },
      onLoading: (text) => this._showLoading(text),
      onCellStarted: () => this._showRunning(),
    });

    // Used by the Run button.
    const { kernel } = this;
    this.runner = {
      label: 'Run All',
      get busy() { return kernel.busy; },
      run: () => this.runAll(),
      stop: () => this.restart(),
    };

    this._createElements();
    this._bindContainerEvents();
    if (value) this.reloadContent(value);
  }

  _createElements() {
    this.el = document.createElement('div');
    this.el.className = 'notebook';
    this.el.innerHTML = `
      <div class="notebook-message" role="status"></div>
      <div class="notebook-cells"></div>
    `;
    this.messageEl = this.el.querySelector('.notebook-message');
    this.cellsEl = this.el.querySelector('.notebook-cells');

    this.container.element.append(this.el);

    // Creates the editors of code cells shortly before they scroll into view.
    this._observer = new IntersectionObserver((entries) => {
      const visible = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target);
      for (const cell of this.cells.filter(({ el }) => visible.includes(el))) {
        this._observer.unobserve(cell.el);
        cell.ensureEditor();
      }
    }, { root: this.cellsEl, rootMargin: '600px 0px' });

    this._applyStyle();
  }

  _bindContainerEvents() {
    const { container } = this;

    for (const name of ['show', 'hide', 'resize']) {
      container.on(name, () => {
        if (name === 'show') {
          this.getParentComponentElement().classList.add(
            'component-container', 'editor-component-container');
        }
        if (name !== 'hide') this.cells.forEach((cell) => cell.editor?.resize());
        this.dispatchEvent(new Event(name));
      });
    }

    for (const name of ['lock', 'unlock']) {
      container.on(name, () => {
        this[name]();
        this.dispatchEvent(new Event(name));
      });
    }

    container.on('onTabDragStop', (detail) => {
      this.dispatchEvent(new CustomEvent('tabDragStop', { detail }));
    });

    container.on('themeChanged', (theme) => {
      this.theme = theme;
      this._applyStyle();
    });

    container.on('fontSizeChanged', (fontSize) => {
      this.fontSize = fontSize;
      this.container.extendState({ fontSize });
      this._applyStyle();
    });

    container.on('destroy', () => {
      this.dispatchEvent(new Event('destroy'));
      clearTimeout(this._editingTimer);
      clearTimeout(this._messageTimer);
      this.kernel.stop();
      this._observer.disconnect();
      this._clearCells();
    });
  }

  // ── Content ──

  getContent = () => {
    if (!this.notebook) return this.savedContent ?? '';

    const cells = this.cells.map((cell) => cell.serialize());
    // Jupyter indents by one space too, which keeps diffs small.
    return JSON.stringify({ ...this.notebook, cells }, null, 1) + '\n';
  }

  setContent = (content) => {
    if (content === this.savedContent) return;

    // The file may not have the latest changes yet.
    if (this.kernel.busy || performance.now() - this._changedAt < seconds(1)) return;

    this.savedContent = content;
    this._clearCells();
    this.cellsEl.replaceChildren();

    try {
      this.notebook = parseNotebook(content);
      this.notebook.cells.forEach((data) => this._insertCell(data, this.cells.length));
    } catch (err) {
      this._clearCells();
      this.notebook = null;
      const message = document.createElement('p');
      message.textContent = `Cannot show this notebook: ${err.message}`;
      this.cellsEl.replaceChildren(message);
    }
  }

  reloadContent = (content) => this.setContent(content);

  onCellChanged() {
    if (!this.notebook) return;

    this._changedAt = performance.now();
    this.savedContent = this.getContent();

    this.dispatchEvent(new Event('startEditing'));
    this.dispatchEvent(new Event('change'));

    clearTimeout(this._editingTimer);
    this._editingTimer = setTimeout(
      () => this.dispatchEvent(new Event('stopEditing')), seconds(2));
  }

  onCellFocused(cell) {
    this.selectCell(cell);
    this.dispatchEvent(new Event('focus'));
  }

  // ── Cells ──

  /** @returns {?Ace.Editor} The editor of the selected cell, when it shows one. */
  get _activeEditor() {
    return this._selectedCell?.editing ? this._selectedCell.editor : null;
  }

  selectCell(cell) {
    this._selectedCell?.el.classList.remove('selected');
    this._selectedCell = cell;
    cell.el.classList.add('selected');
  }

  _insertCell(data, index) {
    const cell = new Cell(this, data);
    this.cellsEl.insertBefore(cell.el, this.cells[index]?.el ?? null);
    this.cells.splice(index, 0, cell);
    cell.editor?.resize(true);
    if (cell.isCode) this._observer.observe(cell.el);
    return cell;
  }

  /** Prepare an editor that a cell just created. */
  setUpEditor(cell) {
    this._styleCell(cell);
    cell.setLocked(this.locked);
    cell.editor.commands.addCommands(this._commands);
    this._execCallbacks.forEach((callback) => cell.editor.commands.on('exec', callback));
  }

  _applyStyle() {
    this.el.style.setProperty('--notebook-font-size', `${this.fontSize}px`);
    this.cells.forEach((cell) => this._styleCell(cell));
  }

  _styleCell(cell) {
    if (!cell.editor) return;

    cell.editor.setTheme(this.theme === 'dark'
      ? 'ace/theme/cloud_editor_dark'
      : 'ace/theme/textmate');
    cell.editor.setFontSize(this.fontSize);
  }

  _clearCells() {
    this.cells.forEach((cell) => cell.destroy());
    this.cells = [];
    this._selectedCell = null;
  }

  /** Add a cell below the one that last had focus, or at the end. */
  addCell(type, after = this._selectedCell) {
    if (this.locked || !this.notebook) return null;

    const data = createCellData(type);
    if (!(this.notebook.nbformat_minor >= 5)) delete data.id;

    const index = after ? this.cells.indexOf(after) + 1 : this.cells.length;
    const cell = this._insertCell(data, index);
    cell.focus();
    this.onCellChanged();
    return cell;
  }

  /**
   * Let cells slide from their old to their new position.
   *
   * @param {Cell[]} cells - The cells that move. The first one is drawn on top.
   * @param {function} move - Puts the cells in their new position.
   */
  _animateMove(cells, move) {
    const oldTops = cells.map((cell) => cell.el.getBoundingClientRect().top);
    cells.forEach((cell) => cell.el.getAnimations().forEach((animation) => animation.cancel()));
    move();

    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    cells.forEach((cell, i) => {
      const distance = oldTops[i] - cell.el.getBoundingClientRect().top;
      // Keeps the cell that was moved above the one it passes.
      const zIndex = i === 0 ? 2 : 1;
      cell.el.animate([
        { transform: `translateY(${distance}px)`, zIndex },
        { transform: 'none', zIndex },
      ], { duration: 200, easing: 'ease-out' });
    });
  }

  moveCell(cell, offset) {
    const index = this.cells.indexOf(cell);
    const target = index + offset;
    if (this.locked || target < 0 || target >= this.cells.length) return;

    const other = this.cells[target];
    this._animateMove([cell, other], () => {
      this.cells.splice(index, 1);
      this.cells.splice(target, 0, cell);
      this.cellsEl.insertBefore(cell.el, this.cells[target + 1]?.el ?? null);
      this.selectCell(cell);
      cell.el.scrollIntoView({ block: 'nearest' });
    });
    this.onCellChanged();
  }

  /** Change a cell to code or text. Its outputs are lost. */
  convertCell(cell, type) {
    if (this.locked || !cell.editable || cell === this.kernel.cell) return;

    const { id, metadata, source, ...rest } = cell.serialize();
    const data = { cell_type: type, ...(id && { id }), metadata, source };
    if (type === 'code') Object.assign(data, { execution_count: null, outputs: [] });
    else if (rest.attachments) data.attachments = rest.attachments;

    const index = this.cells.indexOf(cell);
    this.kernel.remove(cell);
    this.cells.splice(index, 1);
    cell.destroy();
    this._selectedCell = null;

    const converted = this._insertCell(data, index);
    if (!converted.isCode) converted.setEditing(true);
    converted.focus();
    this.onCellChanged();
  }

  deleteCell(cell) {
    if (this.locked || !cell.deletable || cell === this.kernel.cell) return;

    this.kernel.remove(cell);
    if (this._selectedCell === cell) this._selectedCell = null;
    this.cells.splice(this.cells.indexOf(cell), 1);
    cell.destroy();
    this.onCellChanged();
  }

  // ── Running ──

  runCell(cell, { selectNext = false } = {}) {
    if (cell.isCode) this.kernel.run([cell]);
    else {
      cell.setEditing(false);
      if (!selectNext) cell.focus();
    }

    if (selectNext) {
      const next = this.cells[this.cells.indexOf(cell) + 1];
      if (next) next.focus();
      else this.addCell('code', cell);
    }
  }

  restart() {
    const wasBusy = this.kernel.busy;
    this.kernel.stop();
    this.cells.forEach((cell) => cell.clearCount());

    this._showMessage(wasBusy
      ? 'Python stopped. All variables are cleared.'
      : 'Python restarted. All variables are cleared.');
  }

  _showMessage(text, duration = seconds(3)) {
    const wasShown = this.messageEl.classList.contains('shown');
    this._loadingText = null;
    this._runningText = null;
    this.messageEl.textContent = text;
    this.messageEl.classList.add('shown');

    clearTimeout(this._messageTimer);
    this._messageTimer = setTimeout(() => this._hideMessage(), duration);

    if (wasShown && duration < seconds(3)) return;

    // Makes a message that repeats noticeable too.
    this.messageEl.animate(
      [{ transform: 'translate(-50%, -12px)' }, { transform: 'translate(-50%, 0)' }], 200);
  }

  _hideMessage() {
    clearTimeout(this._messageTimer);
    this._loadingText = null;
    this._runningText = null;
    this.messageEl.classList.remove('shown');
  }

  /** Show a message until this is called with null. */
  _showLoading(text) {
    if (text) {
      this._showMessage(text);
      clearTimeout(this._messageTimer);
      this._loadingText = text;
    } else if (this._loadingText) {
      this._hideMessage();
    }
  }

  /** Add to the loading message that the cells are running now. */
  _showRunning() {
    const text = this._loadingText;
    if (!text) return;

    this._showMessage(`${text} running!`, seconds(1));
    this._runningText = text;
  }

  /** Change the message when the run ends while it says "running". */
  _showDone() {
    const text = this._runningText;
    if (text) this._showMessage(`${text} done!`, seconds(1));
  }

  /** Run all cells without variables from earlier runs. */
  runAll() {
    if (this.kernel.count > 0) this.kernel.stop();

    this.cells.filter((cell) => !cell.isCode).forEach((cell) => cell.setEditing(false));
    this.kernel.run(this.cells.filter((cell) => cell.isCode));
  }

  // ── Methods the app calls on an editor ──

  addCommand = (command) => this.addCommands([command]);

  addCommands = (commands) => {
    // Cells bind the key of the app's run command themselves.
    const usable = commands.filter((command) => command.name !== 'runTab');
    this._commands.push(...usable);
    this.cells.forEach((cell) => cell.editor?.commands.addCommands(usable));
  }

  onCommandExec = (callback) => {
    this._execCallbacks.push(callback);
    this.cells.forEach((cell) => cell.editor?.commands.on('exec', callback));
  }

  execCommand = (name) => this._activeEditor?.execCommand(name);

  focus = () => this._selectedCell?.focus();

  copyToClipboard = () => {
    const text = this._activeEditor?.getSelectedText();
    if (text) navigator.clipboard.writeText(text);
  }

  cutToClipboard = () => {
    this.copyToClipboard();
    this._activeEditor?.insert('');
  }

  pasteFromClipboard = async () => {
    const text = await navigator.clipboard.readText();
    this._activeEditor?.insert(text);
  }

  lock = () => this._setLocked(true);

  unlock = () => this._setLocked(false);

  _setLocked(locked) {
    this.locked = locked;
    this.cells.forEach((cell) => cell.setLocked(locked));
  }

  exceededFileSize = () => {
    this.container.element.classList.add('exceeded-filesize');
    this.lock();
  }

  setProgLang = () => {}
}
