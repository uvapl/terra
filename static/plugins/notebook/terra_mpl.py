"""Shows matplotlib figures in a notebook."""

from matplotlib.backend_bases import FigureManagerBase as FigureManager
from matplotlib.backends.backend_agg import FigureCanvasAgg as FigureCanvas

import terra_notebook


def show(*args, **kwargs):
    terra_notebook.show_figures()
