const { ContextPages, CONTEXT_ROWS } = require("./context-pages");

const PAGE_ROWS = 256;
const MAX_EDIT_ROWS = 256;
const MAX_SHIFTS = 8;
const CHUNK_SIZE = 4096;

// Numeric pages stay bounded (about 544 KiB at the default page count). Source
// strings are short-lived chunks, never retained by row or by viewport.
class IndentCache {
  constructor(editor, maxPages = 128) {
    this.editor = editor;
    this.maxPages = Math.max(1, maxPages);
    this.pages = new Map();
    this.contextPages = new ContextPages();
    this.prefixChecks = new Map();
    this.pendingEdits = [];
    this.pendingShifts = 0;
    this.cursorLevels = new Map();
    this.generation = 0;
    this.read = this.read.bind(this);
  }

  // Keep only coordinates and revision numbers until the next visible
  // layout. An edit event may own the entire previous document.
  noteEdit({ changes, beforeRevision, afterRevision }) {
    // Hidden views may not prepare another layout for a long time. Keep
    // the numeric summaries but let the previous immutable text go now.
    if (this.source) {
      this.source = null;
      this.prefixChecks.clear();
      this.generation++;
    }
    if (
      beforeRevision !== (this.pendingRevision ?? this.revision) ||
      !changes.length ||
      changes.length + this.pendingEdits.length > MAX_EDIT_ROWS
    )
      return;
    for (const { oldRange, newRange } of changes) {
      const start = oldRange.start.row;
      const oldEnd = oldRange.end.row;
      const newEnd = newRange.end.row;
      if (newRange.start.row !== start) return;
      if (oldEnd !== newEnd && ++this.pendingShifts > MAX_SHIFTS) return;
      const last = this.pendingEdits.at(-1);
      if (start === oldEnd && start === newEnd && last?.start === start) continue;
      this.pendingEdits.push({ start, oldEnd, newEnd });
    }
    this.pendingRevision = afterRevision;
  }

  prepare() {
    const buffer = this.editor.getBuffer();
    const revision = buffer.getTextRevision();
    const tabLength = this.editor.getTabLength();
    if (
      !this.source ||
      this.buffer !== buffer ||
      this.revision !== revision ||
      this.tabLength !== tabLength
    ) {
      if (
        this.buffer === buffer &&
        this.tabLength === tabLength &&
        this.pendingRevision === revision
      ) {
        // The buffer reports splices in application order. Move only the
        // summaries beyond each edit; both boundary rows may have changed.
        for (const { start, oldEnd, newEnd } of this.pendingEdits) {
          this.contextPages.splice(start, oldEnd, newEnd);
          if (start === oldEnd && start === newEnd) {
            const page = this.pages.get(Math.floor(start / PAGE_ROWS));
            if (page) page.levels[start % PAGE_ROWS] = NaN;
          } else {
            this.pages.clear();
            this.lastPage = null;
          }
        }
      } else {
        this.pages.clear();
        this.contextPages.clear();
        this.lastPage = null;
      }
      this.pendingRevision = undefined;
      this.pendingEdits.length = 0;
      this.pendingShifts = 0;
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
      if (this.generation === generation && !result.clipped) {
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

  // A measured blank (null) inherits the next row. An unknown row needs
  // a read during analysis, or breaks a provisional guide during preview.
  cachedIndent(row, unknown) {
    const page = this.pages.get(Math.floor(row / PAGE_ROWS));
    const index = row % PAGE_ROWS;
    if (!page || Number.isNaN(page.levels[index])) return unknown;
    return page.blank[index] ? null : page.levels[index];
  }

  // A nonblank row gives an upper bound on the minimum. If every other
  // nonblank line starts with its complete indentation levels, it also
  // gives a lower bound. Check the first exception for a shallower prefix
  // before falling back to individual tab-stop measurements.
  checkPrefix(page, text) {
    const content = text.search(/\S/);
    if (content < 0) {
      page.minimum = Infinity;
      return true;
    }
    let offset = 0;
    let first = page.start;
    // Whitespace before the first nonblank character can span multiple
    // rows. Only LF advances a buffer row, including in CRLF files.
    while (offset < content) {
      const lf = text.indexOf("\n", offset);
      if (lf < 0 || lf >= content) break;
      offset = lf + 1;
      first++;
    }
    let firstLevel;
    let previous = Infinity;
    for (let attempt = 0; attempt < 3; attempt++) {
      let columns = 0;
      let i = offset;
      for (; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code === 32) columns++;
        else if (code === 9) columns += this.tabLength - (columns % this.tabLength);
        else break;
        if (i - offset >= 64) return false;
      }
      if (i === text.length || /\s/.test(text[i])) return false;
      const minimum = Math.floor(columns / this.tabLength);
      // The first row has no preceding LF. A different mix of tabs and
      // spaces can miss the prefix without being shallower than that row.
      if (minimum >= previous) return false;
      previous = minimum;
      firstLevel ??= minimum;
      if (minimum > 0) {
        // Only spaces and tabs enter the expression. Drop trailing spaces
        // that are not a full level; whitespace-only lines don't break scope.
        const prefix = text.slice(offset, i - (columns % this.tabLength));
        let check = this.prefixChecks.get(prefix);
        if (!check) {
          check = new RegExp("\\n(?!" + prefix + "|[ \\t]*\\r?(?:\\n|$))");
          if (this.prefixChecks.size >= 16) this.prefixChecks.clear();
          this.prefixChecks.set(prefix, check);
        }
        const exception = text.search(check);
        if (exception !== -1) {
          if (exception + 1 <= offset) return false;
          offset = exception + 1;
          continue;
        }
      }
      page.first = first;
      page.level = firstLevel;
      page.minimum = minimum;
      return true;
    }
    return false;
  }

  // A context scan needs only the minimum and the first nonblank row.
  // Read short rows together without displacing the viewport's numeric
  // pages. Longer spans use the interruptible per-row reader instead.
  readPage(page, step, recent) {
    const source = this.source;
    let start = source.lineStart(page.start);
    let end = page.end < source.lineCount ? source.lineStart(page.end) : source.length;
    // Keep a wide check bounded on longer source lines. Consume only
    // the part starting at the current scan edge, also on the way up.
    while (step && end - start > 4 * CHUNK_SIZE && page.end - page.start >= 4 * CONTEXT_ROWS) {
      const half = Math.floor((page.end - page.start) / 2);
      if (step > 0) {
        page.end = page.start + half;
        end = source.lineStart(page.end);
      } else {
        page.start = page.end - half;
        start = source.lineStart(page.start);
      }
    }
    if (end - start > 4 * CHUNK_SIZE) return false;
    if (page.end - page.start > CONTEXT_ROWS) {
      const text = source.slice(start, end);
      if (!recent) return this.checkPrefix(page, text);
      // Repeated text has identical indentation, but the first nonblank
      // row is relative to each occurrence. Compare every UTF-16 unit.
      for (const entry of recent) {
        if (entry.text !== text) continue;
        page.minimum = entry.minimum;
        if (entry.offset != null) {
          page.first = page.start + entry.offset;
          page.level = entry.level;
        }
        return true;
      }
      if (!this.checkPrefix(page, text)) return false;
      if (recent.length === 4) recent.shift();
      recent.push({
        text,
        minimum: page.minimum,
        offset: page.first == null ? null : page.first - page.start,
        level: page.level,
      });
      return true;
    }
    let text = source.slice(start, Math.min(end, start + CHUNK_SIZE));
    let minimum = Infinity,
      first,
      firstLevel;
    let offset = 0;
    for (let row = page.start; row < page.end; row++) {
      let newline = text.indexOf("\n", offset);
      if (newline < 0 && start + text.length < end) {
        // Restart the crossing row at its first character. If it cannot
        // fit in a single chunk, fall back without publishing partial data.
        start += offset;
        offset = 0;
        text = source.slice(start, Math.min(end, start + CHUNK_SIZE));
        newline = text.indexOf("\n");
        if (newline < 0 && start + text.length < end) return false;
      }
      const limit = newline < 0 ? text.length : newline;
      let columns = 0;
      while (offset < limit) {
        const code = text.charCodeAt(offset);
        if (code === 32) columns++;
        else if (code === 9) columns += this.tabLength - (columns % this.tabLength);
        else break;
        offset++;
      }
      if (offset < limit && (/\S/.test(text[offset]) || /\S/.test(text.slice(offset, limit)))) {
        const level = Math.floor(columns / this.tabLength);
        minimum = Math.min(minimum, level);
        if (first == null) {
          first = row;
          firstLevel = level;
        }
      }
      offset = limit + 1;
    }
    page.minimum = minimum;
    page.first = first;
    page.level = firstLevel;
    return true;
  }

  cursorLevel(row, column, options) {
    if (column <= 0) return 0;
    const page = options?.cachedOnly
      ? this.pages.get(Math.floor(row / PAGE_ROWS))
      : this.pageFor(row);
    if (!page) return;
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
    if (options?.cachedOnly) return;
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

  measure(row, column, checkBlank, { signal, deadline = Infinity, maxDepth = Infinity } = {}) {
    const source = this.source;
    if (row < 0 || row >= source.lineCount) return { level: 0, prefix: 0, blank: true };
    const start = source.lineStart(row);
    let end = row + 1 < source.lineCount ? source.lineStart(row + 1) - 1 : source.length;
    if (row + 1 < source.lineCount && source.charCodeAt(end - 1) === 13) end--;
    end = Math.min(end, start + column);
    const tabLength = this.tabLength;
    // A visible row only needs to distinguish depths through the right
    // edge. Never store this lower bound as the row's true indentation.
    const units = maxDepth * tabLength;
    if (checkBlank && end - start > CHUNK_SIZE && units <= CHUNK_SIZE) {
      signal?.throwIfAborted();
      const trailing = source.trailingHorizontalWhitespace?.(start, end) ?? 0;
      if (trailing === end - start) return { blank: true, clipped: true };
      if (
        /\S/.test(String.fromCharCode(source.charCodeAt(end - trailing - 1))) &&
        !/[^ \t]/.test(source.slice(start, start + units))
      )
        return { level: maxDepth, blank: false, clipped: true };
    }
    let offset = start,
      columns = 0,
      prefix = 0,
      leading = true,
      blank = true;
    const advance = () => {
      while (offset < end) {
        signal?.throwIfAborted();
        const text = source.slice(offset, Math.min(end, offset + CHUNK_SIZE));
        // A pasted or generated line can have thousands of leading spaces
        // or tabs. Count homogeneous chunks without iterating each unit.
        if (leading && text.length >= 128 && !/[^ ]/.test(text)) {
          columns += text.length;
          prefix += text.length;
        } else if (leading && text.length >= 128 && !/[^\t]/.test(text)) {
          columns += text.length * tabLength - (columns % tabLength);
          prefix += text.length;
        } else {
          for (let i = 0; leading && i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code === 32) columns++;
            else if (code === 9) columns += tabLength - (columns % tabLength);
            else {
              leading = false;
              break;
            }
            prefix++;
          }
          if (/\S/.test(text)) blank = false;
        }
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
