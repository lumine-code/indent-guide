// Cache for DOM references per editor
const editorCache = new WeakMap();
const geometryCache = new WeakMap();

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
  const cache = { container, guideElements: [], binding: null };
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

function styleGuide(element, segment) {
  const { top, left, height, depth, stack, active } = segment;
  const previous = geometryCache.get(element);
  // Batch classList operations
  if (previous?.stack !== stack) element.classList.toggle("indent-guide-stack", stack);
  if (previous?.active !== active) element.classList.toggle("indent-guide-active", active);

  // Batch style assignments for single reflow
  if (!previous || previous.left !== left || previous.top !== top || previous.height !== height)
    element.style.cssText = `left:${left}px;top:${top}px;height:${height}px;display:block`;
  if (previous?.depth !== depth) element.setAttribute("depth", depth);
  geometryCache.set(element, segment);
}

function segmentsForGuides(guides, editor, editorElement, layout) {
  // The scroll view clips the moving layer. Clipping each child to the
  // last notified viewport would expose gaps between scroll callbacks.
  const layer = layout?.animated ? layout : null;
  const origin = layer?.origin ?? layout?.renderedScrollTop ?? editorElement.getScrollTop();
  const height = layer ? Infinity : editorElement.getHeight();
  const width = editorElement.getWidth();
  const scrollLeft = layout?.renderedScrollLeft ?? editorElement.getScrollLeft();
  const cellWidth = editor.getTabLength() * editor.getDefaultCharWidth();
  const lineHeight = editor.getLineHeightInPixels();
  const first = layer?.firstScreenRow ?? editorElement.getFirstVisibleScreenRow();
  const last = layer?.lastScreenRow ?? editorElement.getLastVisibleScreenRow();
  const rows = new Map();
  const segments = [];
  for (const guide of guides) {
    const left = guide.point.column * cellWidth - scrollLeft;
    if (left < 0 || left > width) continue;
    let previous = null;
    for (
      let row = Math.max(first, guide.point.row);
      row <= Math.min(last, guide.point.row + guide.length - 1);
      row++
    ) {
      let bounds = rows.get(row);
      if (!bounds) {
        const textTop = editorElement.pixelPositionAfterBlocksForScreenRow(row) - origin;
        const next = editorElement.pixelPositionBeforeBlocksForScreenRow(row + 1) - origin;
        bounds = {
          top: Math.max(0, textTop),
          bottom: Math.min(height, textTop + lineHeight, next),
        };
        rows.set(row, bounds);
      }
      if (bounds.bottom <= bounds.top) continue;
      if (previous && Math.abs(previous.top + previous.height - bounds.top) < 0.01)
        previous.height = bounds.bottom - previous.top;
      else {
        previous = {
          top: bounds.top,
          left,
          height: bounds.bottom - bounds.top,
          depth: guide.point.column,
          active: guide.active,
          stack: guide.stack,
        };
        segments.push(previous);
      }
    }
  }
  return segments;
}

function renderGuides(editorElement, editor, guides) {
  const cache = getEditorCache(editorElement);
  if (!cache) return;
  // A deferred indentation request may finish after a reversal or handoff.
  const layout = editorElement.getVerticalScrollLayerLayout?.();
  const segments = segmentsForGuides(guides, editor, editorElement, layout);
  if (layout?.animated && segments.length) {
    cache.binding ??= editorElement.bindVerticalScrollLayer(cache.container);
  } else if (cache.binding) {
    cache.binding.dispose();
    cache.binding = null;
  }

  const elements = cache.guideElements;
  while (elements.length > segments.length) elements.pop().remove();
  for (let i = 0; i < segments.length; i++) {
    let element = elements[i];
    if (!element) {
      element = editorElement.ownerDocument.createElement("div");
      element.classList.add("overlayer", "indent-guide");
      cache.container.appendChild(element);
      elements.push(element);
    }
    styleGuide(element, segments[i]);
  }
}

module.exports = { renderGuides, removeGuides };
