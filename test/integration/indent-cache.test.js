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
});
