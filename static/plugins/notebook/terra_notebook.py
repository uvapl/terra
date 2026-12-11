"""Runs notebook cells for Terra's Python worker."""

import ast
import base64
import importlib
import io
import json
import linecache
import os
import re
import sys
import types

import terra_run

_MAGIC = re.compile(r"^[ \t]*%.*$", re.MULTILINE)

_REPRS = {
    "text/html": "_repr_html_",
    "text/markdown": "_repr_markdown_",
    "image/svg+xml": "_repr_svg_",
    "image/png": "_repr_png_",
    "image/jpeg": "_repr_jpeg_",
}

_main = types.ModuleType("__main__")
_emit = None


def start(emit):
    """Prepare for running cells.

    @param emit: is called with each output, as the JSON that notebook files
    store.
    """
    global _emit
    _emit = emit

    _main.display = display
    sys.modules["__main__"] = _main
    os.environ["MPLBACKEND"] = "module://terra_mpl"


def clean(source):
    """Blank out `%` commands, which only Jupyter knows."""
    try:
        ast.parse(source)
        return source
    except SyntaxError:
        return _MAGIC.sub("", source)


def run(source, name):
    """Run one cell.

    @param name: is shown in tracebacks as the name of the file.
    @returns the exit status.
    """
    source = clean(source)

    # Project files are copied in again for each run.
    importlib.invalidate_caches()

    # Makes tracebacks show the source lines. Without a modification time,
    # linecache does not look for the file.
    linecache.cache[name] = (len(source), None, source.splitlines(True), name)

    try:
        body, last = _compile(source, name)
    except SyntaxError as exc:
        # Python looks for the line on disk when it compiles a parsed cell.
        if exc.text is None and exc.lineno:
            exc.text = linecache.getline(name, exc.lineno)
        _emit_error(exc, None)
        return 1

    try:
        exec(body, _main.__dict__)
        if last is not None:
            value = eval(last, _main.__dict__)
            if value is not None and not source.rstrip().endswith(";"):
                _main._ = value
                _emit_data(value, "execute_result")
        show_figures()
    except SystemExit as exc:
        status, error = terra_run._from_system_exit(exc)
        if error:
            sys.stderr.write(error)
        return status
    except BaseException as exc:
        # Skips the frame of this function.
        _emit_error(exc, exc.__traceback__.tb_next)
        return 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()

    return 0


def _compile(source, name):
    """Split off a final expression, so its value can be shown."""
    tree = ast.parse(source, name)
    last = None

    if tree.body and isinstance(tree.body[-1], ast.Expr):
        expr = ast.Expression(tree.body.pop().value)
        last = compile(expr, name, "eval")

    return compile(tree, name, "exec"), last


def display(*values):
    """Show values the way a notebook shows the last line of a cell."""
    for value in values:
        _emit_data(value, "display_data")


def show_figures():
    """Show and close all open matplotlib figures."""
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return

    for number in plt.get_fignums():
        figure = plt.figure(number)
        plt.close(figure)
        _emit_data(figure, "display_data")


def _emit_output(output):
    # Keeps printed text and other outputs in order.
    sys.stdout.flush()
    sys.stderr.flush()
    _emit(json.dumps(output))


def _emit_data(value, output_type):
    _emit_output({
        "output_type": output_type,
        "data": _represent(value),
        "metadata": {},
    })


def _emit_error(exc, tb):
    text = terra_run._format_traceback(exc.with_traceback(tb))
    _emit_output({
        "output_type": "error",
        "ename": type(exc).__name__,
        "evalue": str(exc),
        "traceback": text.rstrip("\n").split("\n"),
    })


def _represent(value):
    """Give every form in which a value can be shown, by MIME type."""
    data = {"text/plain": repr(value)}

    figure = sys.modules.get("matplotlib.figure")
    if figure is not None and isinstance(value, figure.Figure):
        buffer = io.BytesIO()
        value.savefig(buffer, format="png", bbox_inches="tight")
        data["image/png"] = _encode(buffer.getvalue())

        # Otherwise the figure is shown again when the cell ends.
        sys.modules["matplotlib.pyplot"].close(value)
        return data

    # Classes have these methods too, but cannot be shown with them.
    if isinstance(value, type):
        return data

    for mime, method in _REPRS.items():
        function = getattr(value, method, None)
        content = function() if callable(function) else None
        # Jupyter also allows a pair of content and metadata.
        if isinstance(content, tuple):
            content = content[0]
        if isinstance(content, bytes):
            content = _encode(content)
        if isinstance(content, str):
            data[mime] = content

    return data


def _encode(content):
    return base64.b64encode(content).decode("ascii")
