// Cache for DOM references per editor
const editorCache = new WeakMap();

function getEditorCache(editorElement) {
  const previous = editorCache.get(editorElement);
  if (previous?.container.isConnected && editorElement.contains(previous.container))
    return previous;
  if (previous) removeGuides(editorElement);
  const viewport = editorElement.querySelector(".scroll-view");
  if (!viewport) return;
  const container = editorElement.ownerDocument.createElement("div");
  container.className = "indent-guide-layer";
  container.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden";
  viewport.appendChild(container);
  const cache = { container, guideElements: [], segments: [], painted: [], binding: null };
  editorCache.set(editorElement, cache);
  return cache;
}

function removeGuides(editorElement) {
  const cache = editorCache.get(editorElement);
  if (!cache) return;
  editorCache.delete(editorElement);
  cache.binding?.dispose();
  cache.container.remove();
}

function styleGuide(element, segment, previous) {
  const { top, left, height, guide } = segment;
  const { stack, active } = guide;
  if (previous?.guide.stack !== stack) element.classList.toggle("indent-guide-stack", stack);
  if (previous?.guide.active !== active) element.classList.toggle("indent-guide-active", active);

  // Batch style assignments for single reflow
  if (!previous || previous.left !== left || previous.top !== top || previous.height !== height)
    element.style.cssText = `left:${left}px;top:${top}px;height:${height}px;display:block`;
  if (previous?.guide.point.column !== guide.point.column)
    element.setAttribute("depth", guide.point.column);
}

function segmentsForGuides(guides, editor, editorElement, layout, previous) {
  if (!guides.length) return [];
  // The scroll view clips the moving layer. Clipping each child to the
  // last notified viewport would expose gaps between scroll callbacks.
  const layer = layout?.animated ? layout : null;
  const origin = layer?.origin ?? layout?.renderedScrollTop ?? editorElement.getScrollTop();
  const height = layer ? Infinity : editorElement.getHeight();
  const width = editorElement.getWidth();
  const scrollLeft = layout?.renderedScrollLeft ?? editorElement.getScrollLeft();
  const cellWidth = editor.getTabLength() * editor.getDefaultCharWidth();
  const lineHeight = editor.getLineHeightInPixels();
  const first = Math.max(
    layer?.firstScreenRow ?? editorElement.getFirstVisibleScreenRow(),
    guides[0].point.row,
  );
  const last = layer
    ? Math.min(
        layer.lastScreenRow,
        guides.reduce((end, guide) => Math.max(end, guide.point.row + guide.length - 1), first),
      )
    : editorElement.getLastVisibleScreenRow();
  if (first > last) return [];
  // Blocks can only add height between text rows. If the endpoints are
  // exactly one line height apart per row, every guide is a single run.
  const top = editorElement.pixelPositionAfterBlocksForScreenRow(first) - origin;
  const end = editorElement.pixelPositionAfterBlocksForScreenRow(last) - origin;
  const runs = [];
  if (Math.abs(end - top - (last - first) * lineHeight) < 0.01) {
    runs.push({ first, last, top });
  } else {
    // Locate the gaps once, even when many nested guides cross each block.
    let run = { first, last, top };
    runs.push(run);
    for (let row = first + 1; row <= last; row++) {
      const y = editorElement.pixelPositionAfterBlocksForScreenRow(row) - origin;
      if (Math.abs(y - run.top - (row - run.first) * lineHeight) < 0.01) continue;
      run.last = row - 1;
      run = { first: row, last, top: y };
      runs.push(run);
    }
  }
  const segments = [];
  let firstRun = 0;
  for (const guide of guides) {
    const left = guide.point.column * cellWidth - scrollLeft;
    if (left < 0 || left > width) continue;
    // Guides are ordered by start row, but nested guides can end earlier.
    const start = guide.point.row;
    const limit = start + guide.length;
    while (firstRun < runs.length && runs[firstRun].last < start) firstRun++;
    for (let i = firstRun; i < runs.length && runs[i].first < limit; i++) {
      const run = runs[i];
      const y = Math.max(0, run.top + Math.max(0, start - run.first) * lineHeight);
      const bottom = Math.min(
        height,
        run.top + (Math.min(limit, run.last + 1) - run.first) * lineHeight,
      );
      if (bottom <= y) continue;
      // Cursor moves preserve unchanged guides. Still check their measured
      // geometry: a block can resize without a change to the text.
      const old = previous[segments.length];
      if (old?.guide === guide && old.top === y && old.left === left && old.height === bottom - y)
        segments.push(old);
      else segments.push({ top: y, left, height: bottom - y, guide, slot: -1 });
    }
  }
  return segments;
}

// A moving window usually drops guides at one end and adds them at the
// other. Match the overlapping runs in screen order and recycle only the
// spare DOM slots. The absolutely positioned guides never overlap.
function motionSlots(previous, segments) {
  const slots = new Array(segments.length);
  let j = 0;
  for (const segment of segments) {
    const point = segment.guide.point;
    while (j < previous.length) {
      const old = previous[j];
      const start = old.guide.point;
      const order = start.row - point.row || start.column - point.column || old.top - segment.top;
      if (order > 0) break;
      j++;
      if (order < 0) continue;
      if (old.slot < slots.length) {
        segment.slot = old.slot;
        slots[old.slot] = segment;
      }
      break;
    }
  }
  let free = 0;
  for (const segment of segments) {
    if (slots[segment.slot] === segment) continue;
    while (slots[free]) free++;
    slots[free++] = segment;
  }
  return slots;
}

function renderGuides(editorElement, editor, guides) {
  const cache = getEditorCache(editorElement);
  if (!cache) return;
  // A deferred indentation request may finish after a reversal or handoff.
  const layout = editorElement.getVerticalScrollLayerLayout?.();
  const segments = segmentsForGuides(guides, editor, editorElement, layout, cache.segments);
  let slots = segments;
  if (layout?.animated && segments.length) {
    if (cache.binding) {
      if (
        segments.length === cache.segments.length &&
        segments.every((segment, index) => segment === cache.segments[index])
      )
        return;
      slots = motionSlots(cache.segments, segments);
    } else cache.binding = editorElement.bindVerticalScrollLayer(cache.container);
  } else if (cache.binding) {
    cache.binding.dispose();
    cache.binding = null;
  }

  const elements = cache.guideElements;
  while (elements.length > segments.length) elements.pop().remove();
  for (let i = 0; i < slots.length; i++) {
    if (cache.painted[i] === slots[i]) continue;
    let element = elements[i];
    if (!element) {
      element = editorElement.ownerDocument.createElement("div");
      element.classList.add("overlayer", "indent-guide");
      cache.container.appendChild(element);
      elements.push(element);
    }
    slots[i].slot = i;
    styleGuide(element, slots[i], cache.painted[i]);
  }
  cache.painted = slots;
  cache.segments = segments;
}

module.exports = { renderGuides, removeGuides };
