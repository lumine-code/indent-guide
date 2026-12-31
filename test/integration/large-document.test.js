const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { getGuides } = require("../../lib/guides");
const IndentCache = require("../../lib/indent-cache");
const { ContextPages } = require("../../lib/context-pages");
const { TextEditor } = require("lumine");

describe("bounded indentation analysis", () => {
  it("verifies repeated rows once per scan and detects an equal-length break before the first jump", (t) => {
    const editor = new TextEditor({ tabLength: 2 });
    t.after(() => editor.destroy());
    const block = "    word\n      next\n    tail\n";
    editor.setText(block.repeat(106000));
    const cache = new IndentCache(editor);
    const check = t.mock.method(cache, "checkPrefix");
    const draw = () => {
      const read = cache.prepare();
      const heads = [{ row: 0, level: Infinity }];
      const guides = getGuides(299999, 300060, 317999, heads, read, {
        pages: cache.contextPages,
        readPage: (page, step, recent) => cache.readPage(page, step, recent),
      });
      return guides.filter((g) => g.active).map((g) => g.point.column);
    };
    assert.deepEqual(draw(), [1]);
    assert.ok(
      check.mock.callCount() > 0 && check.mock.callCount() <= 5,
      `checked ${check.mock.callCount()} different prefixes`,
    );
    check.mock.resetCalls();
    editor.getBuffer().setTextInRange(
      [
        [150000, 0],
        [150000, 4],
      ],
      "  xx",
    );
    assert.deepEqual(draw(), []);
    assert.ok(check.mock.callCount() <= 6);
  });

  for (const winner of ["frame", "timer", "abort"]) {
    it(`resumes a deferred distant highlight only once when the ${winner} arrives first`, async (t) => {
      let frame,
        timer,
        time = 0;
      const cleared = [];
      const view = {
        requestAnimationFrame(fn) {
          frame = fn;
          return 10;
        },
        cancelAnimationFrame(id) {
          cleared.push(id);
        },
        setTimeout(fn) {
          timer = fn;
          return 20;
        },
        clearTimeout(id) {
          cleared.push(id);
        },
      };
      const controller = new AbortController();
      const pages = new ContextPages();
      const previews = [];
      let reads = 0;
      t.mock.method(performance, "now", () => time);
      const pending = getGuides(4097, 4100, 5000, [{ row: 0, level: Infinity }], () => 2, {
        budgetMs: 4,
        view,
        pages,
        signal: controller.signal,
        readPage(page) {
          if (++reads === 3) time = 5;
          page.minimum = page.level = 2;
          page.first = page.start;
          return true;
        },
        onPreview(guides) {
          previews.push(guides.map((g) => g.active));
        },
      });
      assert.equal(reads, 3);
      assert.deepEqual(previews, [[false, false]]);
      if (winner === "abort") controller.abort();
      else if (winner === "frame") frame();
      else timer();
      // An already queued callback may still be delivered after retirement.
      timer();
      frame();
      if (winner === "abort") {
        await assert.rejects(pending, { name: "AbortError" });
        assert.equal(reads, 3);
      } else {
        const guides = await pending;
        assert.deepEqual(
          guides.map((g) => g.active),
          [false, true],
        );
        assert.equal(reads, 4);
      }
      assert.deepEqual(cleared, [10, 20]);
    });
  }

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

  it("reuses distant context in either direction without skipping blank cursors or dedents", () => {
    const values = new Array(4096).fill(4);
    values.fill(null, 64, 520);
    values[520] = 3;
    values[2700] = 2.5;
    const pages = new ContextPages();
    for (const [cursor, first] of [
      [65, 3800],
      [4000, 40],
    ]) {
      for (const offset of [0, 1, -1]) {
        let reads = 0;
        const from = first + offset;
        const cursors = [{ row: cursor, level: 1 }];
        const guides = getGuides(
          from,
          from + 10,
          4095,
          cursors,
          (row) => {
            reads++;
            return values[row];
          },
          { pages, rowOffset: from },
        );
        assert.deepEqual(
          guides.map((guide) => [guide.point.row, guide.stack, guide.active]),
          [
            [from, true, false],
            [from, true, true],
            [from, false, false],
            [from, false, false],
          ],
        );
        if (offset) assert.ok(reads < 300, `reread ${reads} rows`);
      }
    }
    // The nearest nonblank row determines the depth of a blank cursor,
    // even when a shallower row elsewhere in the page cuts that guide.
    const result = getGuides(900, 905, 4095, [{ row: 65, level: Infinity }], (row) => values[row], {
      pages,
    });
    assert.deepEqual(
      result.map((guide) => guide.active),
      [false, false, true, false],
    );
    const clipped = getGuides(3800, 3810, 4095, [{ row: 65, level: 2 }], (row) => values[row], {
      pages,
      minColumn: 2,
    });
    assert.ok(clipped.every((guide) => !guide.stack && !guide.active));
  });

  it("skips already resolved blank pages and keeps the following indent", () => {
    const pages = new ContextPages();
    for (const from of [10, 12, 8]) {
      let reads = 0;
      const guides = getGuides(
        from,
        from + 8,
        4096,
        [],
        (row) => {
          reads++;
          return row === 4096 ? 3 : null;
        },
        { pages },
      );
      assert.deepEqual(
        guides.map((guide) => guide.point.column),
        [0, 1, 2],
      );
      if (from !== 10) assert.ok(reads < 150);
    }
  });

  it("keeps context beyond the page limit through a reversal, row shifts and a blank cursor", () => {
    const pages = new ContextPages();
    let shift = 0;
    let reads = 0;
    let prefix = 0;
    const read = (row) => {
      reads++;
      if (row > 128) row -= prefix;
      if (row === 150000 && shift) return 4;
      const source = row > 150000 ? row - shift : row;
      if (source >= 256 && source < 800) return null;
      if (source === 800) return 3;
      if (source === 190000) return 2;
      return 4 + (source % 3);
    };
    const draw = (start, cursor, level) => {
      reads = 0;
      const guides = getGuides(start, start + 10, 310000 + shift, [{ row: cursor, level }], read, {
        pages,
      });
      return guides.filter((g) => g.stack).map((g) => g.active);
    };
    assert.deepEqual(draw(300000, 256, Infinity), [false, false]);
    assert.ok(reads > 262144);
    assert.ok(pages.size <= 2048);
    for (const row of [300001, 299999]) {
      assert.deepEqual(draw(row, 256, 1), [false, true]);
      assert.ok(reads < 1024, `revisited ${reads} rows`);
    }
    // The compressed first nonblank row has to move with its page.
    pages.splice(128, 128, 131);
    prefix = 3;
    assert.ok(pages.ranges.some((page) => page.first === 803));
    assert.deepEqual(draw(120000, 259, Infinity), [false, false, true]);
    pages.splice(128, 131, 128);
    prefix = 0;
    pages.splice(150000, 150000, 150001);
    shift = 1;
    assert.deepEqual(draw(300001, 256, 1), [false, true]);
    assert.ok(reads < 1024, `reread after insertion: ${reads}`);
    assert.deepEqual(draw(20, 300001, 1), [false, true]);
    assert.ok(reads < 1024, `reread in reverse: ${reads}`);
    pages.splice(150000, 150001, 150000);
    shift = 0;
    assert.deepEqual(draw(300000, 256, 1), [false, true]);
    assert.ok(reads < 1024);
  });

  it("shows confirmed blocks while a trailing blank waits for its indentation", async () => {
    const support = Promise.withResolvers();
    const previews = [];
    const pending = getGuides(
      40,
      43,
      44,
      [{ row: 41, level: 1 }],
      (row) => [2, 2, 0, null, support.promise][row - 40],
      { rowOffset: 40, onPreview: (guides) => previews.push(guides) },
    );
    support.resolve(1);
    const complete = await pending;
    const describeRows = (guides) =>
      guides.map(({ point, length, active }) => [point.row, length, active]);
    assert.equal(previews.length, 1);
    assert.deepEqual(describeRows(previews[0]), [
      [40, 2, false],
      [40, 2, true],
    ]);
    assert.deepEqual(describeRows(complete), [...describeRows(previews[0]), [43, 1, false]]);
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

  it("paints the current rows through a deferred cursor scan, edit and reversal", async (t) => {
    editor.setTabLength(2);
    editor.setText("    line\n".repeat(2000));
    editor.setCursorBufferPosition([0, 4]);
    await ready();
    element.setUpdatedSynchronously(true);
    const cache = main.owner.editors.get(editor).indents;
    const read = cache.read;
    const gate = Promise.withResolvers();
    const slow = t.mock.method(cache, "read", (row, options) =>
      row === 900 ? gate.promise.then(() => read(row, options)) : read(row, options),
    );
    const scroll = (row) => {
      element.setScrollTop(row * editor.getLineHeightInPixels());
      element.getComponent().updateSync();
    };
    const check = () => {
      const nodes = [...element.querySelectorAll(".indent-guide")];
      assert.deepEqual(
        nodes.map((node) => node.getAttribute("depth")),
        ["0", "1"],
      );
      for (const node of nodes) {
        assert.equal(node.style.top, "0px");
        assert.ok(Math.abs(parseFloat(node.style.height) - element.getHeight()) < 0.1);
      }
      return nodes;
    };
    try {
      scroll(1000);
      const first = main.owner.editors.get(editor)?.task;
      assert.equal(first.guides, null);
      const nodes = check();
      await new Promise(requestAnimationFrame);
      check();
      scroll(1003);
      scroll(1001);
      assert.ok(first.controller.signal.aborted);
      editor.getBuffer().insert([1002, 4], "x");
      element.getComponent().updateSync();
      assert.equal(main.owner.editors.get(editor)?.task.guides, null);
      check().forEach((node, i) => assert.ok(node === nodes[i], "reused visible guide"));
    } finally {
      slow.mock.restore();
      gate.resolve();
    }
    await conditionPromise(
      () => main.owner.editors.get(editor)?.task?.guides,
      "current cursor context",
    );
    const nodes = check();
    assert.ok(nodes[1].classList.contains("indent-guide-active"));
    editor.getBuffer().insert([500, 0], "x");
    element.getComponent().updateSync();
    await conditionPromise(() => main.owner.editors.get(editor)?.task?.guides, "updated context");
    assert.ok(check().every((node) => !node.classList.contains("indent-guide-stack")));
  });

  it("measures the endpoints once and splits all depths around an inserted block", async (t) => {
    editor.setTabLength(2);
    editor.setText("        line\n".repeat(300));
    await ready();
    const top = t.mock.method(element, "pixelPositionAfterBlocksForScreenRow");
    const before = t.mock.method(element, "pixelPositionBeforeBlocksForScreenRow");
    const check = () => {
      top.mock.resetCalls();
      before.mock.resetCalls();
      main.updateGuide(editor, element);
      assert.equal(element.querySelectorAll(".indent-guide").length, 4);
      assert.ok(element.getLastVisibleScreenRow() > 5);
      assert.ok(top.mock.callCount() + before.mock.callCount() <= 2);
    };
    check();
    const item = document.createElement("div");
    item.style.height = "43px";
    const marker = editor.markBufferPosition([3, 0]);
    editor.decorateMarker(marker, { type: "block", position: "before", item });
    await waitForFrames(() => element.querySelectorAll(".indent-guide").length === 8, {
      description: "split guides on both sides of the block",
    });
    const rect = item.getBoundingClientRect();
    assert.ok(rect.height > 0);
    for (const guide of element.querySelectorAll(".indent-guide")) {
      const { top, bottom } = guide.getBoundingClientRect();
      assert.ok(Math.abs(bottom - rect.top) < 0.1 || Math.abs(top - rect.bottom) < 0.1);
    }
    marker.destroy();
    await waitForFrames(() => element.querySelectorAll(".indent-guide").length === 4, {
      description: "continuous guides after removing the block",
    });
    check();
  });

  it("keeps compatible guides while recomputing, and retires the pending read on hide", async (t) => {
    editor.setTabLength(2);
    editor.setText("    line\n".repeat(300));
    editor.setCursorBufferPosition([1, 4]);
    await ready();
    const previous = [...element.querySelectorAll(".indent-guide")];
    const cache = main.owner.editors.get(editor).indents;
    const read = cache.read;
    const gate = Promise.withResolvers();
    const pending = t.mock.method(cache, "read", (...args) =>
      gate.promise.then(() => read(...args)),
    );
    const pane = lumine.workspace.paneForItem(editor);
    try {
      editor.setCursorBufferPosition([2, 4], { autoscroll: false });
      main.updateGuide(editor, element);
      const task = main.owner.editors.get(editor)?.task;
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
    await conditionPromise(
      () => main.owner.editors.get(editor)?.task?.guides,
      "revealed indent guides",
    );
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
      await conditionPromise(() => main.owner.editors.get(editor)?.task?.guides, "wrapped guides");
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
        () => main.owner.editors.get(editor)?.task?.guides,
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
    assert.ok(!main.owner.editors.get(editor).task);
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
    assert.ok(main.owner.editors.get(editor).indents.pages.size < 5);
  });
});
