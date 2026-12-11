import LangWorkerClient from '../../js/platforms/lang-worker-client.js';
import Terra from '../../js/terra.js';

/**
 * Names the worker that runs cells. No file has this extension, so the app
 * never loads the worker itself.
 */
export const NOTEBOOK_LANG = 'py-notebook';

/**
 * Runs the cells of one notebook in a Python worker of its own, which keeps
 * its variables until the kernel is stopped.
 */
export default class Kernel {
  /** Lists the cells waiting to run. */
  queue = [];

  /** Holds the cell that is running, or null. */
  cell = null;

  /** Counts the cells run since Python started. */
  count = 0;

  _endRun = null;

  /**
   * @param {object} options
   * @param {function} options.getFolder - Returns the folder the notebook is in.
   * @param {function} options.onRunEnded - Called after each cell.
   * @param {function} options.onStateChanged - Called when running starts or ends.
   * @param {function} options.onLoading - Called with a message while Python or
   * its packages load, and with null when that ends for any reason.
   * @param {function} options.onCellStarted - Called when a cell starts, after
   * loading.
   */
  constructor({ getFolder, onRunEnded, onStateChanged, onLoading, onCellStarted }) {
    this.getFolder = getFolder;
    this.onRunEnded = onRunEnded;
    this.onStateChanged = onStateChanged;
    this.onLoading = onLoading;
    this.onCellStarted = onCellStarted;
    this.client = this._createClient();
  }

  /** @returns {boolean} Whether a cell is running or waiting. */
  get busy() {
    return this.cell !== null;
  }

  _createClient() {
    const ignore = () => {};
    const write = (text) => this.cell?.writeText(text);

    return new LangWorkerClient({
      ...Terra.app.getLangWorkerHandlers(),
      onLoad: ignore,
      onReady: ignore,
      onRunStarted: ignore,
      onRunSnippetDone: ignore,
      onWrite: write,
      onWriteError: write,
      onRequestStdin: () => this.cell.askInput(),
      onRunEnded: (status) => this._endRun?.(status),
      onWorkerMessage: (msg) => {
        if (msg.id === 'notebookOutput') this.cell?.addOutput(msg.output);
        if (msg.id === 'notebookCellStarted') {
          this.onCellStarted();
          this._endLoading();
        }
      },
    });
  }

  /**
   * Run cells in order, after any that are already waiting. The first cell
   * that fails cancels the rest.
   *
   * @param {Cell[]} cells
   */
  async run(cells) {
    for (const cell of cells) {
      if (cell === this.cell || this.queue.includes(cell)) continue;
      cell.setWaiting(true);
      this.queue.push(cell);
    }

    if (this.busy) return;

    while (this.queue.length > 0) {
      this.cell = this.queue.shift();
      this.onStateChanged();

      const client = this.client;
      const status = await this._runCell(this.cell);

      if (client === this.client) this._endLoading();
      this.cell.endRun();
      // Stopping replaces the client.
      if (client !== this.client) this.cell.clearCount();
      if (status !== 0) {
        this._clearQueue();
        this.cell.el.scrollIntoView({ block: 'nearest' });
      }
      this.cell = null;
      this.onRunEnded();
    }

    this.onStateChanged();
  }

  async _runCell(cell) {
    const client = this.client;
    const ended = new Promise((resolve) => { this._endRun = resolve; });

    this.count += 1;
    cell.startRun(this.count);
    this._startLoading();

    try {
      await Terra.app.writeEditorsNow();
      const files = await Terra.app.vfs.getAllFiles();

      // Stopping replaces the client, and may happen during the awaits above.
      if (client === this.client) {
        const spec = { mode: 'cell', source: cell.source, name: `Cell [${this.count}]`, args: [] };

        // Not awaited, as it never returns when Python is stopped while loading.
        client.runCommand(NOTEBOOK_LANG, spec, this.getFolder(), files, '', false);
      }
    } catch (err) {
      cell.writeText(`Could not run this cell: ${err.message}\n`);
      return 1;
    }

    return ended;
  }

  /** Stop Python, which loses all variables. The next run starts it again. */
  stop() {
    const client = this.client;
    this.client = this._createClient();
    this.count = 0;
    this._endLoading();
    this._clearQueue();
    client.terminate();
    this._endRun?.(1);
  }

  _startLoading() {
    if (this.count === 1) {
      this.onLoading('Starting Python…');
      return;
    }

    // Most cells start at once, unless they need a package.
    this._loadingTimer = setTimeout(() => this.onLoading('Loading packages…'), 300);
  }

  _endLoading() {
    clearTimeout(this._loadingTimer);
    this.onLoading(null);
  }

  /** Forget a cell that is about to be deleted. */
  remove(cell) {
    this.queue = this.queue.filter((other) => other !== cell);
  }

  _clearQueue() {
    this.queue.forEach((cell) => cell.setWaiting(false));
    this.queue = [];
  }
}
