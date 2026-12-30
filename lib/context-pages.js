const CONTEXT_ROWS = 128;
const WIDE_ROWS = 8 * CONTEXT_ROWS;
const MAX_PAGES = 2048;

// Sorted, disjoint half-open intervals. A completed scan can be used from
// either edge, even when an edit moved it off the original page boundary.
class ContextPages {
  constructor() {
    this.ranges = [];
    this.hint = 0;
  }

  get size() {
    return this.ranges.length;
  }

  clear() {
    this.ranges.length = 0;
  }

  // First interval ending after row.
  index(row) {
    let low = 0,
      high = this.size;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.ranges[mid].end <= row) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  // Return a complete interval, a gap to scan, or null for a partial edge.
  // A minimum is only valid for the entire interval, never for a slice.
  lookup(row, step, available, wide = false) {
    if (available < CONTEXT_ROWS) return null;
    // Warm scans visit consecutive intervals. Verify the edge on every
    // hit, so inserting or shifting ranges cannot invalidate the lookup.
    const candidate = this.ranges[this.hint];
    const index =
      candidate && (step > 0 ? candidate.start === row : candidate.end === row + 1)
        ? this.hint
        : this.index(row);
    const next = this.ranges[index];
    if (next && next.start <= row) {
      const edge = step > 0 ? next.start : next.end - 1;
      this.hint = index + step;
      if (row === edge && next.end - next.start <= available) return next;
      // Re-read a clipped interval in small batches rather than falling
      // back to a separate lookup for every row of a large summary.
      const length = Math.min(
        available,
        WIDE_ROWS,
        step > 0 ? next.end - row : row + 1 - next.start,
      );
      if (wide && length >= CONTEXT_ROWS) {
        const start = step > 0 ? row : row + 1 - length;
        return { start, end: start + length };
      }
      return null;
    }
    const start = step > 0 ? row : row + 1 - CONTEXT_ROWS;
    const end = start + CONTEXT_ROWS;
    const previous = this.ranges[index - 1];
    if (previous?.end > start || next?.start < end) return null;
    const adjacent = previous?.end === start || next?.start === end;
    if (wide) {
      const gap = step > 0 ? (next?.start ?? Infinity) - start : end - (previous?.end ?? 0);
      const length = Math.min(WIDE_ROWS, available, gap);
      // Start a long scan at the actual viewport edge and stop at the
      // cursor. Neither boundary needs a row-by-row alignment pass.
      if (length === WIDE_ROWS || adjacent || start % CONTEXT_ROWS === 0)
        return step > 0 ? { start, end: start + length } : { start: end - length, end };
    }
    if (start % CONTEXT_ROWS && !adjacent) return null;
    return { start, end };
  }

  remember(page) {
    const index = this.index(page.start);
    if (this.ranges[index]?.start < page.end) return;
    this.ranges.splice(index, 0, page);
    if (this.size > MAX_PAGES) this.compact(index);
  }

  compact(index) {
    // FIFO eviction makes a repeated scan just above the limit evict each
    // page before reaching it. Trade granularity for coverage instead.
    const merged = [];
    for (const page of this.ranges) {
      const left = merged.at(-1);
      if (left?.end === page.start && left.end - left.start === page.end - page.start) {
        merged[merged.length - 1] = {
          start: left.start,
          end: page.end,
          minimum: Math.min(left.minimum, page.minimum),
          first: left.first ?? page.first,
          level: left.level ?? page.level,
        };
      } else merged.push(page);
    }
    // Scattered visits need not have any adjacent pairs.
    if (merged.length > MAX_PAGES) {
      // Free a batch at the far end instead of compacting on every miss.
      const count = MAX_PAGES / 8;
      merged.splice(index < MAX_PAGES / 2 ? merged.length - count : 0, count);
    }
    this.ranges = merged;
  }

  splice(start, oldEnd, newEnd) {
    const first = this.index(start);
    let after = first;
    while (after < this.size && this.ranges[after].start <= oldEnd) after++;
    if (after > first) this.ranges.splice(first, after - first);
    const delta = newEnd - oldEnd;
    if (!delta) return;
    for (let i = first; i < this.size; i++) {
      const page = this.ranges[i];
      page.start += delta;
      page.end += delta;
      if (page.first != null) page.first += delta;
    }
  }
}

module.exports = { ContextPages, CONTEXT_ROWS };
