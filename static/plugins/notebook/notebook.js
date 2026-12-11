import { TerraPlugin } from '../../js/lib/plugin-manager.js';
import Terra from '../../js/terra.js';
import NotebookTab from './notebook.tab.js';
import { NOTEBOOK_LANG } from './kernel.js';

/**
 * Opens Jupyter notebooks (.ipynb) and runs their cells.
 */
export default class NotebookPlugin extends TerraPlugin {
  name = 'notebook';
  css = ['static/plugins/notebook/notebook.css'];

  onAppInit = () => {
    Terra.app.registerLangWorker(
      NOTEBOOK_LANG, 'static/plugins/notebook/notebook.worker.js', this.name);
    Terra.app.registerFileTab('ipynb', 'notebook', NotebookTab);
  }

  onLayoutLoaded = () => this._createButtons();

  onEditorShow = () => this._update();

  onEditorFocus = () => this._update();

  /** Add the notebook buttons to the main toolbar. */
  _createButtons() {
    const activeTab = () => {
      const editor = Terra.app.view.getActiveEditor();
      return editor instanceof NotebookTab ? editor : null;
    };

    const addButton = (id, text, action) => {
      this.createTermButtonRight({
        id: `notebook-${id}`,
        text,
        class: 'notebook-btn',
        onClick: () => {
          const tab = activeTab();
          if (tab) action(tab);
        },
        isAvailable: () => activeTab() !== null,
      });
    };

    addButton('restart', 'Restart', (tab) => tab.restart());
    $('#notebook-restart').attr('title', 'Stops Python and forgets all variables');
    addButton('add-code', '+ Code', (tab) => tab.addCell('code'));
    addButton('add-text', '+ Text', (tab) => tab.addCell('markdown'));

    this._update();
  }

  /**
   * Show the notebook buttons while a notebook is active, and hide the
   * terminal, as a notebook shows its own output.
   */
  _update() {
    const { view } = Terra.app;
    const active = view.getActiveEditor() instanceof NotebookTab;
    $('#toolbar').toggleClass('notebook-active', active);
    view.setOutputHidden(active);
    view.invalidateActions();
  }
}
