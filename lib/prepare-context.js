const { CONTEXT_ROWS } = require("./context-pages");

const MIN_DISTANCE = 16384;
const MAX_DISTANCE = 524288;

// Only follow an active guide that reaches the viewport edge. Stop at
// the first separating dedent, costly row or change of editor state.
function prepareContext(task, element, indents) {
  const { source, cursors, guides, controller, pages } = task;
  if (
    !source ||
    source.limit < MIN_DISTANCE ||
    cursors.positions.length !== 1 ||
    !guides.length ||
    controller.signal.aborted
  )
    return;
  const cursor = cursors.positions[0].row;
  if (cursor < source.first || cursor > source.last) return;
  const directions = [];
  for (const step of [1, -1]) {
    const edge = step > 0 ? task.endScreenRow : task.startScreenRow;
    const row = step > 0 ? source.last + 1 : source.first - 1;
    const distance = step > 0 ? source.limit - row + 1 : row + 1;
    if (distance < MIN_DISTANCE) continue;
    const active = guides.find(
      (g) => g.active && g.point.row <= edge && g.point.row + g.length > edge,
    );
    if (active)
      directions.push({
        row,
        step,
        depth: active.point.column + 1,
        remaining: Math.min(distance, MAX_DISTANCE),
      });
  }
  if (!directions.length) return;
  const view = element.ownerDocument.defaultView;
  if (!view?.requestIdleCallback) return;
  const { signal } = controller;
  let id;
  const stop = () => {
    if (task.stopPreparation !== stop) return;
    if (id != null) view.cancelIdleCallback(id);
    signal.removeEventListener("abort", stop);
    task.stopPreparation = null;
  };
  const run = (deadline) => {
    id = null;
    if (
      task.stopPreparation !== stop ||
      signal.aborted ||
      !cursors.sameProjection() ||
      element.ownerDocument.defaultView !== view
    )
      return stop();
    const until = performance.now() + 1;
    for (let count = 0; count < 64 && directions.length && deadline.timeRemaining() > 0; count++) {
      const direction = directions.shift();
      const { row, step, depth, remaining } = direction;
      const page = pages.lookup(row, step, remaining, true) ?? {
        start: step > 0 ? row : row + 1 - CONTEXT_ROWS,
        end: step > 0 ? row + CONTEXT_ROWS : row + 1,
      };
      const cached = page.minimum != null;
      const complete = cached || indents.readPage(page, step) === true;
      if (task.stopPreparation !== stop) return;
      if (!cached && complete) pages.remember(page);
      direction.remaining -= page.end - page.start;
      if (complete && page.minimum >= depth && direction.remaining >= CONTEXT_ROWS) {
        direction.row = step > 0 ? page.end : page.start - 1;
        directions.push(direction);
      }
      if (performance.now() >= until) break;
    }
    if (directions.length) id = view.requestIdleCallback(run);
    else stop();
  };
  task.stopPreparation = stop;
  signal.addEventListener("abort", stop);
  id = view.requestIdleCallback(run);
}

module.exports = prepareContext;
