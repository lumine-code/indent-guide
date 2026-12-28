const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { getGuides } = require("../../lib/guides");
const IndentCache = require("../../lib/indent-cache");
const { TextEditor } = require("lumine");

describe("bounded indentation analysis", () => {
  it("stops at the first row that cannot connect a visible guide to an offscreen cursor", () => {
    const cursors = [
      { row: 0, level: 2 },
      { row: 1_000_000, level: 2 },
    ];
    for (const clipped of [false, true]) {
      let reads = 0;
      const guides = getGuides(
        500000,
        500004,
        1000000,
        cursors,
        (row) => {
          if (++reads > 7) throw new Error("walked beyond the visible indentation");
          if (row > 500000 && row < 500004) return 4;
          if (clipped) return row >= 500000 && row <= 500004 ? 4 : 1;
          return row === 500000 || row === 500004 ? 0 : 4;
        },
        { minColumn: clipped ? 2 : 0, maxColumn: 8 },
      );
      assert.equal(guides.length, clipped ? 2 : 4);
      assert.ok(guides.every((guide) => !guide.stack && !guide.active));
    }
  });

  it("builds only the visible depths of an enormous indent without recursion", () => {
    const guides = getGuides(0, 2, 2, [{ row: 1, level: Infinity }], () => 1000000, {
      minColumn: 9990,
      maxColumn: 10000,
    });
    assert.equal(guides.length, 11);
    assert.equal(guides[0].point.column, 9990);
    assert.equal(guides.at(-1).point.column, 10000);
    assert.equal(
      guides.every((guide) => guide.stack && !guide.active),
      true,
    );
  });

  it("does not connect active blocks across a fractional indent outside the viewport", () => {
    const values = [1, 0.5, 1, 1, 1];
    const guides = getGuides(3, 4, 4, [{ row: 0, level: Infinity }], (row) => values[row]);
    assert.equal(guides.length, 1);
    assert.equal(guides[0].stack, false);
    assert.equal(guides[0].active, false);
  });

  it("yields and cancels while resolving an offscreen blank run without retaining its rows", async () => {
    const controller = new AbortController();
    let reads = 0;
    const pending = getGuides(
      0,
      5,
      10000000,
      [],
      () => {
        reads++;
        return null;
      },
      { minColumn: 0, maxColumn: 20, budgetMs: 1, signal: controller.signal },
    );
    assert.equal(typeof pending.then, "function");
    controller.abort();
    await assert.rejects(pending);
    assert.ok(reads < 10000000);
  });

  it("measures long indentation in bounded chunks and cancels retired reads", async (t) => {
    const editor = new TextEditor({ tabLength: 4 });
    try {
      editor.setText(" ".repeat(200000) + "x\n");
      const cache = new IndentCache(editor);
      cache.prepare();
      t.mock.method(editor, "lineTextForBufferRow", () => {
        throw new Error("whole row");
      });
      const controller = new AbortController();
      const pending = cache.read(0, { deadline: performance.now() - 1, signal: controller.signal });
      assert.equal(typeof pending.then, "function");
      controller.abort();
      await assert.rejects(pending);
      assert.equal(await cache.read(0, { deadline: performance.now() + 1 }), 50000);
      assert.equal(cache.cursorLevel(0, 200000), 50000);
      assert.equal(cache.pages.size, 1);
    } finally {
      editor.destroy();
    }
  });
});

describe("viewport indentation geometry", () => {
  let main, editor, element;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    const workspace = lumine.workspace.getElement();
    workspace.style.height = "600px";
    globalThis.attachToDOM(workspace);
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    editor = await lumine.workspace.open();
    editor.setSoftWrapped(false);
    element = editor.getElement();
    element.style.height = "240px";
    element.setWidth(400);
    editor.component.didResize();
  });
  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("indent-guide");
  });

  async function ready() {
    await conditionPromise(() => {
      main.updateGuide(editor, element);
      return element.querySelectorAll(".indent-guide").length > 0;
    });
  }

  it("keeps compatible guides while recomputing, and retires the pending read on hide", async (t) => {
    editor.setTabLength(2);
    editor.setText("    line\n".repeat(300));
    editor.setCursorBufferPosition([1, 4]);
    await ready();
    const previous = [...element.querySelectorAll(".indent-guide")];
    const cache = main.owner.indents.get(editor);
    const read = cache.read;
    const gate = Promise.withResolvers();
    const pending = t.mock.method(cache, "read", (...args) =>
      gate.promise.then(() => read(...args)),
    );
    const pane = lumine.workspace.paneForItem(editor);
    try {
      editor.setCursorBufferPosition([2, 4], { autoscroll: false });
      main.updateGuide(editor, element);
      const task = main.owner.tasks.get(editor);
      assert.ok(pending.mock.callCount() > 0);
      const current = element.querySelectorAll(".indent-guide");
      assert.equal(current.length, previous.length);
      for (const [index, node] of previous.entries()) assert.equal(current[index], node);
      await lumine.workspace.open();
      await conditionPromise(() => !editor.component.visible, "the previous tab to hide");
      assert.ok(task.controller.signal.aborted);
    } finally {
      pending.mock.restore();
      gate.resolve();
    }
    pane.activateItem(editor);
    await conditionPromise(() => main.owner.tasks.get(editor)?.guides, "revealed indent guides");
    assert.equal(element.querySelectorAll(".indent-guide").length, previous.length);
  });

  function bounded() {
    const nodes = [...element.querySelectorAll(".indent-guide")];
    assert.ok(nodes.length < 100);
    for (const node of nodes) {
      assert.ok(parseFloat(node.style.top) >= 0);
      assert.ok(parseFloat(node.style.left) >= 0);
      assert.ok(parseFloat(node.style.left) <= element.getWidth());
      assert.ok(
        parseFloat(node.style.top) + parseFloat(node.style.height) <= element.getHeight() + 0.01,
      );
    }
  }

  it("does not index the wrapped document to draw the first viewport after a resize", async () => {
    editor.setTabLength(4);
    editor.setText(("    example ".repeat(6) + "\n").repeat(4000));
    editor.setCursorBufferPosition([0, 4]);
    await ready();
    const layer = editor.displayLayer;
    for (const width of [36, 20]) {
      layer.reset({ softWrapColumn: width });
      layer.populateSpatialIndexIfNeeded(Infinity, 100);
      const before = layer.indexedBufferRowCount;
      assert.ok(before < 100);
      main.updateGuide(editor, element, { firstScreenRow: 0, lastScreenRow: 10, scrollLeft: 0 });
      assert.equal(layer.indexedBufferRowCount, before);
      await conditionPromise(() => main.owner.tasks.get(editor)?.guides, "wrapped guides");
      assert.ok(element.querySelector(".indent-guide-active"));
    }
  });

  it("ends a blank lookahead at the last wrapped row and never repeats its indentation", async () => {
    editor.setTabLength(4);
    editor.setSoftWrapped(true);
    for (const suffix of ["\n\n", ""]) {
      editor.setText("    start\n\n    end" + suffix);
      editor.setCursorBufferPosition([2, 4]);
      await ready();
      const guides = await conditionPromise(
        () => main.owner.tasks.get(editor)?.guides,
        "last guide",
      );
      assert.deepEqual(
        guides.map((guide) => [guide.point.row, guide.length]),
        [[0, 3]],
      );
    }
  });

  it("keeps guides inside the viewport beyond the browser's CSS height limit", async () => {
    editor.setText("  x\n".repeat(2000000));
    editor.setCursorBufferPosition([1999999, 2]);
    element.setScrollTop(Infinity);
    await ready();
    assert.ok(element.getScrollTop() > 16000000);
    bounded();
    assert.equal(
      element.querySelector(".indent-guide-layer").parentElement,
      element.querySelector(".scroll-view"),
    );
  });

  it("renders a small horizontal slice of deep indentation and cancels on None", async () => {
    editor.setTabLength(4);
    editor.setText(" ".repeat(100000) + "x\n");
    editor.displayLayer.reset({ softWrapColumn: Infinity });
    editor.setCursorBufferPosition([0, 80000]);
    element.setScrollLeft(80000 * editor.getDefaultCharWidth());
    await ready();
    bounded();
    assert.ok(Number(element.querySelector(".indent-guide").getAttribute("depth")) > 1000);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(element.querySelector(".indent-guide-layer"), null);
    assert.equal(main.owner.tasks.has(editor), false);
  });

  it("projects only visible screen rows across a fold spanning most of the document", async (t) => {
    editor.setText("root\n" + "  child\n".repeat(400000) + "  tail\nend\n");
    editor.foldBufferRange([
      [1, 0],
      [399990, 0],
    ]);
    editor.setCursorBufferPosition([400001, 2]);
    element.setScrollTop(Infinity);
    const read = t.mock.method(editor, "lineTextForBufferRow", () => {
      throw new Error("whole row");
    });
    try {
      await ready();
      bounded();
    } finally {
      read.mock.restore();
    }
    assert.ok(editor.getScreenLineCount() < 30);
    assert.ok(main.owner.indents.get(editor).pages.size < 5);
  });
});
