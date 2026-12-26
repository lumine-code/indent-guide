const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("indent-guide with no grammar", () => {
  let editor, main;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.getElement().style.height = "600px";
    main = (await lumine.packages.activatePackage(path.join(__dirname, "../.."))).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("root\n    child\n        nested\nend");
  });
  afterEach(() => editor?.destroy());

  it("clears guides and the indent cache before any further scan, then resumes", async (t) => {
    const element = editor.getElement();
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    editor.setGrammar(grammar);
    await conditionPromise(() => {
      main.updateGuide(editor, element);
      return element.querySelectorAll(".indent-guide").length > 0;
    });
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(element.querySelectorAll(".indent-guide").length, 0);
    assert.equal(main.owner.indents.has(editor), false);
    t.mock.method(editor, "lineTextForBufferRow");
    main.updateGuide(editor, element);
    assert.equal(editor.lineTextForBufferRow.mock.callCount(), 0);
    editor.setGrammar(grammar);
    await conditionPromise(() => {
      main.updateGuide(editor, element);
      return element.querySelectorAll(".indent-guide").length > 0;
    });
    assert.equal(main.owner.indents.has(editor), true);
  });
});
