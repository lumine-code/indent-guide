const { CompositeDisposable } = require("lumine");
const EditorGuides = require("./editor-guides");
const { removeGuides } = require("./element");

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "indent-guide",
      tips: [
        "The indentation guides enclosing the cursor are highlighted, so you always see which block you are in.",
      ],
    };
  },

  activate() {
    if (this.owner) return;
    const owner = { subscriptions: new CompositeDisposable(), editors: new Map() };
    this.owner = owner;
    this.disposables = owner.subscriptions;
    const retain = (resource) => {
      if (this.owner === owner) owner.subscriptions.add(resource);
      else resource.dispose();
    };
    retain(
      lumine.commands.add("lumine-workspace", {
        "indent-guide:toggle-cursor-aware-active": {
          description: "Highlight only the indent guide the cursor sits inside.",
          checked: () => Boolean(this.cursorAwareActive),
          didDispatch: () => {
            if (this.owner !== owner) return;
            this.cursorAwareActive = !this.cursorAwareActive;
            this.updateAllEditors();
          },
        },
      }),
    );
    if (this.owner !== owner) return;
    retain(
      lumine.workspace.observeTextEditors((editor) => {
        if (this.owner !== owner || !editor?.isAlive()) return;
        const element = lumine.views.getView(editor);
        const previous = owner.editors.get(editor);
        if (!element || previous?.element === element) return;
        previous?.dispose();
        const session = new EditorGuides(editor, element);
        owner.editors.set(editor, session);
        session.observe(
          (layout) => {
            if (this.owner === owner && owner.editors.get(editor) === session && editor.isAlive())
              this.updateGuide(editor, element, layout);
          },
          () => {
            if (owner.editors.get(editor) === session) owner.editors.delete(editor);
            session.dispose();
          },
        );
      }),
    );
    // The configuration observer immediately updates all existing views.
    if (this.owner !== owner) return;
    retain(
      lumine.config.observe("indent-guide.cursorAwareActive", (value) => {
        if (this.owner !== owner) return;
        this.cursorAwareActive = value;
        this.updateAllEditors();
      }),
    );
  },

  deactivate() {
    const owner = this.owner;
    if (!owner) return;
    this.owner = null;
    this.disposables = null;
    owner.subscriptions.dispose();
    for (const session of owner.editors.values()) session.dispose();
    owner.editors.clear();
  },

  updateAllEditors() {
    if (!this.owner) return;
    for (const { editor, element } of this.owner.editors.values())
      this.updateGuide(editor, element);
  },

  updateGuide(editor, element, layout) {
    const session = this.owner?.editors.get(editor);
    if (session && session.element === element) session.update(this.cursorAwareActive, layout);
  },

  removeGuides,
};
