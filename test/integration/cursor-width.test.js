const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Indent guides at visual tab stops", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main;

  beforeEach(async (testContext) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      testContext.mock.method(lumine.shell, method, async () => {});
    testContext.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    lumine.workspace.getElement().style.height = "600px";
    lumine.config.set("indent-guide.cursorAwareActive", true);
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("indent-guide")) {
      await lumine.packages.deactivatePackage("indent-guide");
      await lumine.packages.unloadPackage("indent-guide");
    }
  });

  for (const [name, outer, inner] of [
    ["spaces", "    ", "        "],
    ["hard tabs", "\t", "\t\t"],
    ["mixed spaces and tabs", " \t", " \t\t"],
  ]) {
    it(`marks the same inner guide when the indentation uses ${name}`, async () => {
      const editor = await lumine.workspace.open();
      editor.setTabLength(4);
      editor.setSoftTabs(false);
      editor.setSoftWrapped(false);
      editor.setText(`root\n${outer}one\n${inner}two\n${outer}tail\nend\n`);
      editor.setCursorBufferPosition([2, inner.length]);
      const element = lumine.views.getView(editor);
      await conditionPromise(() => {
        main.updateGuide(editor, element);
        return element.querySelectorAll(".indent-guide-layer .indent-guide").length === 2;
      });
      assert.equal(editor.indentationForBufferRow(2), 2);
      assert.ok(
        element.querySelector(".indent-guide[depth='1']").classList.contains("indent-guide-active"),
      );
      assert.ok(
        !element
          .querySelector(".indent-guide[depth='0']")
          .classList.contains("indent-guide-active"),
      );
    });
  }
});
