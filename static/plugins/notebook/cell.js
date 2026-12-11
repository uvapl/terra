import { marked } from '../../js/vendor/marked-12.0.2.min.js';
import DOMPurify from '../../js/vendor/dompurify-3.1.6.min.js';
import { createModal } from '../../js/ui/components/modal.js';

/** Limits the printed text kept per cell, so an endless loop cannot fill the file. */
const MAX_TEXT_LENGTH = 100_000;

/** Lists the output formats that can be shown, best first. */
const MIME_TYPES = [
  'text/html', 'image/svg+xml', 'image/png', 'image/jpeg', 'text/markdown', 'text/plain',
];

const ANSI_CODES = /\x1b\[[0-9;]*[A-Za-z]/g;

/** Notebook files store text as a string or as a list of lines. */
function joinText(text) {
  return Array.isArray(text) ? text.join('') : String(text ?? '');
}

/** Split text the way Jupyter stores it: each line keeps its newline. */
function splitLines(text) {
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function createElement(tag, className, text = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

/** Show HTML from a notebook, which can come from anyone. */
function createHtml(html) {
  const el = createElement('div', 'notebook-html');
  el.innerHTML = DOMPurify.sanitize(html, {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
    // Terra looks up its own elements by class and id.
    FORBID_ATTR: ['class', 'id'],
  });

  // A plain click would navigate away from Terra.
  el.addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    if (/^https?:/.test(link.href)) window.open(link.href, '_blank', 'noopener');
  });

  return el;
}

function createImage(src) {
  const el = createElement('img', 'notebook-image');
  el.src = src;
  return el;
}

function createData(data) {
  const type = MIME_TYPES.find((mime) => mime in data);
  const content = joinText(data[type]);

  switch (type) {
    case 'text/html':
      return createHtml(content);
    case 'text/markdown':
      return createHtml(marked.parse(content));
    case 'image/svg+xml':
      // Scripts inside an SVG do not run when it is loaded as an image.
      return createImage(`data:image/svg+xml,${encodeURIComponent(content)}`);
    case 'image/png':
    case 'image/jpeg':
      return createImage(`data:${type};base64,${content.replace(/\s/g, '')}`);
    default:
      return createElement('pre', 'notebook-text', content);
  }
}

function createOutput(output) {
  switch (output.output_type) {
    case 'stream':
      return createElement('pre', 'notebook-text', joinText(output.text).replace(ANSI_CODES, ''));
    case 'error': {
      const text = (output.traceback ?? []).join('\n').replace(ANSI_CODES, '');
      return createElement('pre', 'notebook-text notebook-error', text);
    }
    default:
      return createData(output.data ?? {});
  }
}

/**
 * Shows one notebook cell, with its editor and outputs.
 */
export default class Cell {
  /**
   * @param {NotebookTab} tab - The notebook this cell is part of.
   * @param {object} data - The cell as stored in the notebook file.
   */
  constructor(tab, data) {
    this.tab = tab;
    this.data = data;
    this.isCode = data.cell_type === 'code';
    // nbgrader marks the cells that students must leave alone.
    this.editable = data.metadata?.editable !== false;
    this.deletable = data.metadata?.deletable !== false;
    if (this.isCode) this.data.outputs ??= [];

    this._createElements();
    this._source = joinText(data.source);
    // Shown until the cell has an editor.
    this.editorEl.textContent = this._source;
    this.renderOutputs();
    this.setEditing(this.editable && !this.source.trim());
    this._setCount(data.execution_count ?? ' ');
  }

  get source() {
    return this.editor ? this.editor.getValue() : this._source;
  }

  /** @returns {object} The cell in the form it is stored in. */
  serialize() {
    return { ...this.data, source: splitLines(this.source) };
  }

  _createElements() {
    this.el = createElement('div', `notebook-cell ${this.isCode ? 'code' : 'text'}`);
    this.el.classList.toggle('readonly', !this.editable);
    // Lets a cell without a visible editor receive keys.
    this.el.tabIndex = -1;
    this.countEl = createElement('div', 'notebook-count');
    const body = createElement('div', 'notebook-body');
    this.editorEl = createElement('div', 'notebook-editor');
    this.renderedEl = createElement('div', 'notebook-rendered');
    this.outputsEl = createElement('div', 'notebook-outputs');
    this._createButtons();

    this.el.addEventListener('mousedown', () => this.tab.selectCell(this));
    this.el.addEventListener('keydown', this._onKeyDown);
    this.renderedEl.addEventListener('dblclick', () => this.startEditing());

    body.append(this.editorEl, this.renderedEl, this.outputsEl);
    this.el.append(this.countEl, body, this.buttonsEl);
  }

  _createButtons() {
    this.buttonsEl = createElement('div', 'notebook-cell-buttons');

    const addButton = (label, title, onClick, parent = this.buttonsEl) => {
      const button = createElement('button', 'button', label);
      button.title = title;
      button.addEventListener('click', onClick);
      parent.append(button);
      return button;
    };

    if (this.editable) {
      const formats = createElement('div', 'notebook-formats');
      for (const [type, label] of [['code', 'Code'], ['markdown', 'Text']]) {
        const active = this.isCode === (type === 'code');
        addButton(label, `Change to ${label.toLowerCase()}`, () => {
          if (!active) this.tab.convertCell(this, type);
        }, formats).classList.toggle('active', active);
      }
      this.buttonsEl.append(formats);
    } else {
      this.buttonsEl.append(createElement('span', 'notebook-badge', 'Read-only'));
    }

    if (this.isCode) {
      addButton('▶', 'Run', () => this.tab.runCell(this));
    } else if (this.editable) {
      this.editButton = addButton('', 'Edit or show the formatted text', () => {
        if (this.editing) this.tab.runCell(this);
        else this.startEditing();
      });
    }

    addButton('↑', 'Move up', () => this.tab.moveCell(this, -1));
    addButton('↓', 'Move down', () => this.tab.moveCell(this, 1));
    if (this.deletable) addButton('✕', 'Delete', () => this.confirmDelete());
  }

  /** Handle keys while the cell itself has focus, instead of its editor. */
  _onKeyDown = (event) => {
    if (event.target !== this.el || event.key !== 'Enter') return;

    event.preventDefault();
    if (event.shiftKey) this.tab.runCell(this, { selectNext: true });
    else if (event.ctrlKey || event.metaKey) this.tab.runCell(this);
    else this.startEditing();
  }

  confirmDelete() {
    if (this.tab.locked) return;

    createModal({
      title: 'Confirmation required',
      body: '<p>You are about to delete this cell permanently, are you sure? This action can\'t be undone.</p>',
      cancelLabel: 'Cancel',
      confirmLabel: "I'm sure",
      danger: true,
      onConfirm: () => this.tab.deleteCell(this),
      attrs: { class: 'modal-width-small' },
    });
  }

  /** Create the editor when there is none yet. Creating one is slow. */
  ensureEditor() {
    if (this.editor) return;

    this.editorEl.textContent = '';
    this.editor = ace.edit(this.editorEl);
    this.editor.setOptions({
      minLines: 1,
      maxLines: Infinity,
      showGutter: this.isCode,
      showFoldWidgets: false,
      highlightGutterLine: false,
      showPrintMargin: false,
      highlightActiveLine: false,
      enableBasicAutocompletion: true,
      enableLiveAutocompletion: this.isCode,
    });
    this.editor.renderer.setScrollMargin(4, 4);
    if (this.isCode) this.editor.renderer.setPadding(10);
    this.editor.completers = [ace.require('ace/ext/language_tools').textCompleter];
    this.editor.session.setUseWorker(false);
    this.editor.session.setUseWrapMode(!this.isCode);
    this.editor.session.setMode(`ace/mode/${this.isCode ? 'python' : 'markdown'}`);
    this.editor.session.setValue(this._source);

    this.editor.commands.addCommands([
      {
        name: 'runCell',
        bindKey: { win: 'Ctrl-Enter', mac: 'Command-Enter' },
        exec: () => this.tab.runCell(this),
        // Allows running cells that cannot be edited.
        readOnly: true,
      },
      {
        name: 'runCellAndSelectNext',
        bindKey: 'Shift-Enter',
        exec: () => this.tab.runCell(this, { selectNext: true }),
        readOnly: true,
      },
    ]);

    this.editor.on('change', () => this.tab.onCellChanged());
    this.editor.on('focus', () => this.tab.onCellFocused(this));
    this.tab.setUpEditor(this);
  }

  setLocked(locked) {
    this.editor?.setReadOnly(locked || !this.editable);
  }

  focus() {
    if (this.editing) {
      this.ensureEditor();
      this.editor.focus();
    } else {
      this.el.focus({ preventScroll: true });
    }
    this.tab.selectCell(this);
    this.el.scrollIntoView({ block: 'nearest' });
  }

  startEditing() {
    if (this.tab.locked || !this.editable) return;
    this.setEditing(true);
    this.focus();
  }

  /** Switch a text cell between its source and the rendered text. */
  setEditing(editing) {
    const showSource = this.isCode || editing;
    this.editing = showSource;
    if (this.editButton) this.editButton.textContent = editing ? 'Done' : 'Edit';
    this.editorEl.classList.toggle('hidden', !showSource);
    this.renderedEl.classList.toggle('hidden', showSource);

    if (showSource) {
      if (!this.isCode) this.ensureEditor();
      this.editor?.resize(true);
    } else {
      const source = this.source.trim() ? this.source : '*Empty text cell*';
      this.renderedEl.replaceChildren(createHtml(marked.parse(source)));
    }
  }

  // ── Running ──

  setWaiting(waiting) {
    if (waiting) this._setCount('*');
    else this._setCount(this.data.execution_count ?? ' ');
  }

  /** Start a run. The old outputs stay visible until there are new ones. */
  startRun(count) {
    this._running = true;
    this.outputsEl.style.minHeight = `${this.outputsEl.offsetHeight}px`;
    this.data.outputs = [];
    this.data.execution_count = count;
    this._setCount('*');
  }

  endRun() {
    this._inputEl?.remove();
    this._inputEl = null;
    this._setCount(this.data.execution_count);
    this.renderOutputs();
    this._running = false;
    this._releaseHeight();
  }

  /** Let the outputs shrink, once new images have their size. */
  async _releaseHeight() {
    const images = [...this.outputsEl.querySelectorAll('img')];
    if (images.length > 0) {
      await Promise.allSettled(images.map((image) => image.decode()));
    }
    if (!this._running) this.outputsEl.style.minHeight = '';
  }

  /** Show that this cell has not run since Python started. */
  clearCount() {
    this._setCount(' ');
  }

  _setCount(count) {
    if (this.isCode) this.countEl.textContent = `[${count}]`;
  }

  /** Add printed text to the outputs. */
  writeText(text) {
    let last = this.data.outputs.at(-1);
    if (last?.output_type !== 'stream') {
      last = { output_type: 'stream', name: 'stdout', text: '' };
      this.data.outputs.push(last);
    }

    if (last.text.length < MAX_TEXT_LENGTH) {
      last.text += text;
      this._scheduleRender();
    }
  }

  /** Add an output in the form that notebook files store. */
  addOutput(output) {
    if (output.output_type === 'execute_result') {
      output.execution_count = this.data.execution_count;
    }
    this.data.outputs.push(output);
    this._scheduleRender();
  }

  /**
   * Show a text field for a line of input.
   *
   * @returns {Promise<string>} Resolves with the line and its newline.
   */
  askInput() {
    return new Promise((resolve) => {
      const input = createElement('input', 'notebook-input');
      input.type = 'text';
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        const line = `${input.value}\n`;
        input.remove();
        this._inputEl = null;
        this.writeText(line);
        resolve(line);
      });

      this._inputEl = input;
      this.outputsEl.after(input);
      input.focus();
    });
  }

  _scheduleRender() {
    // Python prints one character at a time.
    this._renderRequest ??= requestAnimationFrame(() => this.renderOutputs());
  }

  renderOutputs() {
    if (this._renderRequest) cancelAnimationFrame(this._renderRequest);
    this._renderRequest = null;
    this.outputsEl.replaceChildren(...(this.data.outputs ?? []).map(createOutput));
  }

  destroy() {
    if (this._renderRequest) cancelAnimationFrame(this._renderRequest);
    this.editor?.destroy();
    this.el.remove();
  }
}
