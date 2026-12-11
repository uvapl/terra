import { getPartsFromPath, isImageExtension } from '../lib/helpers.js';
import BaseAPI from './base-api.js';
import { loadPyodide } from '../../wasm/py/pyodide.mjs';

const HOME_DIR = '/home/pyodide';

export class API extends BaseAPI {
  pyodide = null;

  constructor(options) {
    super(options);
    this.post = options.post;
    this.hostRead = options.hostRead;
    this.sharedMem = options.sharedMem;
    this.newOrModifiedFilesCallback = options.newOrModifiedFilesCallback;
    this.deletedFilesCallback = options.deletedFilesCallback;
    this.runSnippetCallback = options.runSnippetCallback;
    this.restartCallback = options.restartCallback;

    this.initPyodide();
  }

  /**
   * Initialise pyodide and load custom python modules.
   */
  initPyodide() {
    loadPyodide({
      indexURL: '../../wasm/py/',
      stdout: this.hostWrite,
      stdin: this.stdinHandler,

      // Disable buffering, needed when the user uses the end kwarg:
      //     -> print('..', end='')
      args: ['-u'],
    }).then(async (pyodide) => {
      this.pyodide = pyodide;

      // By default, pyodide uses batch mode, which only flushes data when a
      // newline character is received. We override the options to use raw
      // mode, which gets triggered on every byte the stdout receives. That's
      // why we feed each byte into a streaming TextDecoder.
      const stdoutDecoder = new TextDecoder('utf-8');
      this.pyodide.setStdout({
        raw: (byte) => {
          const text = stdoutDecoder.decode(new Uint8Array([byte]), { stream: true });
          if (text) this.hostWrite(text);
        },
        isatty: true
      });

      // stderr is raw-decoded the same way, and goes to the same place as
      // stdout so the two stay in order on the terminal.
      const stderrDecoder = new TextDecoder('utf-8');
      this.pyodide.setStderr({
        raw: (byte) => {
          const text = stderrDecoder.decode(new Uint8Array([byte]), { stream: true });
          if (text) this.hostWrite(text);
        },
        isatty: true
      });

      // Import some basic modules.
      this.pyodide.runPython('import io, sys');

      // Pyodide sets the sys path to /home/pyodide, but native python has this
      // set to an empty string. This allows for relative imports.
      // @see https://github.com/pyodide/pyodide/discussions/5629#discussioncomment-13107855
      this.pyodide.runPython('sys.path[0] = ""');

      // Get pyodide's Python version.
      const pyVersion = this.pyodide.runPython("sys.version.split(' ')[0]");
      console.log(`Started Python v${pyVersion}`);

      // Keep mypy's cache out of the project tree.
      this.pyodide.runPython(
        "import os; os.environ['MYPY_CACHE_DIR'] = '/tmp/terra-mypy-cache'");

      // Load Terra's own Python helper modules.
      await this.loadTerraModules();

      // Import the runner before user files can join sys.path and shadow it.
      this.pyodide.runPython('import terra_run');

      this.readyCallback();
    });
  }

  /**
   * Write Terra's bundled Python helper modules into the virtual filesystem and
   * put them on sys.path, so user code and button configs can import them.
   */
  async loadTerraModules() {
    const modules = ['terra_doctest', 'terra_run'];
    const dir = '/terra_lib';

    try {
      this.pyodide.FS.mkdir(dir);
    } catch (err) {
      // Directory already exists; ignore.
    }

    for (const name of modules) {
      try {
        const url = new URL(`../../wasm/py/terra/${name}.py`, import.meta.url);
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const source = await res.text();
        this.pyodide.FS.writeFile(`${dir}/${name}.py`, source, { encoding: 'utf8' });
      } catch (err) {
        console.warn(`Failed to load Terra Python module "${name}":`, err);
      }
    }

    this.pyodide.runPython(`import sys; sys.path.append(${JSON.stringify(dir)})`);
  }

  stdinHandler = () => {
    this.hostRead();
    Atomics.wait(new Int32Array(this.sharedMem.buffer), 0, 0);

    let str = '';

    // Read the value stored in memory.
    const sharedMem = new Uint8Array(this.sharedMem.buffer);
    for (let i = 0; i < sharedMem.length; i++) {
      if (sharedMem[i] === 0) {
        // Null terminator found, terminate the loop.
        break;
      }

      str += String.fromCharCode(sharedMem[i]);
    }

    // Clean shared memory.
    sharedMem.fill(0);

    // Pyodide reads '' as an empty line; only undefined means end of input.
    // Terminal lines always end in a newline, so '' only occurs at the end of
    // redirected input.
    return str === '' ? undefined : str;
  }

  /**
   * Writes a list of files to pyodide's virtual filesystem.
   *
   * Returns the modification time of each file as written, which is the
   * baseline `checkForNewFiles` compares against afterwards to see what the
   * program touched. A per-file timestamp is used rather than one taken at the
   * start of the run because Emscripten's timestamps have millisecond
   * resolution: writing these files and starting the run usually land in the
   * same millisecond, so a single start time would mark every file as modified
   * and write the whole project back on every run.
   *
   * @param {array} files - The files to write to the filesystem.
   * @returns {Map<string, number>} File path to its modification time.
   */
  writeFilesToVirtualFS(files) {
    const baseline = new Map();

    for (const file of files) {
      if (file.path.includes('/')) {
        // Create the parent folders.
        const parentFolders = file.path.split("/").slice(0, -1);
        for (let i = 0; i < parentFolders.length; i++) {
          const folderpath = parentFolders.slice(0, i + 1).join("/");
          // Check if the folder already exists.
          if (!this.directoryExists(folderpath)) {
            this.pyodide.FS.mkdir(folderpath);
          }
        }
      }

      // Put each file in the virtual file system.
      if (file.content instanceof ArrayBuffer) {
        this.pyodide.FS.writeFile(file.path, new Uint8Array(file.content));
      } else if (file.content) {
        this.pyodide.FS.writeFile(file.path, file.content, { encoding: 'utf8' });
      } else {
        // An empty file still has to exist here.
        // Pyodide rejects '' on the utf8 path, so write zero bytes instead.
        this.pyodide.FS.writeFile(file.path, new Uint8Array(0));
      }

      baseline.set(file.path, this.pyodide.FS.stat(file.path).mtime.getTime());
    }

    return baseline;
  }

  /**
   * Delete a list of files from pyodide's virtual filesystem.
   *
   * @param {array} files - The files to delete from the filesystem.
   */
  deleteFilesFromVirtualFS(files) {
    // Ensure that we always operate from the home directory.
    this.pyodide.FS.chdir(HOME_DIR);

    // Since new files can be created when a python file is executed, we just
    // gather all parent directories and then delete their files, followed by
    // deleting the folder itself, going bottom-up direction.
    const parentFolderPaths = this.getParentFolderPaths(files);

    for (const folderpath of parentFolderPaths) {
      this.removeTree(folderpath);
    }

    // Finally, delete all the files inside the home directory.
    const rootFilePaths = this.pyodide.FS.readdir(HOME_DIR);
    for (const filepath of rootFilePaths) {
      if (this.fileExists(filepath)) {
        this.pyodide.FS.unlink(filepath);
      }
    }
  }

  /**
   * Delete a folder and everything below it.
   *
   * @param {string} folderpath - The folder to remove.
   */
  removeTree(folderpath) {
    if (!this.directoryExists(folderpath)) return;

    for (const name of this.pyodide.FS.readdir(folderpath)) {
      if (name === '.' || name === '..') continue;

      const path = `${folderpath}/${name}`;
      if (this.fileExists(path)) {
        this.pyodide.FS.unlink(path);
      } else {
        // A run can leave folders behind that were not part of the input,
        // e.g. __pycache__; rmdir only accepts an empty folder.
        this.removeTree(path);
      }
    }

    this.pyodide.FS.rmdir(folderpath);
  }

  /**
   * Get all the parent folder paths of the given list of files, sorted by how
   *  many subfolders they have.
   *
   * @param {array} files - List of files to get the parent folder paths from.
   * @returns {array} List of strings containing the parent folder paths.
   */
  getParentFolderPaths(files) {
    const parentFolderPaths = [];

    // Gather all parent folder paths.
    for (const file of files) {
      if (file.path.includes('/')) {
        const parentFolderPath = file.path.split('/').slice(0, -1).join('/');
        if (!parentFolderPaths.includes(parentFolderPath)) {
          parentFolderPaths.push(parentFolderPath);
        }
      }
    }

    // Sort the parent folders based on how many subfolders they have.
    // Example: '/dir1/dir2/dir3' -> ['dir1', 'dir2', 'dir3'] -> len = 3
    parentFolderPaths.sort((a, b) => {
      const aCount = a.split('/').length;
      const bCount = b.split('/').length;
      if (aCount < bCount) return 1;
      if (aCount > bCount) return -1;
      return 0;
    });

    return parentFolderPaths;
  }

  /**
   * Check if a given folderpath exists in the pyodide filesystem.
   *
   * @param {string} folderpath - The folderpath to check.
   * @returns {boolean} True if the path exists, false otherwise.
   */
  directoryExists(folderpath) {
    try {
      const stat = this.pyodide.FS.stat(folderpath);
      return this.pyodide.FS.isDir(stat.mode);
    } catch (err) {
      return false;
    }
  }

  /**
   * Check if a given filepath exists in the pyodide filesystem.
   *
   * @param {string} filepath - The filepath to check.
   * @returns {boolean} True if the path exists, false otherwise.
   */
  fileExists(filepath) {
    try {
      const stat = this.pyodide.FS.stat(filepath);
      return this.pyodide.FS.isFile(stat.mode);
    } catch (err) {
      return false;
    }
  }

  /**
   * Get the content of a file in the pyodide filesystem.
   *
   * @param {string} filepath - The path of the file to read.
   * @returns {string} The content of the file.
   */
  getFileContent(filepath) {
    let content = null;

    if (isImageExtension(filepath)) {
      content = this.pyodide.FS.readFile(filepath).buffer;
    } else {
      content = this.pyodide.FS.readFile(filepath, { encoding: 'utf8' });
    }

    return content;
  }

  /**
   * Finds files that were deleted when running Python code.
   *
   * @param {*} files
   * @returns list of deleted files
   */
  checkForDeletedFiles(files) {
    return files
      .filter((f) => !this.fileExists(f.path))
      .map((f) => f.path);
  }

  /**
   * Check which files the program created or changed, by comparing the
   * filesystem against the baseline recorded when the files were written in.
   *
   * @param {array} files - The files passed to runUserCode, used to know which
   * folders to look in.
   * @param {Map<string, number>} baseline - From writeFilesToVirtualFS.
   */
  checkForNewFiles(files, baseline) {
    const parentFolderPaths = this.getParentFolderPaths(files);
    const newFiles = [];

    // Iterate bottom-up over the parent folders and read all filenames inside
    // the coresponding folder. Then, check if any of those files exist inside
    // the `files` parameter. If not, it's a new file.
    for (const folderpath of parentFolderPaths) {
      const subFolderFilePaths = this.pyodide.FS.readdir(folderpath);
      for (const filename of subFolderFilePaths) {
        const filepath = `${folderpath}/${filename}`;

        if (this.fileExists(filepath)) {
          const isNewFile = !baseline.has(filepath);
          const stat = this.pyodide.FS.stat(filepath);
          const isModified =
            !isNewFile && baseline.get(filepath) !== stat.mtime.getTime();

          if (isNewFile || isModified) {
            const content = this.getFileContent(filepath);
            newFiles.push({ name: filename, path: filepath, content });
          }
        }
      }
    }

    // Finally, check for new files in the home directory.
    const subFolderFilePaths = this.pyodide.FS.readdir(HOME_DIR);
    for (const filepath of subFolderFilePaths) {
      if (this.fileExists(filepath)) {
        const isNewFile = !baseline.has(filepath);
        const stat = this.pyodide.FS.stat(filepath);
        const isModified =
          !isNewFile && baseline.get(filepath) !== stat.mtime.getTime();

        if (isNewFile || isModified) {
          const content = this.getFileContent(filepath);
          newFiles.push({ name: filepath, path: filepath, content });
        }
      }
    }

    return newFiles;
  }

  /**
   * Run the active tab and print the output to the terminal.
   *
   * @param {object} data - The data object coming from the worker.
   * @param {string} data.activeTabPath - The active tab's absolute file path.
   * @param {array} data.vfsFiles - List of all file objects from the VFS, each
   * containing the filename and content of the corresponding editor tab.
   */
  async runUserCode({ activeTabPath, vfsFiles }) {
    const hasParent = activeTabPath.includes('/');
    const { name, parentPath } = getPartsFromPath(activeTabPath);
    const filename = hasParent ? name : activeTabPath;

    // Running a file runs it from its own folder, as there is no other
    // working directory to speak of.
    return this._runProgram({
      spec: { mode: 'script', target: activeTabPath, args: [], argv0: filename },
      cwd: hasParent ? parentPath : '',
      vfsFiles,
      cmdline: `python3 ${filename}`,
    });
  }

  /**
   * Run a command line the user typed in the shell.
   *
   * @param {object} data - The data object coming from the worker.
   * @param {object} data.spec - What to run, see terra_run.main().
   * @param {string} data.cwd - The working directory, relative to the home
   * directory.
   * @param {array} data.vfsFiles - List of all file objects from the VFS.
   * @param {string} data.cmdline - The command as typed, for the echo.
   */
  async runCommand({ spec, cwd, vfsFiles, cmdline }) {
    return this._runProgram({ spec, cwd, vfsFiles, cmdline });
  }

  /**
   * Run one program and hand back whatever it changed on disk.
   *
   * @param {object} options - spec, cwd, vfsFiles and cmdline, see runCommand().
   */
  async _runProgram({ spec, cwd, vfsFiles, cmdline }) {
    // Echo before the filesystem work below, so the command line shows up
    // immediately and any pause happens after it rather than before it.
    this.hostWriteCmd(cmdline);

    // Keep track of original file modification times.
    let baseline = new Map();

    // Anything that stops the run before python reports a status of its own
    // counts as a failure.
    let exitCode = 1;

    try {
      // Ensure that we always operate from the home directory as a fresh start.
      this.pyodide.FS.chdir(HOME_DIR);

      baseline = this.writeFilesToVirtualFS(vfsFiles);

      if (cwd) {
        this.pyodide.FS.chdir(cwd);
      }

      await this._preloadPackages(spec, vfsFiles, cwd);

      const { status, error } = this._exec(spec);
      exitCode = status;
      if (error) {
        this.hostWrite(error);
      }
    } finally {
      try {
        // Ensure that we always operate from the home directory, because the
        // cwd might have changed during execution.
        this.pyodide.FS.chdir(HOME_DIR);

        const newFiles = this.checkForNewFiles(vfsFiles, baseline);
        const deletedPaths = this.checkForDeletedFiles(vfsFiles);

        this.deleteFilesFromVirtualFS(vfsFiles);

        if (newFiles.length > 0) {
          this.newOrModifiedFilesCallback(newFiles);
        }

        if (deletedPaths.length > 0) {
          this.deletedFilesCallback(deletedPaths);
        }
      } catch (err) {
        // The run itself is done, so a failure here must not keep the app
        // waiting for the callbacks below.
        console.error('Failed to clean up after the run:', err);
      }

      this.runUserCodeCallback(exitCode);
      this.restartCallback();
    }
  }

  /**
   * Load the wheels the program is going to need.
   *
   * @param {object} spec - What is about to run, see terra_run.main().
   * @param {array} vfsFiles - List of all file objects from the VFS.
   * @param {string} cwd - The working directory, relative to the home directory.
   */
  async _preloadPackages(spec, vfsFiles, cwd) {
    const sources = [];

    if (spec.mode === 'module') {
      // The module itself is only named, never imported in code we can scan.
      sources.push(`import ${spec.target.split('.')[0]}`);
    }

    // A tool imports the files it is pointed at, so their imports count too.
    // Only a script target is already a project path; arguments are the
    // program's own business and relative to where it runs.
    const paths = spec.args
      .filter((arg) => arg.endsWith('.py'))
      .map((arg) => (cwd ? `${cwd}/${arg}` : arg));

    if (spec.mode === 'script') {
      paths.push(spec.target);
    }

    for (const path of paths) {
      const file = vfsFiles.find((f) => f.path === path);
      if (file) sources.push(file.content);
    }

    for (const source of sources) {
      try {
        await this.pyodide.loadPackagesFromImports(source, {
          messageCallback: () => {},
          checkIntegrity: true,
        });
      } catch (err) {
        console.warn('Failed to load packages from imports:', err);
      }
    }
  }

  /**
   * Execute a spec through Terra's runner module.
   *
   * @param {object} spec - What to run, see terra_run.main().
   * @returns {{ status: number, error: ?string }} The exit status, and the
   * message to print when the program failed.
   */
  _exec(spec) {
    // A script is named by its path in the project, which lives under the
    // home directory here.
    const payload = spec.mode === 'script'
      ? { ...spec, target: `${HOME_DIR}/${spec.target}` }
      : spec;

    // JSON both ways: a JS object would arrive in Python as a proxy that has
    // to be destroyed by hand.
    const result = this.pyodide.pyimport('terra_run').main(JSON.stringify(payload));
    return JSON.parse(result);
  }

  /**
   * Run a given command with the given files.
   *
   * @param {object} data - The data object coming from the worker.
   * @param {string} data.selector - Contains the button selector, which is
   * solely needed for the callback to enable the button after the code ran.
   * @param {string} activeTabName - The name of the active editor tab.
   * @param {array} data.cmd - A list of python commands to execute.
   * @param {array} data.files - List of objects, each containing the filename
   * and content of the corresponding editor tab.
   */
  async runSnippet({ selector, activeTabName, cmd, files }) {
    try {
      this.writeFilesToVirtualFS(files);

      // Replace <filename> placeholder with the active editor tab name.
      const moduleName = activeTabName.replace('.py', '');
      cmd = cmd.map((line) => line.replace('<filename>', moduleName));

      const error = await this.run(cmd, activeTabName);
      if (error) {
        this.hostWrite(error);
      }
    } finally {
      this.runSnippetCallback(selector);
      this.restartCallback();
    }
  }

  /**
   * Format the pyodide error message.
   *
   * @param {string} msg - The error message.
   * @param {string} activeTabName - The filename of the active editor tab.
   * @returns {str} Filtered error message.
   */
  formatErrorMsg(msg, activeTabName) {
    // When running e.g. "print(x)" where x is undefined, Pyodide prepends its
    // own internal frames from `_pyodide/_base.py` (which run the user's code
    // via eval) before the user's actual frame:
    //
    //     Traceback (most recent call last):
    //       File "/lib/python314.zip/_pyodide/_base.py", line 523, in eval_code
    //         .run(globals, locals)
    //          ~~~^^^^^^^^^^^^^^^^^
    //       File "/lib/python314.zip/_pyodide/_base.py", line 357, in run
    //         coroutine = eval(self.code, globals, locals)
    //       File "<exec>", line 1, in <module>
    //       NameError: name 'x' is not defined
    //
    // while regular Python shows the following:
    //
    //     Traceback (most recent call last):
    //       File "/Users/<user>/terra/src/example.py", line 1, in <module>
    //         print(x)
    //               ^
    //     NameError: name 'x' is not defined
    //
    // The number of internal frame lines changes between Python versions, so we
    // don't slice a fixed count. Instead we keep the "Traceback" header and
    // everything from the user's first frame (the "<exec>" wrapper) onwards,
    // dropping the internal `_pyodide/_base.py` frames in between.
    msg = msg.split('\n');
    const userFrame = msg.findIndex((line, i) => i > 0 && line.includes('File "<exec>"'));
    if (userFrame !== -1) {
      msg = [msg[0]].concat(msg.slice(userFrame));
    }

    // Furthermore, apply line postprocessing.
    msg = msg.map((line, index) => {
      // Do not alter the last line, as the user can control this output.
      if (index === msg.length - 2) return line;

      // Replace "<exec>" with the active tab's filename.
      line = line.replace('<exec>', activeTabName);

      // Remove `/home/pyodide` prefix when an error occurs in an imported file.
      // Unfiltered output will look like this:
      //
      //     Traceback (most recent call last):
      //       File "main.py", line 3, in <module>
      //       File "/home/pyodide/helpers.py", line 2, in say_hello
      //         print(x)
      //               ^
      //     NameError: name 'x' is not defined
      line = line.replace(/File "\/home\/pyodide\/(.+?\.py)"/, 'File "$1"');

      return line;
    });

    return msg.join('\n');
  }

  /**
   * Run a string or an array of python code.
   *
   * @example run("print('Hello World!')"
   * @example run(["print('Hello World!')", "print('Hello World 2!')"]
   *
   * @param {string} code - The python code to run.
   * @param {string} activeTabName - The filename of the active editor tab.
   * @returns {Promise<string|undefined>} The error message or undefined.
   */
  async run(code, activeTabName) {
    if (!Array.isArray(code)) {
      code = code.split('\n')
    }

    // Gather the current globals (i.e. vars, funcs, classes).
    const globals = this.pyodide.globals.get('dict')();

    // Allow the user to run code in the __main__ scope.
    globals.set('__name__', '__main__');

    try {
      const rendered_code = code.join('\n')

      // Lazy-load any packages the code imports (numpy, pandas, matplotlib,
      // pytest, checkpy, ...) from the self-hosted lockfile before running. If a
      // package fails to load we still run the code, letting Python raise a
      // clean ModuleNotFoundError rather than swallowing the failure here.
      //
      // messageCallback is silenced so Pyodide's "Loading <pkg>..." progress
      // lines don't clutter the user's terminal. checkIntegrity must be set
      // explicitly here: passing an options object drops the default that would
      // otherwise keep the wheel hash verification enabled.
      try {
        await this.pyodide.loadPackagesFromImports(rendered_code, {
          messageCallback: () => {},
          checkIntegrity: true,
        });
      } catch (err) {
        console.warn('Failed to load packages from imports:', err);
      }

      // Use matplotlib's Agg backend for static images.
      if (rendered_code.includes("matplotlib")) {
        this.pyodide.runPython("import matplotlib; matplotlib.use('Agg')");
      }

      // Most of the output will end up in the raw stdout handler defined
      // earlier, but some output will still end up in the console, which
      // generally happens solely for config buttons.
      const result = this.pyodide.runPython(rendered_code, { globals, locals: globals });
      if (result) {
        this.hostWrite(result);
      }
    } catch (err) {
      // When the error starts with Traceback, the error is from the code that
      // was executed. Otherwise, it's an internal error within the codebase.
      if (err.message.startsWith('Traceback')) {
        return this.formatErrorMsg(err.message, activeTabName);
      }
    } finally {
      // Clear the globals after the code has run such that the next execution
      // will be called with a clean state.
      globals.destroy();
    }
  }
}

// =============================================================================
// Worker message handling.
// =============================================================================

let api;
let ApiClass = API;

/**
 * Let a worker script that imports this one run a subclass of API.
 *
 * @param {function} cls
 */
export function setApiClass(cls) {
  ApiClass = cls;
}

const onAnyMessage = async event => {
  // Whether or not a fake prompt + command is echoed on the terminal
  if (api) api.echoCmd = event.data.data?.echoCmd !== false;

  switch (event.data.id) {
    case 'constructor':
      const { port, sharedMem } = event.data.data;
      port.onmessage = onAnyMessage;
      api = new ApiClass({
        sharedMem,

        post(message) {
          port.postMessage(message);
        },

        hostWrite(s) {
          port.postMessage({ id: 'write', data: s });
        },

        hostRead() {
          port.postMessage({ id: 'readStdin' });
        },

        readyCallback() {
          port.postMessage({ id: 'ready' });
        },

        newOrModifiedFilesCallback(newOrModifiedFiles) {
          port.postMessage({
            id: 'newOrModifiedFilesCallback',
            newOrModifiedFiles
          });
        },

        deletedFilesCallback(deletedPaths) {
          port.postMessage({
            id: 'deletedFilesCallback',
            deletedPaths
          });
        },

        runUserCodeCallback(exitCode = 0) {
          port.postMessage({ id: 'runUserCodeCallback', exitCode });
        },

        runSnippetCallback(selector) {
          port.postMessage({ id: 'runSnippetCallback', selector });
        },

        restartCallback() {
          port.postMessage({ id: 'restartWorker' });
        }
      });
      break;

    case 'runSnippet':
      api.runSnippet(event.data.data);
      break;

    case 'runUserCode':
      api.runUserCode(event.data.data);
      break;

    case 'runCommand':
      api.runCommand(event.data.data);
      break;
  }
};

self.onmessage = onAnyMessage;
