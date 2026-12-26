const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Indent Guide captured measurement patch ownership", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, component, original, extras;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.getElement().style.height = "600px";
    editor = await lumine.workspace.open();
    editor.setText("a\n  b\n    c\nz\n");
    component = editor.component;
    original = t.mock.method(component, "updateSyncAfterMeasuringContent");
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    extras = [];
    await conditionPromise(
      () => component.updateSyncAfterMeasuringContent_,
      "the actual component patch",
    );
  });
  afterEach(async () => {
    for (const resource of extras) resource.dispose();
    await lumine.packages.deactivatePackage("indent-guide");
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
  });

  it("keeps a retained flush delegated once without rendering guides after retirement", async (t) => {
    const flush = component.updateSyncAfterMeasuringContent;
    await lumine.packages.deactivatePackage("indent-guide");
    t.mock.method(main, "updateGuide", () => {});
    original.mock.resetCalls();
    assert.doesNotThrow(() => flush("normal"));
    assert.deepEqual(
      original.mock.calls.map((call) => call.arguments),
      [["normal"]],
    );
    assert.equal(main.updateGuide.mock.callCount(), 0);
    assert.equal(lumine.views.getView(editor).querySelector(".indent-guide-layer"), null);
  });

  it("removes the empty guide layer when deferred computation is retired", async (t) => {
    const element = lumine.views.getView(editor);
    await conditionPromise(
      () => component.visible && component.hasInitialMeasurements,
      "editor measurements",
    );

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

  it("preserves a newer foreign measurement descriptor while retiring its old delegated wrapper", async () => {
    const flush = component.updateSyncAfterMeasuringContent;
    const foreign = (...args) => flush(...args);
    const descriptor = { configurable: true, enumerable: false, writable: true, value: foreign };
    Object.defineProperty(component, "updateSyncAfterMeasuringContent", descriptor);
    await lumine.packages.deactivatePackage("indent-guide");
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(component, "updateSyncAfterMeasuringContent"),
      descriptor,
    );
    original.mock.resetCalls();
    assert.doesNotThrow(() => foreign("normal"));
    assert.deepEqual(
      original.mock.calls.map((call) => call.arguments),
      [["normal"]],
    );
  });

  it("does not patch a new editor from an actual copied observer after an earlier callback retires the package", async () => {
    await lumine.packages.deactivatePackage("indent-guide");
    let armed = false;
    extras.push(
      lumine.workspace.observeTextEditors(() => {
        if (armed) main.deactivate();
      }),
    );
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    armed = true;
    const next = await lumine.workspace.open();
    assert.equal(next.component.updateSyncAfterMeasuringContent_, undefined);
  });
});
