const PAGE_ROWS = 256;
const CONTEXT_ROWS = 128;
const MAX_EDIT_ROWS = 256;

// Numeric pages stay bounded (about 544 KiB at the default page count). Source
// strings are short-lived chunks, never retained by row or by viewport.
class IndentCache {
  constructor(editor, maxPages = 128) {
    this.editor = editor;
    this.maxPages = Math.max(1, maxPages);
    this.pages = new Map();
    this.contextPages = new Map();
    this.pendingRows = new Set();
    this.cursorLevels = new Map();
    this.generation = 0;
    this.read = this.read.bind(this);
  }

  // Keep only coordinates and revision numbers until the next visible
  // layout. An edit event may own the entire previous document.
  noteEdit({ changes, beforeRevision, afterRevision }) {
    if (
      beforeRevision !== (this.pendingRevision ?? this.revision) ||
      !changes.length ||
      changes.length > MAX_EDIT_ROWS
    )
      return;
    for (const { oldRange, newRange } of changes) {
      const row = oldRange.start.row;
      if (oldRange.end.row !== row || newRange.start.row !== row || newRange.end.row !== row)
        return;
      this.pendingRows.add(row);
      if (this.pendingRows.size > MAX_EDIT_ROWS) return;
    }
    this.pendingRevision = afterRevision;
  }

  prepare() {
    const buffer = this.editor.getBuffer();
    const revision = buffer.getTextRevision();
    const tabLength = this.editor.getTabLength();
    if (this.buffer !== buffer || this.revision !== revision || this.tabLength !== tabLength) {
      if (
        this.buffer === buffer &&
        this.tabLength === tabLength &&
        this.pendingRevision === revision
      ) {
        for (const row of this.pendingRows) {
          const page = this.pages.get(Math.floor(row / PAGE_ROWS));
          if (page) page.levels[row % PAGE_ROWS] = NaN;
          this.contextPages.delete(row - (row % CONTEXT_ROWS));
        }
      } else {
        this.pages.clear();
        this.contextPages.clear();
        this.lastPage = null;
      }
      this.pendingRevision = undefined;
      this.pendingRows.clear();
      this.cursorLevels.clear();
      this.buffer = buffer;
      this.source = buffer.getTextSnapshot();
      this.revision = revision;
      this.tabLength = tabLength;
      this.generation++;
    }
    return this.read;
  }

  pageFor(row) {
    const index = Math.floor(row / PAGE_ROWS);
    // Consecutive rows (and the read after a measurement) normally hit
    // the most recently used page. Do not churn the LRU map for each one.
    if (this.lastPage?.index === index) return this.lastPage;
    let page = this.pages.get(index);
    if (page) this.pages.delete(index);
    else if (this.pages.size >= this.maxPages) {
      const oldest = this.pages.keys().next().value;
      page = this.pages.get(oldest);
      this.pages.delete(oldest);
      page.levels.fill(NaN);
    } else
      page = {
        levels: new Float64Array(PAGE_ROWS).fill(NaN),
        prefixes: new Float64Array(PAGE_ROWS),
        blank: new Uint8Array(PAGE_ROWS),
      };
    page.index = index;
    this.pages.set(index, page);
    this.lastPage = page;
    return page;
  }

  read(row, options) {
    const page = this.pageFor(row);
    const index = row % PAGE_ROWS;
    if (!Number.isNaN(page.levels[index])) return page.blank[index] ? null : page.levels[index];
    const generation = this.generation;
    const finish = (result) => {
      if (this.generation === generation) {
        const current = this.pageFor(row);
        current.levels[index] = result.level;
        current.prefixes[index] = result.prefix;
        current.blank[index] = result.blank ? 1 : 0;
      }
      return result.blank ? null : result.level;
    };
    const result = this.measure(row, Infinity, true, options);
    return result?.then ? result.then(finish) : finish(result);
  }

  cursorLevel(row, column, options) {
    if (column <= 0) return 0;
    const page = this.pageFor(row);
    const index = row % PAGE_ROWS;
    const level = page.levels[index];
    if (!Number.isNaN(level)) {
      const prefix = page.prefixes[index];
      if (column >= prefix) return level;
      // Each character advances at least one column and at most one tab.
      // At either bound every prefix has a known width, even on huge rows.
      if (level * this.tabLength === prefix) return column / this.tabLength;
      if (level === prefix) return column;
    }
    const key = `${row}:${column}`;
    if (this.cursorLevels.has(key)) return this.cursorLevels.get(key);
    const generation = this.generation;
    const finish = (result) => {
      if (this.generation === generation) {
        this.cursorLevels.set(key, result.level);
        if (this.cursorLevels.size > 256)
          this.cursorLevels.delete(this.cursorLevels.keys().next().value);
      }
      return result.level;
    };
    const result = this.measure(row, column, false, options);
    return result?.then ? result.then(finish) : finish(result);
  }

  measure(row, column, checkBlank, { signal, deadline = Infinity } = {}) {
    const source = this.source;
    if (row < 0 || row >= source.lineCount) return { level: 0, prefix: 0, blank: true };
    const start = source.lineStart(row);
    let end = row + 1 < source.lineCount ? source.lineStart(row + 1) - 1 : source.length;
    if (row + 1 < source.lineCount && source.charCodeAt(end - 1) === 13) end--;
    end = Math.min(end, start + column);
    const tabLength = this.tabLength;
    let offset = start,
      columns = 0,
      prefix = 0,
      leading = true,
      blank = true;
    const advance = () => {
      while (offset < end) {
        signal?.throwIfAborted();
        const text = source.slice(offset, Math.min(end, offset + 4096));
        if (leading) {
          for (const character of text) {
            if (character === " ") columns++;
            else if (character === "\t") columns += tabLength - (columns % tabLength);
            else {
              leading = false;
              break;
            }
            prefix++;
          }
        }
        if (/\S/.test(text)) blank = false;
        if (!leading && (!checkBlank || !blank))
          return { level: columns / tabLength, prefix, blank };
        offset += text.length;
        if (performance.now() >= deadline)
          return new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
            deadline = performance.now() + 4;
            return advance();
          });
      }
      signal?.throwIfAborted();
      return { level: columns / tabLength, prefix, blank };
    };
    return advance();
  }
}

module.exports = IndentCache;
module.exports.CONTEXT_ROWS = CONTEXT_ROWS;
