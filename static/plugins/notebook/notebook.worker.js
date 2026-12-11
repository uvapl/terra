import { API, setApiClass } from '../../js/platforms/py.worker.js';

/**
 * Runs notebook cells, keeping Python alive between them.
 */
class NotebookAPI extends API {
  constructor(options) {
    super(options);
    this.restartCallback = () => {};
  }

  async loadTerraModules() {
    await super.loadTerraModules();

    for (const name of ['terra_notebook', 'terra_mpl']) {
      const res = await fetch(new URL(`${name}.py`, import.meta.url));
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${name}.py`);
      this.pyodide.FS.writeFile(`/terra_lib/${name}.py`, await res.text(), { encoding: 'utf8' });
    }

    // Imported before user files can join sys.path and shadow it.
    this.runner = this.pyodide.pyimport('terra_notebook');
    this.runner.start((output) => {
      this.post({ id: 'notebookOutput', output: JSON.parse(output) });
    });
  }

  async _preloadPackages(spec) {
    try {
      await this.pyodide.loadPackagesFromImports(this.runner.clean(spec.source), {
        // Pyodide says "Loading ..." only when a package is not loaded yet.
        messageCallback: (message) => {
          if (message.startsWith('Loading ')) this.post({ id: 'notebookLoadingPackages' });
        },
        checkIntegrity: true,
      });
    } catch (err) {
      console.warn('Failed to load packages from imports:', err);
    }
  }

  _exec(spec) {
    this.post({ id: 'notebookCellStarted' });
    return { status: this.runner.run(spec.source, spec.name), error: null };
  }
}

setApiClass(NotebookAPI);
