const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Incremental indentation guides", () => {
  let editor, element, main;
  const task = () => main.owner.editors.get(editor)?.task;
  const active = (view = element) =>
    [...view.querySelectorAll(".indent-guide-active")].map((node) =>
      Number(node.getAttribute("depth")),
    );
  const settled = () => conditionPromise(() => task()?.guides, "current indentation guides");

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    const workspace = lumine.workspace.getElement();
    workspace.style.height = "600px";
    globalThis.attachToDOM(workspace);
    lumine.config.set("indent-guide.cursorAwareActive", true);
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    editor = await lumine.workspace.open();
    editor.setTabLength(2);
    editor.setSoftWrapped(false);
    element = editor.getElement();
    await waitForFrames(() => element.isVisible() && element.getHeight() > 200, {
      description: "measured editor viewport",
    });
  });

  afterEach(async () => {
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
    await lumine.packages.deactivatePackage("indent-guide");
  });

  it("does not copy an old highlight across a newly inserted separating row", async (t) => {
    editor.setText("    line\n".repeat(8000));
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    element.setScrollTop(editor.getLineHeightInPixels() * 4000);
    element.getComponent().updateSync();
    await settled();
    assert.deepEqual(active(), [1]);
    const cache = main.owner.editors.get(editor).indents;
    const read = cache.read;
    const gate = Promise.withResolvers();
    const slow = t.mock.method(cache, "read", (row, options) =>
      row === 0 ? gate.promise.then(() => read(row, options)) : read(row, options),
    );
    try {
      editor.getBuffer().insert([4004, 0], "stop");
      element.getComponent().updateSync();
      assert.equal(task().guides, null);
      const lower = [...element.querySelectorAll(".indent-guide")].filter(
        (node) => parseFloat(node.style.top) > 0,
      );
      assert.equal(lower.length, 2);
      assert.ok(
        lower.every((node) => !node.classList.contains("indent-guide-stack")),
        "new lower block does not contain the cursor",
      );
    } finally {
      slow.mock.restore();
      gate.resolve();
    }
    await settled();
    assert.deepEqual(active(), [1]);
  });

  it("releases a hidden editor's obsolete text snapshot before its next layout", async () => {
    editor.setText("    line\n".repeat(2000));
    element.getComponent().updateSync();
    await settled();
    const cache = main.owner.editors.get(editor).indents;
    const original = cache.source;
    await lumine.workspace.open();
    await waitForFrames(() => !element.isVisible(), {
      description: "hidden editor before replacing text",
    });
    editor.getBuffer().setText("    updated\n".repeat(100));
    assert.ok(cache.source !== original, "the old snapshot is no longer pinned");
    lumine.workspace.paneForItem(editor).activateItem(editor);
    await waitForFrames(
      () =>
        element.isVisible() &&
        task()?.guides &&
        cache.revision === editor.getBuffer().getTextRevision(),
      { description: "recomputed hidden editor" },
    );
    assert.equal(element.querySelectorAll(".indent-guide").length, 2);
  });

  function idleQueue(t) {
    let id = 0;
    const callbacks = new Map();
    t.mock.method(window, "requestIdleCallback", (callback) => {
      callbacks.set(++id, callback);
      return id;
    });
    t.mock.method(window, "cancelIdleCallback", (handle) => callbacks.delete(handle));
    return {
      callbacks,
      run(timeRemaining = () => 10) {
        const [handle, callback] = [...callbacks].at(-1);
        callbacks.delete(handle);
        callback({ timeRemaining });
      },
    };
  }

  it("shows the active guide on the first distant layout after bounded idle work", async (t) => {
    const idle = idleQueue(t);
    editor.setText("    word\n      next\n    tail\n".repeat(106000));
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    assert.ok(task().stopPreparation);
    const cache = main.owner.editors.get(editor).indents;
    const batch = t.mock.method(cache, "readPage");
    idle.run(() => 0);
    assert.equal(batch.mock.callCount(), 0);
    let turns = 0;
    while (task().stopPreparation) {
      const before = batch.mock.callCount();
      idle.run();
      assert.ok(batch.mock.callCount() - before <= 64);
      assert.ok(++turns < 500);
    }
    assert.ok(turns > 1);
    assert.ok(batch.mock.callCount() < 400, "checks groups of rows");
    batch.mock.resetCalls();
    const layouts = [];
    const subscription = element.onDidLayoutVisibleLines(({ firstScreenRow }) => {
      if (firstScreenRow >= 300000) layouts.push(active());
    });
    t.after(() => subscription.dispose());
    element.setScrollTop(300000 * editor.getLineHeightInPixels());
    element.getComponent().updateSync();
    assert.deepEqual(layouts[0], [1]);
    assert.ok(task().guides);
    assert.ok(batch.mock.callCount() < 4);
    await new Promise(requestAnimationFrame);
    assert.deepEqual(active(), [1]);
  });

  it("stops preparation at a dedent and ignores retired callbacks after edits and hiding", async (t) => {
    const idle = idleQueue(t);
    editor.setText("    line\n".repeat(40000));
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    const [handle, retired] = [...idle.callbacks].at(-1);
    const batch = t.mock.method(main.owner.editors.get(editor).indents, "readPage");
    editor.getBuffer().insert([1800, 0], "  cut");
    element.getComponent().updateSync();
    assert.ok(!idle.callbacks.has(handle));
    retired({ timeRemaining: () => 10 });
    assert.equal(batch.mock.callCount(), 0);
    for (let i = 0; i < 10 && task().stopPreparation; i++) idle.run();
    assert.ok(!task().stopPreparation);
    assert.ok(batch.mock.callCount() > 0);
    assert.ok(batch.mock.calls.every((call) => call.arguments[0].start <= 1800));
    element.setScrollTop(24000 * editor.getLineHeightInPixels());
    element.getComponent().updateSync();
    assert.deepEqual(active(), []);
    await settled();
    assert.deepEqual(active(), []);
    editor.setCursorBufferPosition([24001, 4], { autoscroll: false });
    main.updateGuide(editor, element);
    assert.ok(task().stopPreparation);
    const late = [...idle.callbacks.values()].at(-1);
    await lumine.workspace.open();
    await waitForFrames(() => !element.isVisible(), {
      description: "covered tab during preparation",
    });
    assert.ok(!task().stopPreparation);
    batch.mock.resetCalls();
    late({ timeRemaining: () => 10 });
    assert.equal(batch.mock.callCount(), 0);
    lumine.workspace.paneForItem(editor).activateItem(editor);
    await waitForFrames(() => element.isVisible() && task()?.stopPreparation, {
      description: "resumed active guide preparation on reveal",
    });
    const resumed = task().stopPreparation;
    const resumedHandle = [...idle.callbacks.keys()].at(-1);
    late({ timeRemaining: () => 10 });
    assert.ok(task().stopPreparation === resumed, "retired callback left the new work alone");
    await lumine.packages.deactivatePackage("indent-guide");
    assert.ok(!idle.callbacks.has(resumedHandle));
  });

  it("only revisits edited context pages across disjoint edits, undo and redo", async (t) => {
    editor.setText("    line\n".repeat(6000));
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    element.setScrollTop(editor.getLineHeightInPixels() * 5000);
    element.getComponent().updateSync();
    await settled();
    assert.ok(task().startScreenRow > 4500);
    assert.deepEqual(active(), [1]);
    const cache = main.owner.editors.get(editor).indents;
    const read = t.mock.method(cache, "read");
    const batch = t.mock.method(cache, "readPage");
    const measure = t.mock.method(cache, "measure");
    const buffer = editor.getBuffer();
    const change = async (edit, expected) => {
      read.mock.resetCalls();
      batch.mock.resetCalls();
      measure.mock.resetCalls();
      edit();
      element.getComponent().updateSync();
      assert.equal(element.querySelectorAll(".indent-guide").length, 2);
      await settled();
      assert.deepEqual(active(), expected);
      assert.ok(read.mock.callCount() < 650, `read ${read.mock.callCount()} rows`);
      assert.ok(batch.mock.callCount() <= 2, "only the two edited pages");
      assert.ok(measure.mock.calls.every(({ arguments: [row] }) => row === 1279 || row === 3072));
    };
    await change(
      () =>
        buffer.transact(() => {
          buffer.insert([1279, 4], "x");
          buffer.insert([3072, 0], "x");
        }),
      [],
    );
    await change(() => buffer.undo(), [1]);
    await change(() => buffer.redo(), []);
    await change(() => buffer.undo(), [1]);
    // Both endpoints of the edit need a fresh read, while later pages move.
    batch.mock.resetCalls();
    buffer.insert([3072, 0], "stop\n");
    element.getComponent().updateSync();
    await settled();
    assert.deepEqual(active(), []);
    assert.ok(batch.mock.callCount() <= 2);
    batch.mock.resetCalls();
    buffer.undo();
    element.getComponent().updateSync();
    await settled();
    assert.deepEqual(active(), [1]);
    assert.ok(batch.mock.callCount() <= 2);
  });

  it("cancels a delayed page across an edit and reversal without losing the visible guides", async (t) => {
    editor.setText("    line\n".repeat(9000));
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    const cache = main.owner.editors.get(editor).indents;
    const gate = Promise.withResolvers();
    const original = cache.readPage.bind(cache);
    let blocked;
    const batch = t.mock.method(cache, "readPage", (page) => {
      const result = original(page);
      if (blocked) return result;
      blocked = page;
      return gate.promise.then(() => result);
    });
    const move = (row) => {
      element.setScrollTop(row * editor.getLineHeightInPixels());
      element.getComponent().updateSync();
      assert.equal(element.querySelectorAll(".indent-guide").length, 2);
    };
    try {
      move(6000);
      await conditionPromise(() => blocked, "first pending context page");
      const pending = task();
      assert.equal(pending.guides, null);
      editor.getBuffer().insert([blocked.start + 2, 0], "break\n");
      assert.ok(pending.controller.signal.aborted, "cancel before another viewport request");
      move(6010);
      move(5999);
      assert.ok(pending.controller.signal.aborted);
      await settled();
      assert.deepEqual(active(), []);
    } finally {
      batch.mock.restore();
      gate.resolve();
    }
    await new Promise(requestAnimationFrame);
    move(6002);
    await settled();
    assert.deepEqual(active(), []);
    editor.getBuffer().undo();
    move(6000);
    await settled();
    assert.deepEqual(active(), [1]);
  });

  it("only requests missing rows when the viewport moves across cached blank lines", async (t) => {
    editor.setText("    first\n\n      next\n    last\n".repeat(300));
    editor.setCursorBufferPosition([4, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    const cache = main.owner.editors.get(editor).indents;
    const last = task().source.last;
    const read = t.mock.method(cache, "read");
    element.setScrollTop(editor.getLineHeightInPixels() * 2);
    element.getComponent().updateSync();
    await settled();
    assert.ok(task().source.last > last);
    assert.ok(
      read.mock.calls.every(({ arguments: [row] }) => row > last),
      "known depths and blanks stay cached",
    );
    assert.deepEqual(active(), [1]);
    const inner = task().guides.find((g) => g.point.column === 2);
    assert.equal(inner.point.row, 1);
    assert.equal(inner.length, 2);
  });

  it("only changes the two affected classes when moving across indentation levels", async (t) => {
    editor.setText("      line\n".repeat(120));
    editor.setCursorBufferPosition([1, 6]);
    element.getComponent().updateSync();
    const before = await settled();
    assert.deepEqual(active(), [2]);
    const layer = element.querySelector(".indent-guide-layer");
    const nodes = [...layer.children];
    const read = t.mock.method(main.owner.editors.get(editor).indents, "read");
    const observer = new MutationObserver(() => {});
    t.after(() => observer.disconnect());
    observer.observe(layer, { subtree: true, attributes: true, childList: true });
    editor.setCursorBufferPosition([2, 2], { autoscroll: false });
    main.updateGuide(editor, element);
    assert.deepEqual(active(), [1]);
    const writes = observer.takeRecords();
    assert.deepEqual(
      writes.map((record) => record.attributeName),
      ["class", "class"],
    );
    assert.ok(writes.every((record) => record.target === nodes[1] || record.target === nodes[2]));
    assert.ok(before[0] === task().guides[0], "unchanged outer guide");
    assert.ok(read.mock.callCount() <= 1);
    editor.setCursorBufferPosition([3, 2], { autoscroll: false });
    main.updateGuide(editor, element);
    assert.equal(observer.takeRecords().length, 0);
    assert.ok(
      nodes.every((node, i) => layer.children[i] === node),
      "retained guide elements",
    );
  });

  it("keeps the active guide through repeated edits to a very long visible indent", async (t) => {
    const spaces = " ".repeat(600000);
    editor.setText("    first\n" + spaces + "x\n" + spaces + "\n" + "    line\n".repeat(90));
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    const node = element.querySelector(".indent-guide-active");
    assert.ok(node);
    const cache = main.owner.editors.get(editor).indents;
    const measure = t.mock.method(cache, "measure");
    for (const row of [1, 2, 1, 2]) {
      editor.getBuffer().insert([row, 0], " ");
      element.getComponent().updateSync();
      assert.ok(
        element.querySelector(".indent-guide-active") === node,
        "active node retained on edit",
      );
      assert.ok(Math.abs(parseFloat(node.style.height) - element.getHeight()) < 0.1);
      await new Promise(requestAnimationFrame);
      assert.deepEqual(active(), [1]);
    }
    const long = measure.mock.calls.filter(({ arguments: [row] }) => row === 1 || row === 2);
    assert.ok(long.length > 0 && long.every((call) => call.result?.clipped));
    editor.setCursorBufferPosition([1, 500000], { autoscroll: false });
    main.updateGuide(editor, element);
    await settled();
    assert.deepEqual(active(), [], "deepest guide is beyond the right edge");
    editor.setCursorBufferPosition([2, 500000], { autoscroll: false });
    main.updateGuide(editor, element);
    await settled();
    assert.deepEqual(active(), [1], "the blank row inherits the following indentation");
  });

  it("retains confirmed rows above and below a deferred visible edit", async (t) => {
    editor.setText("    line\n".repeat(100));
    editor.setCursorBufferPosition([1, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    const cache = main.owner.editors.get(editor).indents;
    const read = cache.read;
    const gate = Promise.withResolvers();
    const slow = t.mock.method(cache, "read", (row, options) =>
      row === 4 ? gate.promise.then(() => read(row, options)) : read(row, options),
    );
    try {
      editor.getBuffer().insert([4, 0], "stop");
      element.getComponent().updateSync();
      const height = editor.getLineHeightInPixels();
      const check = () => {
        assert.equal(task().guides, null);
        assert.deepEqual(active(), [1]);
        const nodes = [...element.querySelectorAll('.indent-guide[depth="0"]')];
        assert.equal(nodes.length, 2);
        assert.equal(parseFloat(nodes[0].style.height), 4 * height);
        assert.equal(parseFloat(nodes[1].style.top), 5 * height);
      };
      check();
      await new Promise(requestAnimationFrame);
      check();
    } finally {
      slow.mock.restore();
      gate.resolve();
    }
    await settled();
    assert.deepEqual(active(), [1]);
    assert.equal(element.querySelectorAll(".indent-guide").length, 4);
  });

  it("updates the support for a long blank run through indent, undo and tab width changes", async () => {
    editor.setText("    first\n" + "\n".repeat(4095) + "    end");
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    const check = async (count) => {
      element.getComponent().updateSync();
      await settled();
      const guides = [...element.querySelectorAll(".indent-guide")];
      assert.equal(guides.length, count);
      assert.ok(guides.every((node) => parseFloat(node.style.height) >= element.getHeight() - 0.1));
    };
    await check(2);
    editor.getBuffer().insert([2048, 0], "  middle");
    element.getComponent().updateSync();
    await settled();
    const inner = element.querySelector('.indent-guide[depth="1"]');
    assert.equal(parseFloat(inner.style.height), editor.getLineHeightInPixels());
    editor.getBuffer().undo();
    await check(2);
    editor.setTabLength(4);
    await check(1);
  });

  it("separates folded context from buffer pages and restores it after unfolding", async () => {
    editor.setText("    line\n".repeat(1500) + "stop\n" + "    line\n".repeat(1500));
    editor.setCursorBufferPosition([0, 4], { autoscroll: false });
    const reveal = async () => {
      element.setScrollTop(editor.screenRowForBufferRow(2500) * editor.getLineHeightInPixels());
      element.getComponent().updateSync();
      await settled();
      assert.equal(element.querySelectorAll(".indent-guide").length, 2);
    };
    await reveal();
    assert.deepEqual(active(), []);
    editor.foldBufferRange([
      [1499, 4],
      [1501, 4],
    ]);
    await reveal();
    assert.deepEqual(active(), [1]);
    editor.unfoldAll();
    await reveal();
    assert.deepEqual(active(), []);
  });

  it("changes all visible depths on a bulk indent and restores them on undo", async () => {
    editor.setText("    line\n".repeat(800));
    editor.setSelectedBufferRange(
      [
        [0, 0],
        [800, 0],
      ],
      { autoscroll: false },
    );
    element.setScrollTop(editor.getLineHeightInPixels() * 350);
    element.getComponent().updateSync();
    await settled();
    const check = async (count) => {
      element.getComponent().updateSync();
      assert.equal(element.querySelectorAll(".indent-guide").length, count);
      await settled();
      assert.equal(element.querySelectorAll(".indent-guide").length, count);
    };
    await check(2);
    editor.indentSelectedRows();
    await check(3);
    editor.undo();
    await check(2);
    editor.redo();
    await check(3);
  });

  it("projects wrapped blocks through partial rows, a reflow and a cursor move", async () => {
    editor.setText("root\n    " + "x".repeat(220) + "\n\n      " + "y".repeat(140) + "\nend");
    editor.setCursorBufferPosition([1, 180], { autoscroll: false });
    element.getComponent().updateSync();
    for (const width of [22, 38]) {
      editor.displayLayer.reset({ softWrapColumn: width });
      const start = editor.screenRowForBufferRow(1) + 1;
      const inner = editor.screenRowForBufferRow(2);
      const end = editor.screenRowForBufferRow(4) - 2;
      assert.ok(inner > start + 1 && end > inner);
      const layout = { firstScreenRow: start + 1, lastScreenRow: end, scrollLeft: 0 };
      const draw = (position) => {
        editor.setCursorBufferPosition(position, { autoscroll: false });
        main.updateGuide(editor, element, layout);
        const guides = task().guides;
        assert.deepEqual(
          guides.map((g) => [g.point.row, g.length]),
          [
            [start, end - start + 1],
            [start, end - start + 1],
            [inner, end - inner + 1],
          ],
        );
        return guides.map((g) => g.active);
      };
      assert.deepEqual(draw([1, 4]), [false, true, false]);
      assert.deepEqual(draw([3, 6]), [false, false, true]);
      assert.deepEqual(draw([2, 0]), [true, false, false]);
    }
  });

  it("does not extend the wrap index to a distant cursor during a reflow", async () => {
    editor.setText("    line\n".repeat(5000));
    editor.setCursorBufferPosition([4800, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    // Isolate the package's reads from the editor's own marker notifications.
    const layer = editor.displayLayer;
    layer.setScreenMarkerNotificationsDeferred(true);
    try {
      layer.reset({ softWrapColumn: 20 });
      layer.populateSpatialIndexIfNeeded(Infinity, 100);
      const indexed = layer.indexedBufferRowCount;
      assert.ok(indexed < 200);
      main.updateGuide(editor, element, { firstScreenRow: 0, lastScreenRow: 20, scrollLeft: 0 });
      assert.equal(layer.indexedBufferRowCount, indexed);
      assert.deepEqual(active(), [1]);
    } finally {
      layer.setScreenMarkerNotificationsDeferred(false);
    }
  });

  it("follows edits in a hidden split on the first visible layout", async () => {
    editor.setText("    line\n".repeat(5000));
    editor.setCursorBufferPosition([4800, 4], { autoscroll: false });
    element.setScrollTop(0);
    element.getComponent().updateSync();
    await settled();
    const pane = lumine.workspace.paneForItem(editor);
    const split = editor.copy();
    pane.splitRight({ items: [split] });
    split.setCursorBufferPosition([2, 0]);
    const other = split.getElement();
    await waitForFrames(() => active(other)[0] === 0 && active()[0] === 1, {
      description: "different active guides in both panes",
    });
    pane.activate();
    const cover = await lumine.workspace.open();
    await waitForFrames(() => !element.isVisible(), { description: "covered original tab" });
    split.getBuffer().insert([2000, 0], "x");
    assert.deepEqual(active(other), [0]);
    const layouts = [];
    const sub = element.onDidLayoutVisibleLines(() => {
      layouts.push([element.querySelectorAll(".indent-guide").length, active()]);
    });
    try {
      pane.activateItem(editor);
      await waitForFrames(() => layouts.length > 0, {
        description: "first layout after returning",
      });
      await settled();
      assert.deepEqual(layouts[0], [2, []]);
      assert.deepEqual(active(), []);
      assert.deepEqual(active(other), [0]);
    } finally {
      sub.dispose();
      cover.destroy();
    }
  });
});
