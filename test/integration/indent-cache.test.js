const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextEditor } = require("lumine");
const IndentCache = require("../../lib/indent-cache");

describe("Indentation cache", () => {
  let editor, cache;
  beforeEach(() => {
    editor = new TextEditor({ tabLength: 4 });
    cache = new IndentCache(editor);
  });
  afterEach(() => editor.destroy());

  it("uses the measured width for cursors inside long uniform indentation", (t) => {
    editor.setText(" ".repeat(100000) + "x\n" + "\t".repeat(100000) + "x\n \t  x");
    const read = cache.prepare();
    assert.equal(read(0), 25000);
    assert.equal(read(1), 100000);
    assert.equal(read(2), 1.5);
    const measure = t.mock.method(cache, "measure");
    for (const column of [1, 2001, 4095, 4096, 4097, 81922, 99999]) {
      assert.equal(cache.cursorLevel(0, column), column / 4);
      assert.equal(cache.cursorLevel(1, column), column);
    }
    assert.equal(measure.mock.callCount(), 0);
    assert.equal(cache.cursorLevel(2, 1), 0.25);
    assert.equal(cache.cursorLevel(2, 2), 1);
  });

  it("bounds visible reads without caching a clipped depth or blank cursor width", () => {
    const spaces = " ".repeat(600000);
    editor.setText(spaces + "x  \r\n" + spaces + "\n" + spaces + "\u00a0\n" + spaces + "y\u00a0");
    const read = cache.prepare();
    const options = { maxDepth: 24, deadline: -1 };
    assert.equal(read(0, options), 24);
    assert.equal(read(1, options), null);
    // At a different horizontal offset the same rows have to reveal more depth.
    assert.equal(read(0, { maxDepth: 320 }), 320);
    assert.equal(read(0), 150000);
    assert.equal(read(1), null);
    assert.equal(cache.cursorLevel(1, 200000), 50000);
    assert.equal(read(2, { maxDepth: 24 }), null);
    assert.equal(read(3, { maxDepth: 24 }), 150000);
  });

  it("keeps a partial tab stop across runs of spaces and tabs spanning chunk boundaries", () => {
    const run = "\t".repeat(8192);
    editor.setText(
      "x".padStart(4097, " ") +
        "\n" +
        " ".repeat(4095) +
        "\t" +
        run +
        "   x\n" +
        " ".repeat(4093) +
        "\t  " +
        run +
        "x",
    );
    const read = cache.prepare();
    assert.equal(read(0), 1024);
    assert.equal(read(1), 1024 + 8192 + 0.75);
    assert.equal(read(2), 1024 + 8192);
    assert.equal(cache.cursorLevel(2, 4097), 1025);
  });

  it("keeps cursor widths local to each view across edits, page eviction and undo", () => {
    editor.setText("x\n".repeat(255) + "\t\tx\n    x\n");
    const split = new TextEditor({ buffer: editor.getBuffer(), tabLength: 8 });
    const other = new IndentCache(split, 1);
    try {
      const check = (first, second) => {
        for (const [view, level] of [
          [cache, first],
          [other, second],
        ]) {
          const read = view.prepare();
          read(255);
          read(256);
          assert.equal(view.cursorLevel(256, 3), level);
          assert.equal(read(255), 2);
          assert.equal(view.cursorLevel(255, 1), 1);
        }
      };
      check(0.75, 0.375);
      editor.getBuffer().setTextInRange(
        [
          [256, 0],
          [256, 4],
        ],
        "\t\t\t",
      );
      check(3, 3);
      split.undo();
      check(0.75, 0.375);
    } finally {
      split.destroy();
    }
  });

  it("keeps blank lines, fractional indentation and mixed tabs equivalent to editor reads", (testContext) => {
    editor.setText("root\n \t child\n  partial\n\t\n\u00a0\n    child");
    const read = cache.prepare();
    const line = testContext.mock.method(editor, "lineTextForBufferRow");
    const measured = testContext.mock.method(cache, "measure");
    const expected = [0, 1.25, 0.5, null, null, 1];
    for (let pass = 0; pass < 3; pass++) {
      for (let row = 0; row < expected.length; row++) assert.equal(read(row), expected[row]);
    }
    assert.equal(line.mock.callCount(), 0);
    assert.equal(measured.mock.callCount(), expected.length);
  });

  it("invalidates after edits, row shifts, undo, redo and tab-width changes", () => {
    editor.setText("\tchild\n  other");
    assert.equal(cache.prepare()(1), 0.5);
    editor.getBuffer().insert([0, 0], "  first\n");
    assert.equal(cache.prepare()(1), 1);
    editor.undo();
    assert.equal(cache.prepare()(1), 0.5);
    editor.redo();
    assert.equal(cache.prepare()(1), 1);
    editor.setTabLength(2);
    assert.equal(cache.prepare()(0), 1);
    editor.getBuffer().setTextInRange(
      [
        [0, 0],
        [0, 2],
      ],
      "",
    );
    assert.equal(cache.prepare()(0), 0);
  });

  it("remeasures only the edited row across a typing burst, undo and page boundaries", (t) => {
    editor.setText("    line\r\n".repeat(520));
    const buffer = editor.getBuffer();
    const sub = buffer.onDidApplyChanges((event) => cache.noteEdit(event));
    t.after(() => sub.dispose());
    const levels = () => [0, 255, 256, 257, 519].map((row) => cache.prepare()(row));
    assert.deepEqual(levels(), [1, 1, 1, 1, 1]);
    const measure = t.mock.method(cache, "measure");
    buffer.insert([256, 0], "\t");
    buffer.insert([256, 0], " ");
    assert.deepEqual(levels(), [1, 1, 2, 1, 1]);
    assert.equal(measure.mock.callCount(), 1);
    assert.equal(cache.cursorLevel(256, 1), 0.25);
    buffer.undo();
    assert.deepEqual(levels(), [1, 1, 2, 1, 1]);
    assert.equal(cache.cursorLevel(256, 1), 1);
    buffer.setTextInRange(
      [
        [256, 0],
        [256, 9],
      ],
      "  ",
    );
    assert.deepEqual(levels(), [1, 1, null, 1, 1]);
    buffer.insert([255, 0], "X");
    buffer.insert([257, 0], "X");
    assert.deepEqual(levels(), [1, 0, null, 0, 1]);
    buffer.insert([255, 0], "\r\n");
    assert.deepEqual(levels(), [1, null, 0, null, 1]);
  });

  it("does not reuse rows after a missed revision or a tab length change", (t) => {
    editor.setText("  top\n  bottom");
    const buffer = editor.getBuffer();
    assert.equal(cache.prepare()(0), 0.5);
    buffer.insert([0, 0], "x");
    const sub = buffer.onDidApplyChanges((event) => cache.noteEdit(event));
    t.after(() => sub.dispose());
    buffer.insert([1, 0], " ");
    assert.equal(cache.prepare()(0), 0);
    assert.equal(cache.prepare()(1), 0.75);
    buffer.insert([0, 0], "x");
    editor.setTabLength(2);
    assert.equal(cache.prepare()(1), 1.5);
  });

  it("bounds retained pages and rebuilds evicted rows without stale values", (testContext) => {
    editor.setText("  child\n".repeat(800));
    cache = new IndentCache(editor, 2);
    const read = cache.prepare();
    const line = testContext.mock.method(editor, "lineTextForBufferRow");
    const measured = testContext.mock.method(cache, "measure");
    for (const row of [0, 256, 512, 512, 0]) assert.equal(read(row), 0.5);
    assert.equal(cache.pages.size, 2);
    assert.equal(line.mock.callCount(), 0);
    assert.equal(measured.mock.callCount(), 4);
  });

  it("matches the row reader on bounded pages with mixed whitespace and line endings", () => {
    const lines = ["", " \t", "\u00a0", "\t   \t x", "   a", "\t \tb", "  \u2003x", " \r", "\tend"];
    editor.setText(
      lines.map((line, i) => line + (i === lines.length - 1 ? "" : i % 2 ? "\r\n" : "\n")).join(""),
    );
    for (const width of [2, 3, 4, 8]) {
      editor.setTabLength(width);
      const read = cache.prepare();
      for (let start = 0; start < lines.length; start++) {
        for (let end = start + 1; end <= lines.length; end++) {
          const page = { start, end };
          assert.ok(cache.readPage(page));
          const levels = [];
          for (let row = start; row < end; row++) {
            const value = read(row);
            if (value !== null) levels.push([row, Math.floor(value)]);
          }
          assert.equal(page.first, levels[0]?.[0]);
          assert.equal(page.level, levels[0]?.[1]);
          assert.equal(page.minimum, Math.min(...levels.map(([, level]) => level)));
        }
      }
    }
    for (const prefix of [4093, 4094, 4095]) {
      editor.setText("\r\n" + " ".repeat(prefix - 2) + "\r\n\t \tword\n" + "  text\n".repeat(90));
      cache.prepare();
      const page = { start: 0, end: 93 };
      assert.ok(cache.readPage(page));
      assert.equal(page.first, 2);
      assert.equal(page.level, 2);
      assert.equal(page.minimum, 0);
    }
    for (const size of [6000, 100000]) {
      editor.setText("    a\n" + " ".repeat(size) + "x\n");
      cache.prepare();
      const page = { start: 0, end: 2 };
      assert.equal(cache.readPage(page), false);
      assert.deepEqual(page, { start: 0, end: 2 });
    }
  });

  it("proves the exact minimum on wide ranges and rejects ambiguous prefixes", () => {
    for (const [prefix, exception, minimum] of [
      ["        ", "    end", 1],
      ["      ", "     end", 1],
      ["\t\t", "\tend", 1],
      [" \t\t", " \tend", 1],
      ["    ", "   end", 0],
      ["    ", " ", 1],
      ["    ", "\t  ", 1],
      ["    ", "end", 0],
    ]) {
      const lines = Array(1024).fill(prefix + "item");
      lines[1023] = exception;
      editor.setText(lines.join("\r\n"));
      cache.prepare();
      const page = { start: 0, end: 1024 };
      assert.ok(cache.readPage(page));
      assert.equal(page.first, 0);
      assert.equal(page.level, Math.floor(cache.read(0)));
      assert.equal(page.minimum, minimum);
    }
    for (const text of ["\n", "\u00a0\n", "\t\r\n"]) {
      editor.setText(text + "    line\n".repeat(1024));
      cache.prepare();
      const page = { start: 0, end: 1024 };
      assert.ok(cache.readPage(page));
      assert.equal(page.first, 1);
      assert.equal(page.minimum, 1);
    }
    for (const text of ["\titem\n    other\n", "    item\n\u2003x\n"]) {
      editor.setText(text + "    line\n".repeat(1024));
      cache.prepare();
      const page = { start: 0, end: 1024 };
      assert.equal(cache.readPage(page), false);
      assert.deepEqual(page, { start: 0, end: 1024 });
    }
    editor.setText("\titem\n" + "        deeper\n".repeat(1023));
    cache.prepare();
    assert.equal(cache.readPage({ start: 0, end: 1024 }), false);
  });

  it("limits wide reads to the near edge in either direction", () => {
    editor.setText(("    " + "x".repeat(40) + "\n").repeat(1024));
    cache.prepare();
    for (const step of [1, -1]) {
      const page = { start: 0, end: 1024 };
      assert.ok(cache.readPage(page, step));
      assert.equal(page.end - page.start, 256);
      assert.equal(page.start, step > 0 ? 0 : 768);
      assert.equal(page.minimum, 1);
    }
  });

  it("rebases the first nonblank row when identical pages occur in a different order", (t) => {
    const blank = "\n".repeat(256);
    const lines = "\r\n\t \n" + "    code\n".repeat(254);
    editor.setText(lines + blank + lines + blank);
    cache.prepare();
    const check = t.mock.method(cache, "checkPrefix");
    const recent = [];
    for (const start of [768, 512, 0, 256]) {
      const page = { start, end: start + 256 };
      assert.ok(cache.readPage(page, -1, recent));
      const empty = start % 512 !== 0;
      assert.equal(page.minimum, empty ? Infinity : 1);
      assert.equal(page.first, empty ? undefined : start + 2);
      assert.equal(page.level, empty ? undefined : 1);
    }
    assert.equal(check.mock.callCount(), 2);
    assert.ok(cache.readPage({ start: 0, end: 256 }, 1, []));
    assert.equal(check.mock.callCount(), 3);
  });
});
