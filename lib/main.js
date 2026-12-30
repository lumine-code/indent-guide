const { CompositeDisposable } = require("lumine");
const { renderGuides, removeGuides } = require("./element");
const { getGuides, toGuides } = require("./guides");
const IndentCache = require("./indent-cache");
const { ContextPages, CONTEXT_ROWS } = require("./context-pages");
const prepareContext = require("./prepare-context");

// Keep a small window of real mounted rows on either side while the
// compositor advances independently. Reuse it through short reversals.
const EXTRA_ROWS = 12;

function guideWindow(element, layout, previous) {
  const first = layout?.firstScreenRow ?? element.getFirstVisibleScreenRow();
  const last = layout?.lastScreenRow ?? element.getLastVisibleScreenRow();
  const visible = { first, last };
  const layer = element.getVerticalScrollLayerLayout?.();
  if (!layer?.animated || first < layer.firstScreenRow || last > layer.lastScreenRow)
    return { first, last, visible };
  // When the renderer catches up after a long frame, the text timeline
  // may still show the last viewport. Cover its mounted rows through the
  // handoff. Cap the extra rows on each side even on a distant jump.
  const span = last - first + 1;
  const limit = Math.max(EXTRA_ROWS, span);
  if (
    previous &&
    previous.first >= layer.firstScreenRow &&
    previous.last <= layer.lastScreenRow &&
    previous.first <= Math.max(layer.firstScreenRow, first - 2) &&
    previous.last >= Math.min(layer.lastScreenRow, last + 2) &&
    previous.last - previous.first <= last - first + 2 * limit
  )
    return { first: previous.first, last: previous.last, visible, reserve: previous.reserve };
  const previousView = previous?.visible ?? visible;
  const distance = Math.max(
    Math.abs(previousView.first - first),
    Math.abs(previousView.last - last),
  );
  const reserve = Math.min(limit, Math.max(previous?.reserve ?? EXTRA_ROWS, distance + 2));
  return {
    first: Math.max(layer.firstScreenRow, first - reserve),
    last: Math.min(layer.lastScreenRow, last + reserve),
    visible,
    reserve,
  };
}

// Without folds, soft wrapping just repeats the same indentation. Analyze
// buffer rows once and only expand them when positioning visible guides.
function captureCursors(editor, element, cursorAware) {
  const { displayLayer } = editor;
  const { mappingGeneration, atomicSoftTabs } = displayLayer;
  const buffer = editor.getBuffer();
  const revision = buffer.getTextRevision();
  const tabLength = editor.getTabLength();
  const currentSelections = editor.captureSelectionState();
  const points = editor.getCursorBufferPositions();
  const folded = displayLayer.foldsMarkerLayer.getMarkerCount() > 0;
  const projected = folded ? displayLayer.translateBufferPositions(points) : points;
  const sameProjection = () =>
    element.isVisible() &&
    element.getModel() === editor &&
    editor.displayLayer === displayLayer &&
    displayLayer.mappingGeneration === mappingGeneration &&
    displayLayer.atomicSoftTabs === atomicSoftTabs &&
    editor.getTabLength() === tabLength &&
    editor.getBuffer() === buffer &&
    buffer.getTextRevision() === revision;
  return {
    folded,
    lastRow: projected.reduce((last, point) => Math.max(last, point.row), -1),
    positions: points.map((point, index) => ({
      row: projected[index].row,
      bufferRow: point.row,
      column: point.column,
      level: cursorAware ? null : Infinity,
    })),
    sameProjection,
    current: (aware) => aware === cursorAware && sameProjection() && currentSelections(),
  };
}

function guideSource(editor, task, indents) {
  const { startScreenRow, endScreenRow, cursors } = task;
  if (!cursors.folded) {
    let first = startScreenRow;
    let last = endScreenRow;
    let screenRows;
    if (editor.displayLayer.softWrapColumn !== Infinity) {
      const rows = editor.bufferRowsForScreenRows(startScreenRow, endScreenRow);
      first = rows[0];
      last = rows[endScreenRow - startScreenRow];
      if (last - first !== endScreenRow - startScreenRow) {
        // Include the exclusive end even for a viewport that starts and
        // ends inside the same wrapped row.
        screenRows = [startScreenRow];
        for (let i = 1; i <= endScreenRow - startScreenRow; i++) {
          if (rows[i] !== rows[i - 1]) screenRows.push(startScreenRow + i);
        }
        screenRows.push(endScreenRow + 1);
      }
    }
    return { first, last, screenRows, limit: indents.source.lineCount - 1 };
  }

  // Folds can hide a separating dedent. Query the actual screen projection
  // and stop at the first missing row without wrapping through EOF.
  const knownLast = Math.max(endScreenRow, cursors.lastRow);
  let mappedFrom = startScreenRow;
  let rows = editor.bufferRowsForScreenRows(mappedFrom, endScreenRow);
  const read = (screenRow, options) => {
    if (screenRow > knownLast) {
      if (editor.lineLengthForScreenRow(screenRow) == null) return 0;
      return indents.read(editor.bufferRowForScreenRow(screenRow), options);
    }
    if (screenRow < mappedFrom || screenRow >= mappedFrom + rows.length) {
      mappedFrom = screenRow - (screenRow % CONTEXT_ROWS);
      rows = editor.bufferRowsForScreenRows(
        mappedFrom,
        Math.min(knownLast, mappedFrom + CONTEXT_ROWS - 1),
      );
    }
    return indents.read(rows[screenRow - mappedFrom], options);
  };
  return { first: startScreenRow, last: endScreenRow, limit: Infinity, read, bufferRows: rows };
}

// While checking the distance to an offscreen cursor, retain its highlight
// only on overlapping edge segments. Always take geometry from the new rows.
function previewGuides(task, previous, guides) {
  const prior = previous?.guides ?? previous?.preview;
  const positions = task.cursors.positions;
  const sameHeads =
    prior &&
    (previous.cursors === task.cursors ||
      (previous.cursors.positions.length === positions.length &&
        positions.every(({ row, column, level }, index) => {
          const old = previous.cursors.positions[index];
          return old.row === row && old.column === column && old.level === level;
        })));
  const edges = new Map();
  if (sameHeads) {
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

// If the visible read itself yields after an edit, keep independently
// measured rows on both sides. Never reuse positions from the old text.
function cachedOutline(task, source, indents) {
  const { cursors, startScreenRow, minColumn, maxColumn } = task;
  const values = [];
  for (let row = source.first; row <= Math.min(source.last, source.limit); row++)
    values.push(indents.cachedIndent(source.bufferRows?.[row - source.first] ?? row));
  const heads = [];
  for (const cursor of cursors.positions) {
    if (cursor.row < source.first || cursor.row > source.last) continue;
    const level =
      cursor.level ?? indents.cursorLevel(cursor.bufferRow, cursor.column, { cachedOnly: true });
    if (level != null) heads.push({ row: cursor.row - source.first, level: Math.floor(level) });
  }
  return toGuides(values, heads, {
    rowOffset: startScreenRow,
    screenRows: source.screenRows,
    minColumn,
    maxColumn,
  });
}

/**
 * Indent Guide Package
 * Renders indentation guides with active line highlighting.
 */
module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "indent-guide",
      tips: [
        "The indentation guides enclosing the cursor are highlighted, so you always see which block you are in.",
      ],
    };
  },

  /**
   * Activates the package and sets up indent guide rendering for all editors.
   */
  activate() {
    const owner = {
      subscriptions: new CompositeDisposable(),
      elements: new Set(),
      indents: new WeakMap(),
      tasks: new Map(),
      rendering: new Set(),
    };
    this.owner = owner;
    this.disposables = owner.subscriptions;
    const retain = (resource) => {
      if (this.owner === owner) owner.subscriptions.add(resource);
      else resource.dispose();
    };
    retain(
      lumine.config.observe("indent-guide.cursorAwareActive", (value) => {
        if (this.owner !== owner) return;
        this.cursorAwareActive = value;
        this.updateAllEditors();
      }),
    );
    if (this.owner !== owner) return;
    retain(
      lumine.commands.add("lumine-workspace", {
        "indent-guide:toggle-cursor-aware-active": {
          description: "Highlight only the indent guide the cursor sits inside.",
          checked: () => Boolean(this.cursorAwareActive),
          didDispatch: () => {
            if (this.owner !== owner) return;
            this.cursorAwareActive = !this.cursorAwareActive;
            this.updateAllEditors();
          },
        },
      }),
    );
    if (this.owner !== owner) return;
    retain(
      lumine.workspace.observeTextEditors((editor) => {
        if (this.owner !== owner || !editor) {
          return;
        }
        const editorElement = lumine.views.getView(editor);
        if (!editorElement) {
          return;
        }
        const update = (layout) => {
          if (this.owner === owner && editor.isAlive())
            this.updateGuide(editor, editorElement, layout);
        };
        const cancelPending = () => {
          const task = owner.tasks.get(editor);
          if (task?.stopPreparation) {
            task.stopPreparation();
            task.prepareOnShow = true;
          }
          if (!task || task.guides) return;
          task.controller.abort();
          owner.tasks.delete(editor);
        };
        const subscriptions = new CompositeDisposable(
          editorElement.onDidLayoutVisibleLines(update),
          editor
            .getBuffer()
            .onDidApplyChanges((event) => owner.indents.get(editor)?.noteEdit(event)),
          editorElement.onDidDetach(cancelPending),
          editorElement.onDidChangeVisibility((visible) => {
            if (!visible) cancelPending();
          }),
          editor.onDidChangeGrammar(() => {
            if (this.owner !== owner) return;
            this.clearEditor(owner, editor, editorElement);
            this.updateGuide(editor, editorElement);
          }),
          editor.onDidDestroy(() => {
            subscriptions.dispose();
            owner.subscriptions.remove(subscriptions);
            this.clearEditor(owner, editor, editorElement);
          }),
        );
        owner.subscriptions.add(subscriptions);
      }),
    );
  },

  /**
   * Deactivates the package and removes all indent guides.
   */
  deactivate() {
    const owner = this.owner;
    this.owner = null;
    this.disposables = null;
    if (!owner) return;
    for (const task of owner.tasks.values()) task.controller.abort();
    owner.tasks.clear();
    for (const element of owner.elements) this.removeGuides(element);
    owner.elements.clear();
    owner.indents = new WeakMap();
    owner.subscriptions.dispose();
  },

  updateAllEditors() {
    if (!this.owner) return;
    lumine.workspace.getTextEditors().forEach((editor) => {
      const editorElement = lumine.views.getView(editor);
      if (editorElement) {
        this.updateGuide(editor, editorElement);
      }
    });
  },

  /**
   * Updates the indent guides for the visible portion of an editor.
   * @param {TextEditor} editor - The text editor
   * @param {Element} editorElement - The editor's DOM element
   * @param {Object} [layout] - The completed visible line layout, if called from a render.
   */
  updateGuide(editor, editorElement, layout) {
    const owner = this.owner;
    if (!owner || owner.rendering.has(editor) || editor.isDestroyed()) return;
    if (!editorElement.isVisible() || editorElement.getModel() !== editor) return;
    if (editor.getGrammar() === lumine.grammars.nullGrammar)
      return this.clearEditor(owner, editor, editorElement);
    const previous = owner.tasks.get(editor);
    const rowsToDraw = guideWindow(editorElement, layout, previous?.rowsToDraw);
    const { first, last } = rowsToDraw;
    const startScreenRow = Math.max(0, first - 1);
    // The last mounted row is inclusive. Only a trailing blank or an
    // offscreen cursor needs the next row, which can be arbitrarily long.
    const endScreenRow = last;
    if (endScreenRow < startScreenRow) return;
    const cellWidth = editor.getTabLength() * editor.getDefaultCharWidth();
    if (!(cellWidth > 0)) return;
    const scrollLeft = layout?.scrollLeft ?? editorElement.getScrollLeft();
    const minColumn = Math.max(0, Math.floor(scrollLeft / cellWidth) - 1);
    const maxColumn = Math.ceil((scrollLeft + editorElement.getWidth()) / cellWidth) + 1;
    const render = (guides) => {
      if (this.owner !== owner || editor.isDestroyed()) return;
      owner.rendering.add(editor);
      try {
        owner.elements.add(editorElement);
        renderGuides(editorElement, editor, guides);
      } finally {
        owner.rendering.delete(editor);
      }
    };
    const reuseCursors = previous?.cursors.current(this.cursorAwareActive);
    const sameWindow =
      previous &&
      previous.startScreenRow === startScreenRow &&
      previous.endScreenRow === endScreenRow &&
      previous.minColumn === minColumn &&
      previous.maxColumn === maxColumn;
    if (reuseCursors && sameWindow) {
      previous.rowsToDraw = rowsToDraw;
      if (previous.guides || previous.preview) render(previous.guides ?? previous.preview);
      if (previous.prepareOnShow) {
        previous.prepareOnShow = false;
        prepareContext(previous, editorElement, owner.indents.get(editor));
      }
      return;
    }
    previous?.controller.abort();
    const sameProjection = reuseCursors || previous?.cursors.sameProjection();
    const cursors = reuseCursors
      ? previous.cursors
      : captureCursors(editor, editorElement, this.cursorAwareActive);
    let indents = owner.indents.get(editor);
    if (!indents) owner.indents.set(editor, (indents = new IndentCache(editor)));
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
    owner.tasks.set(editor, task);
    const reuseOutline = sameProjection && sameWindow;
    const source =
      reuseOutline && !cursors.folded ? previous.source : guideSource(editor, task, indents);
    if (!cursors.folded) task.source = source;
    const publish = (value, preview = false) => {
      if (
        this.owner !== owner ||
        owner.tasks.get(editor) !== task ||
        task.controller.signal.aborted ||
        editor.isDestroyed()
      )
        return;
      if (!cursors.current(this.cursorAwareActive)) {
        owner.tasks.delete(editor);
        return;
      }
      if (preview) {
        if (!value.length && sameProjection) return;
        task.preview = previewGuides(task, previous, value);
        render(task.preview);
      } else {
        task.preview = null;
        task.guides = value;
        render(value);
        prepareContext(task, editorElement, indents);
      }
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
        pages: task.pages,
        readPage: cursors.folded
          ? null
          : (page, step, recent) => indents.readPage(page, step, recent),
        budgetMs: 4,
        view: editorElement.ownerDocument.defaultView,
        signal: task.controller.signal,
        cursorLevel: (row, column, options) =>
          indents.cursorLevel(row, Math.min(column, (maxColumn + 2) * indents.tabLength), options),
        onPreview: (value) => publish(value, true),
      },
    );
    if (guides?.then) {
      // Reproject only the overlap of a compatible outline while waiting.
      // A new revision, tab width or fold mapping invalidates that geometry.
      if (!task.preview) {
        if (sameProjection) task.preview = previous.guides ?? previous.preview;
        else if (previous) task.preview = cachedOutline(task, source, indents);
        render(task.preview ?? []);
      }
      guides.then(publish).catch((error) => {
        if (owner.tasks.get(editor) === task) owner.tasks.delete(editor);
        if (!task.controller.signal.aborted)
          console.error("Unable to compute indentation guides", error);
      });
    } else publish(guides);
  },

  clearEditor(owner, editor, element) {
    owner.tasks.get(editor)?.controller.abort();
    owner.tasks.delete(editor);
    owner.indents.delete(editor);
    if (owner.elements.delete(element)) this.removeGuides(element);
  },

  removeGuides,
};
