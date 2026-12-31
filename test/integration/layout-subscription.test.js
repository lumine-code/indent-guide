const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Indent Guide layout subscription lifetime", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, element, subscribe, extras;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.getElement().style.height = "600px";
    editor = await lumine.workspace.open();
    editor.setText("a\n  b\n    c\nz\n");
    element = editor.getElement();
    subscribe = t.mock.method(element, "onDidLayoutVisibleLines");
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    extras = [];
    assert.equal(subscribe.mock.callCount(), 1);
  });
  afterEach(async () => {
    for (const resource of extras) resource.dispose();
    await lumine.packages.deactivatePackage("indent-guide");
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
  });

  it("updates the visible indentation cache once per edit and stops on deactivation", async (t) => {
    await conditionPromise(() => element.isVisible(), "editor measurements");
    main.updateGuide(editor, element);
    const cache = main.owner.editors.get(editor).indents;
    const note = t.mock.method(cache, "noteEdit");
    const initial = cache.prepare();
    for (const row of [0, 1, 2, 3]) initial(row);
    const measure = t.mock.method(cache, "measure");
    editor.getBuffer().insert([1, 0], "x");
    assert.equal(note.mock.callCount(), 1);
    const read = cache.prepare();
    for (const row of [0, 1, 2, 3]) read(row);
    assert.equal(read(1), 0);
    assert.ok(measure.mock.calls.every((call) => call.arguments[0] === 1));
    await lumine.packages.deactivatePackage("indent-guide");
    editor.getBuffer().insert([1, 0], "y");
    assert.equal(note.mock.callCount(), 1);
  });

  it("ignores a retained layout callback after retirement", async (t) => {
    const [notify] = subscribe.mock.calls[0].arguments;
    await lumine.packages.deactivatePackage("indent-guide");
    t.mock.method(main, "updateGuide", () => {});
    notify();
    assert.equal(main.updateGuide.mock.callCount(), 0);
    assert.equal(element.querySelector(".indent-guide-layer"), null);
  });

  it("keeps activation idempotent and removes the original listener on shutdown", async (t) => {
    const original = t.mock.method(subscribe.mock.calls[0].result, "dispose");
    main.activate();
    await lumine.packages.deactivatePackage("indent-guide");
    assert.equal(original.mock.callCount(), 1);
    assert.equal(subscribe.mock.callCount(), 1);
  });

  it("applies the menu toggle exactly once after reactivation and follows subsequent settings", async () => {
    editor.setTabLength(2);
    editor.setCursorBufferPosition([2, 0]);
    lumine.config.set("indent-guide.cursorAwareActive", true);
    const active = () => element.querySelector(".indent-guide-active")?.getAttribute("depth");
    await conditionPromise(() => active() === "0", "cursor-aware highlight");
    await lumine.packages.deactivatePackage("indent-guide");
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    await conditionPromise(() => active() === "0", "highlight after reactivation");
    const toggle = () =>
      lumine.commands.dispatch(
        lumine.workspace.getElement(),
        "indent-guide:toggle-cursor-aware-active",
      );
    toggle();
    assert.equal(active(), "1");
    toggle();
    assert.equal(active(), "0");
    lumine.config.set("indent-guide.cursorAwareActive", false);
    assert.equal(active(), "1");
  });

  it("removes the empty guide layer when deferred computation is retired", async (t) => {
    await conditionPromise(() => element.isVisible(), "editor measurements");

    main.deactivate();
    main.removeGuides(element);
    t.mock.method(main, "updateAllEditors", () => {});
    main.activate();
    assert.equal(element.querySelector(".indent-guide-layer"), null);

    let now = performance.now();
    const clock = t.mock.method(performance, "now", () => (now += 5));
    try {
      main.updateGuide(editor, element);
    } finally {
      clock.mock.restore();
    }
    assert.equal(element.querySelector(".indent-guide-layer")?.childElementCount, 0);
    main.deactivate();
    assert.equal(element.querySelector(".indent-guide-layer"), null);
  });

  it("releases only its own layout subscription on deactivation", async (t) => {
    const own = subscribe.mock.calls[0].result;
    const dispose = t.mock.method(own, "dispose");
    const foreign = t.mock.fn();
    extras.push(element.onDidLayoutVisibleLines(foreign));
    await lumine.packages.deactivatePackage("indent-guide");
    assert.equal(dispose.mock.callCount(), 1);
    foreign.mock.resetCalls();
    editor.setText("root\n  child");
    await conditionPromise(() => foreign.mock.callCount(), "another overlay's layout");
    assert.equal(element.querySelector(".indent-guide-layer"), null);
  });

  it("does not subscribe to a new editor after an earlier observer retires the package", async (t) => {
    await lumine.packages.deactivatePackage("indent-guide");
    let armed = false;
    let subscribeNext;
    extras.push(
      lumine.workspace.observeTextEditors((next) => {
        if (!armed) return;
        subscribeNext = t.mock.method(next.getElement(), "onDidLayoutVisibleLines");
        main.deactivate();
      }),
    );
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    armed = true;
    await lumine.workspace.open();
    assert.equal(subscribeNext.mock.callCount(), 0);
  });
});
