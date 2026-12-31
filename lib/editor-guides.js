const { CompositeDisposable } = require("lumine");
const { renderGuides, removeGuides } = require("./element");
const { getGuides } = require("./guides");
const IndentCache = require("./indent-cache");
const { ContextPages } = require("./context-pages");
const prepareContext = require("./prepare-context");
const { guideWindow, captureCursors, guideSource, cachedOutline } = require("./projection");

// Only the same projection and selection can transfer edge highlights.
// A new dedent can split one previously active range into two blocks.
function previewGuides(task, prior, guides) {
  const edges = new Map();
  if (prior) {
    for (const old of prior) {
      if (!old.stack) continue;
      let column = edges.get(old.point.column);
      if (!column) edges.set(old.point.column, (column = []));
      column.push(old);
    }
  }
  // The pending scan updates the original guides in place.
  return guides.map((guide) => {
    const start = guide.point.row;
    const end = start + guide.length;
    if (!guide.stack && (start === task.startScreenRow || end > task.endScreenRow)) {
      const match = edges
        .get(guide.point.column)
        ?.find((old) => old.point.row < end && start < old.point.row + old.length);
      if (match) return { ...guide, active: match.active, stack: true };
    }
    return { ...guide };
  });
}

class EditorGuides {
  constructor(editor, element) {
    this.editor = editor;
    this.element = element;
    this.subscriptions = new CompositeDisposable();
  }

  observe(update, destroy) {
    const { editor, element } = this;
    const hide = () => this.suspend();
    this.subscriptions.add(
      element.onDidLayoutVisibleLines(update),
      editor.getBuffer().onDidApplyChanges((event) => this.edited(event)),
      element.onDidDetach(hide),
      element.onDidChangeVisibility((visible) => {
        if (!visible) hide();
      }),
      editor.onDidChangeGrammar(() => {
        if (this.disposed) return;
        if (editor.getGrammar() === lumine.grammars.nullGrammar) this.clear();
        else update();
      }),
      editor.onDidDestroy(destroy),
    );
  }

  edited(event) {
    if (!this.indents || this.indents.revision === this.editor.getBuffer().getTextRevision())
      return;
    this.indents.noteEdit(event);
    this.task?.controller.abort();
  }

  suspend() {
    const { task } = this;
    if (!task) return;
    if (task.stopPreparation) {
      task.stopPreparation();
      task.prepareOnShow = true;
    }
    if (!task.guides) this.cancel();
  }

  cancel() {
    const task = this.task;
    this.task = null;
    task?.controller.abort();
  }

  clear() {
    this.cancel();
    this.indents = null;
    removeGuides(this.element);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.subscriptions.dispose();
    this.clear();
  }

  render(guides) {
    this.rendering = true;
    try {
      renderGuides(this.element, this.editor, guides);
    } finally {
      this.rendering = false;
    }
  }

  update(cursorAware, layout) {
    const { editor, element, task: previous } = this;
    if (this.disposed || this.rendering || editor.isDestroyed()) return;
    if (!element.isVisible() || element.getModel() !== editor) return;
    if (editor.getGrammar() === lumine.grammars.nullGrammar) return this.clear();
    const rowsToDraw = guideWindow(element, layout, previous?.rowsToDraw);
    const { first, last } = rowsToDraw;
    const startScreenRow = Math.max(0, first - 1);
    // The last mounted row is inclusive. Only a trailing blank or an
    // offscreen cursor needs the next row, which can be arbitrarily long.
    const endScreenRow = last;
    if (endScreenRow < startScreenRow) return;
    const cellWidth = editor.getTabLength() * editor.getDefaultCharWidth();
    if (!(cellWidth > 0)) return;
    const scrollLeft = layout?.scrollLeft ?? element.getScrollLeft();
    const minColumn = Math.max(0, Math.floor(scrollLeft / cellWidth) - 1);
    const maxColumn = Math.ceil((scrollLeft + element.getWidth()) / cellWidth) + 1;
    const reuseCursors = previous?.cursors.current(cursorAware);
    const sameWindow =
      previous &&
      previous.startScreenRow === startScreenRow &&
      previous.endScreenRow === endScreenRow &&
      previous.minColumn === minColumn &&
      previous.maxColumn === maxColumn;
    if (reuseCursors && sameWindow) {
      previous.rowsToDraw = rowsToDraw;
      if (previous.guides || previous.preview) this.render(previous.guides ?? previous.preview);
      if (previous.prepareOnShow) {
        previous.prepareOnShow = false;
        prepareContext(previous, element, this.indents);
      }
      return;
    }
    this.cancel();
    const sameProjection = reuseCursors || previous?.cursors.sameProjection();
    const cursors = reuseCursors ? previous.cursors : captureCursors(editor, element, cursorAware);
    const indents = (this.indents ??= new IndentCache(editor));
    indents.prepare();
    const task = {
      rowsToDraw,
      startScreenRow,
      endScreenRow,
      minColumn,
      maxColumn,
      cursors,
      pages: !cursors.folded
        ? indents.contextPages
        : sameProjection
          ? previous.pages
          : new ContextPages(),
      controller: new AbortController(),
      guides: null,
    };
    this.task = task;
    const reuseOutline = sameProjection && sameWindow;
    const source =
      reuseOutline && !cursors.folded ? previous.source : guideSource(editor, task, indents);
    if (!cursors.folded) task.source = source;
    this.compute(task, source, previous, reuseOutline, cursorAware);
  }

  current(task, cursorAware) {
    if (this.task !== task || task.controller.signal.aborted) return false;
    if (!this.editor.isDestroyed() && task.cursors.current(cursorAware)) return true;
    this.cancel();
    return false;
  }

  compute(task, source, previous, reuseOutline, cursorAware) {
    const { indents, element } = this;
    const { cursors, minColumn, maxColumn, startScreenRow } = task;
    const prior = previous?.cursors === cursors ? (previous.guides ?? previous.preview) : null;
    const publish = (value) => {
      if (!this.current(task, cursorAware)) return;
      task.preview = null;
      task.guides = value;
      this.render(value);
      prepareContext(task, element, indents);
    };
    const guides = getGuides(
      source.first,
      source.last,
      source.limit,
      cursors.positions,
      source.read ?? indents.read,
      {
        minColumn,
        maxColumn,
        rowOffset: startScreenRow,
        screenRows: source.screenRows,
        emptyLastRow:
          cursors.lastRow === source.limit &&
          indents.source.lineStart(source.limit) === indents.source.length,
        previous: reuseOutline ? previous.guides : null,
        cachedIndent: cursors.folded ? null : (row) => indents.cachedIndent(row),
        pages: task.pages,
        readPage: cursors.folded
          ? null
          : (page, step, recent) => indents.readPage(page, step, recent),
        budgetMs: 4,
        view: element.ownerDocument.defaultView,
        signal: task.controller.signal,
        cursorLevel: (row, column, options) =>
          indents.cursorLevel(row, Math.min(column, (maxColumn + 2) * indents.tabLength), options),
        onPreview: (value) => {
          if (!this.current(task, cursorAware) || (!value.length && prior)) return;
          task.preview = previewGuides(task, prior, value);
          this.render(task.preview);
        },
      },
    );
    if (!guides?.then) return publish(guides);
    if (!task.preview && this.current(task, cursorAware)) {
      if (prior) task.preview = prior;
      else if (previous) task.preview = cachedOutline(task, source, indents);
      this.render(task.preview ?? []);
    }
    guides.then(publish).catch((error) => {
      if (task.controller.signal.aborted) return;
      if (this.task === task) this.cancel();
      console.error("Unable to compute indentation guides", error);
    });
  }
}

module.exports = EditorGuides;
