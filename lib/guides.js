const { Point } = require("lumine");
const { CONTEXT_ROWS: PAGE } = require("./context-pages");

function fillInNulls(indents) {
  const result = new Array(indents.length);
  let next = 0;
  for (let i = indents.length - 1; i >= 0; i--) {
    if (indents[i] !== null) next = Math.floor(indents[i]);
    result[i] = next;
  }
  return result;
}

// Open and close only the visible depths that change. A long block of
// constant indentation takes one pass regardless of how deep it is.
function toGuides(
  indents,
  cursorPositions,
  { minColumn = 0, maxColumn = Infinity, rowOffset = 0, screenRows } = {},
) {
  const values = fillInNulls(indents);
  const cursorMap = new Map();
  for (const { row, level } of cursorPositions) {
    if (row < 0 || row >= values.length) continue;
    let levels = cursorMap.get(row);
    if (!levels) cursorMap.set(row, (levels = new Set()));
    levels.add(Math.min(level + 1, values[row]));
  }
  const guides = [];
  const open = [];
  let lastCursor = -1;
  for (let row = 0; row <= values.length; row++) {
    const screenRow = screenRows?.[row] ?? rowOffset + row;
    const count = Math.max(0, Math.min(values[row] ?? 0, maxColumn + 1) - minColumn);
    while (open.length > count) {
      const guide = open.pop();
      guide.length = screenRow - guide.point.row;
      guide.stack = guide.point.row <= lastCursor;
    }
    while (open.length < count) {
      const point = new Point(screenRow, minColumn + open.length);
      const guide = { point, length: 0, active: false, stack: false };
      open.push(guide);
      guides.push(guide);
    }
    const levels = cursorMap.get(row);
    if (levels) {
      lastCursor = screenRow;
      for (const level of levels) {
        const guide = open[level - 1 - minColumn];
        if (guide) guide.active = true;
      }
    }
  }
  return guides;
}

function uniq(values) {
  return values.filter((value, index) => index === 0 || values[index - 1] !== value);
}

// Only publish a complete summary. A cancelled read, a separating dedent
// or the first support for a blank run can end the scan partway through.
function* scanPage(page, step, { pages, readPage }, threshold) {
  if (page.end - page.start > PAGE) {
    if (yield { page, step, wide: true }) {
      pages.remember(page);
      return;
    }
    // Keep the side nearest the viewport if the larger read did not
    // establish the exact minimum. The next iteration visits the rest.
    if (step > 0) page.end = page.start + PAGE;
    else page.start = page.end - PAGE;
  }
  if (readPage && (yield { page })) {
    pages.remember(page);
    return;
  }
  page.minimum = Infinity;
  for (
    let row = step > 0 ? page.start : page.end - 1;
    row >= page.start && row < page.end;
    row += step
  ) {
    const value = yield row;
    if (value === null) continue;
    const level = Math.floor(value);
    page.minimum = Math.min(page.minimum, level);
    if (page.first == null || row < page.first) {
      page.first = row;
      page.level = level;
    }
    if (level <= threshold) return;
  }
  pages.remember(page);
}

function* virtualIndent(row, lastRow, options) {
  for (let current = row; current <= lastRow; current++) {
    const page = options.pages?.lookup(
      current,
      1,
      lastRow - current + 1,
      Boolean(options.readPage) && current - row >= PAGE,
    );
    if (page) {
      if (page.minimum == null) yield* scanPage(page, 1, options, Infinity);
      if (page.first != null) return { row: page.first, indent: page.level };
      current = page.end - 1;
      continue;
    }
    const indent = yield current;
    if (indent !== null) return { row: current, indent };
  }
  return { row: lastRow + 1, indent: 0 };
}

function* cursorLevel(cursor) {
  if (cursor.level != null) return cursor.level;
  return Math.floor(yield { row: cursor.bufferRow ?? cursor.row, column: cursor.column });
}

function* invisibleStates(cursorPositions, start, lastRow, isAbove, options) {
  const active = new Set();
  if (isAbove ? start < 0 : start > lastRow) return { depth: 0, active };
  const cursorMap = new Map();
  for (const cursor of cursorPositions) {
    const { row } = cursor;
    if (isAbove ? row > start : row < start) continue;
    // A caret after the final LF cannot belong to any guide. In particular,
    // don't scan an entire new buffer before its initial reveal.
    if (row === lastRow && options.emptyLastRow) continue;
    let cursors = cursorMap.get(row);
    if (!cursors) cursorMap.set(row, (cursors = []));
    cursors.push(cursor);
  }
  const rows = [...cursorMap.keys()].sort((a, b) => (isAbove ? b - a : a - b));
  let stackDepth = 0,
    minimum = Infinity,
    nextCursor = 0;
  let supportRow = -1;
  let effective;
  const step = isAbove ? -1 : 1;
  for (let row = start; row >= 0 && row <= lastRow && nextCursor < rows.length; row += step) {
    // A downward lookahead already visited every blank before its support.
    if (!isAbove && row < supportRow) row = Math.min(rows[nextCursor], supportRow);
    // Never skip a cursor. Only completed pages are shared with later
    // scroll frames, including after cancellation.
    const page = options.pages?.lookup(
      row,
      step,
      (rows[nextCursor] - row) * step,
      Boolean(options.readPage),
    );
    if (page) {
      if (page.minimum == null) yield* scanPage(page, step, options, options.minColumn);
      minimum = Math.min(minimum, page.minimum);
      if (minimum <= options.minColumn) break;
      if (isAbove && page.first != null) {
        supportRow = page.first;
        effective = page.level;
      }
      row = isAbove ? page.start : page.end - 1;
      continue;
    }
    const indent = !isAbove && row < supportRow ? null : yield row;
    if (indent !== null) {
      supportRow = row;
      effective = Math.floor(indent);
      minimum = Math.min(minimum, effective);
    }
    if (minimum <= options.minColumn) break;
    if (rows[nextCursor] !== row) continue;
    nextCursor++;
    // Every cursor in a blank run inherits the same following indentation.
    // Keep only that boundary even for a column selection spanning many rows.
    if (supportRow < row) {
      const support = yield* virtualIndent(row + 1, lastRow, options);
      supportRow = support.row;
      effective = Math.floor(support.indent);
    }
    minimum = Math.min(minimum, effective);
    if (minimum <= options.minColumn) break;
    for (const cursor of cursorMap.get(row)) {
      const level = yield* cursorLevel(cursor);
      const depth = Math.min(level + 1, effective);
      if (
        depth >= 1 &&
        depth <= minimum &&
        depth - 1 >= options.minColumn &&
        depth - 1 <= options.maxColumn
      )
        active.add(depth - 1);
    }
    // The nearest connected head sets the stack. More distant cursors
    // can add active depths, but the running minimum can only decrease.
    stackDepth ||= minimum;
  }
  return { depth: stackDepth, active };
}

// A single visible head determines every highlight. Keep the existing
// outline and replace only the entries whose highlight actually changes.
function highlightCursor(guides, row, activeColumn) {
  let result = guides;
  for (let i = 0; i < guides.length; i++) {
    const guide = guides[i];
    const stack = row >= guide.point.row && row < guide.point.row + guide.length;
    const active = stack && activeColumn === guide.point.column;
    if (stack === guide.stack && active === guide.active) continue;
    if (result === guides) result = guides.slice();
    result[i] = { ...guide, stack, active };
  }
  return result;
}

function* guidePlan(visibleFrom, visibleTo, lastRow, cursorPositions, options) {
  const visibleLast = Math.min(visibleTo, lastRow);
  const first = options.rowOffset ?? 0;
  if (options.previous?.length === 0) return options.previous;
  if (options.previous && cursorPositions.length === 1) {
    const cursor = cursorPositions[0];
    if (cursor.row >= visibleFrom && cursor.row <= visibleLast) {
      const { indent } = yield* virtualIndent(cursor.row, lastRow, options);
      const level = yield* cursorLevel(cursor);
      const offset = cursor.row - visibleFrom;
      const row = options.screenRows?.[offset] ?? first + offset;
      return highlightCursor(options.previous, row, Math.min(level, Math.floor(indent) - 1));
    }
  }
  const indents = [];
  // A scroll refill usually overlaps the last viewport. Only missing
  // rows require a deadline check and a round trip through the reader.
  for (let row = visibleFrom; row <= visibleLast; row++) {
    const cached = options.cachedIndent?.(row);
    indents.push(cached === undefined ? yield row : cached);
  }
  options.indents = indents;
  const visibleCursors = [];
  options.visibleCursors = visibleCursors;
  for (const cursor of cursorPositions) {
    const row = cursor.row - visibleFrom;
    if (row >= 0 && cursor.row <= visibleLast)
      visibleCursors.push({ row, level: yield* cursorLevel(cursor) });
  }
  // Resolve the trailing blanks without adding an offscreen row to the
  // outline. Until then the other visible blocks can already be painted.
  if (indents.at(-1) === null)
    indents[indents.length - 1] = (yield* virtualIndent(visibleLast + 1, lastRow, options)).indent;
  const guides = toGuides(indents, visibleCursors, options);
  options.outline = guides;
  if (!guides.length) return guides;
  const last = options.screenRows
    ? options.screenRows.at(-1) - 1
    : first + visibleLast - visibleFrom;
  // Only a guide touching an edge can connect to a cursor outside it.
  let above, below;
  for (const guide of guides) {
    if (guide.point.row === first) {
      above ??= yield* invisibleStates(cursorPositions, visibleFrom - 1, lastRow, true, options);
      guide.active ||= above.active.has(guide.point.column);
      guide.stack ||= guide.point.column < above.depth;
    }
    if (last < guide.point.row + guide.length) {
      below ??= yield* invisibleStates(cursorPositions, visibleLast + 1, lastRow, false, options);
      guide.active ||= below.active.has(guide.point.column);
      guide.stack ||= guide.point.column < below.depth;
    }
  }
  return guides;
}

// A timer posted during opening can run after the first paint. Let the
// next animation frame finish a short tail if it arrives first. Retire
// both callbacks together, including when a newer layout takes over.
function nextSlice(view, signal) {
  if (!view) return new Promise((resolve) => setTimeout(resolve, 0));
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve) => {
    let done = false;
    const finish = (beforePaint) => {
      if (done) return;
      done = true;
      view.cancelAnimationFrame(frame);
      view.clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(beforePaint);
    };
    const cancel = () => finish(false);
    const frame = view.requestAnimationFrame(() => finish(true));
    const timer = view.setTimeout(cancel, 0);
    signal?.addEventListener("abort", cancel);
  });
}

function execute(plan, getIndent, options = {}) {
  const { signal, budgetMs = Infinity, cursorLevel, onPreview } = options;
  let previewed;
  const preview = () => {
    const available = options.outline ?? options.indents;
    if (!onPreview || !available || available === previewed) return;
    previewed = available;
    onPreview(options.outline ?? toGuides(options.indents, options.visibleCursors, options));
  };
  // A transient layout can precede a fold or a cursor reveal in the same
  // turn. Allow the two partial edge pages and one invalidated interior
  // page on a warm scan. Keep the cap on detailed batches, but let quick
  // prefix checks continue until the same per-slice deadline.
  let remaining = Number.isFinite(budgetMs) ? (options.pages?.size ? 3 : 2) * PAGE : Infinity;
  let batches = Number.isFinite(budgetMs) ? 4 : Infinity;
  let firstSlice = true;
  let step = plan.next(),
    deadline = performance.now() + budgetMs;
  const advance = () => {
    // Drop the short comparison window before yielding or changing tasks.
    let recent;
    while (!step.done) {
      signal?.throwIfAborted();
      if (step.value.page && !step.value.wide) batches--;
      else if (options.indents && typeof step.value === "number") remaining--;
      if (remaining < 0 || batches < 0 || performance.now() >= deadline) {
        const view = firstSlice && recent && options.outline ? options.view : null;
        firstSlice = false;
        remaining = batches = Infinity;
        preview();
        return nextSlice(view, signal).then((beforePaint) => {
          deadline = performance.now() + (beforePaint ? Math.min(1, budgetMs) : budgetMs);
          return advance();
        });
      }
      let value;
      if (typeof step.value === "number") {
        // Offscreen summaries can be reused at another horizontal offset
        // and must retain the exact minimum.
        value = getIndent(step.value, {
          deadline,
          signal,
          maxDepth: options.indents ? Infinity : options.maxColumn + 2,
        });
      } else if (step.value.page)
        value = options.readPage(
          step.value.page,
          step.value.step,
          step.value.wide ? (recent ??= []) : undefined,
        );
      else value = cursorLevel(step.value.row, step.value.column, { deadline, signal });
      if (value?.then) {
        firstSlice = false;
        remaining = batches = Infinity;
        preview();
        return value.then((result) => {
          signal?.throwIfAborted();
          step = plan.next(result);
          deadline = performance.now() + budgetMs;
          return advance();
        });
      }
      step = plan.next(value);
    }
    return step.value;
  };
  return advance();
}

function getGuides(visibleFrom, visibleTo, lastRow, cursorPositions, getIndent, options = {}) {
  const bounds = { minColumn: 0, maxColumn: Infinity, ...options };
  return execute(
    guidePlan(visibleFrom, visibleTo, lastRow, cursorPositions, bounds),
    getIndent,
    bounds,
  );
}

// Keep the standalone helpers' ordered array result without expanding
// every level for the renderer.
function* stateColumns(cursors, start, lastRow, above) {
  const { depth, active } = yield* invisibleStates(cursors, start, lastRow, above, {
    minColumn: 0,
    maxColumn: Infinity,
  });
  return {
    stack: Array.from({ length: depth }, (_, i) => i),
    active: [...active].sort((a, b) => a - b),
  };
}

function statesAboveVisible(cursors, start, getIndent, lastRow) {
  return execute(stateColumns(cursors, start, lastRow, true), getIndent);
}
function statesBelowVisible(cursors, start, getIndent, lastRow) {
  return execute(stateColumns(cursors, start, lastRow, false), getIndent);
}

module.exports = { toGuides, uniq, getGuides, statesAboveVisible, statesBelowVisible };
