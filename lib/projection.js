const { CONTEXT_ROWS } = require("./context-pages");
const { toGuides } = require("./guides");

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

// If the visible read itself yields after an edit, keep independently
// measured rows on both sides. Never reuse positions from the old text.
function cachedOutline(task, source, indents) {
  const { cursors, startScreenRow, minColumn, maxColumn } = task;
  const values = [];
  for (let row = source.first; row <= Math.min(source.last, source.limit); row++)
    values.push(indents.cachedIndent(source.bufferRows?.[row - source.first] ?? row, 0));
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

module.exports = { guideWindow, captureCursors, guideSource, cachedOutline };
