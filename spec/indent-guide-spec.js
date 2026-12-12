const { getGuides, toGuides, uniq } = require("../lib/guides");

describe("indent-guide", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  describe("guide computation", () => {
    function indentFnFor(indents) {
      return (row) => (row < indents.length ? indents[row] : null);
    }

    function computeGuides(indents, cursorPositions = []) {
      return getGuides(
        0,
        indents.length,
        indents.length - 1,
        cursorPositions,
        indentFnFor(indents),
      );
    }

    it("creates one guide per indented block", () => {
      const guides = computeGuides([0, 1, 1, 0]);
      expect(guides.length).toBe(1);
      expect(guides[0].point.row).toBe(1);
      expect(guides[0].point.column).toBe(0);
      expect(guides[0].length).toBe(2);
    });

    it("nests guides for deeper indentation levels", () => {
      const guides = computeGuides([0, 1, 2, 1, 0]);
      expect(guides.length).toBe(2);

      const outer = guides.find((g) => g.point.column === 0);
      expect(outer.point.row).toBe(1);
      expect(outer.length).toBe(3);

      const inner = guides.find((g) => g.point.column === 1);
      expect(inner.point.row).toBe(2);
      expect(inner.length).toBe(1);
    });

    it("extends guides across whitespace-only lines using the surrounding indentation", () => {
      // Row 2 is blank (null indent) between two indented rows.
      const guides = computeGuides([0, 1, null, 1, 0]);
      expect(guides.length).toBe(1);
      expect(guides[0].point.row).toBe(1);
      expect(guides[0].length).toBe(3);
    });

    it("marks the guide containing the cursor as active", () => {
      const guides = computeGuides([0, 1, 2, 1, 0], [{ row: 2, level: 1 }]);
      const inner = guides.find((g) => g.point.column === 1);
      const outer = guides.find((g) => g.point.column === 0);
      expect(inner.active).toBe(true);
      expect(outer.active).toBe(false);
    });

    it("marks the deepest guide as active when the cursor level is unbounded", () => {
      const guides = computeGuides([0, 1, 2, 1, 0], [{ row: 2, level: Infinity }]);
      const inner = guides.find((g) => g.point.column === 1);
      expect(inner.active).toBe(true);
    });

    it("flags the guide stack that contains a cursor", () => {
      const guides = computeGuides([0, 1, 2, 1, 0], [{ row: 2, level: 0 }]);
      expect(guides.every((g) => g.stack)).toBe(true);
    });

    it("returns no guides for flat text", () => {
      expect(computeGuides([0, 0, 0])).toEqual([]);
    });

    it("resolves one blank run for a whole column of offscreen cursors", () => {
      const count = 1000;
      const cursors = Array.from({ length: count }, (_, index) => ({
        row: index + 1,
        level: index % 2,
      }));
      for (const visible of [0, count + 1]) {
        let reads = 0;
        const guides = getGuides(visible, visible, count + 1, cursors, (row) => {
          reads++;
          return row === 0 || row === count + 1 ? 2 : null;
        });
        expect(guides.map((guide) => guide.active)).toEqual([true, true]);
        expect(reads).toBeLessThanOrEqual(count + 2);
      }
    });

    it("measures cursor indentation only for blocks reaching the viewport", () => {
      const cursorLevel = jasmine.createSpy("cursorLevel").and.returnValue(1);
      const cursors = [0, 3, 6].map((row) => ({ row, column: 4 }));
      const guides = getGuides(3, 3, 6, cursors, indentFnFor([2, 1, 0, 2, 0, 1, 2]), {
        cursorLevel,
      });
      expect(cursorLevel).toHaveBeenCalledOnceWith(3, 4, { deadline: Infinity, signal: undefined });
      expect(guides.map((guide) => guide.active)).toEqual([false, true]);
    });

    for (const [firstRow, secondRow] of [
      [2, 10],
      [20, 100],
    ]) {
      for (const direction of ["above", "below"]) {
        it(`keeps both cursor guides ${direction} the viewport at rows ${firstRow} and ${secondRow}`, () => {
          const visibleFrom = direction === "above" ? secondRow + 2 : firstRow - 2;
          const guides = getGuides(
            visibleFrom,
            visibleFrom + 1,
            secondRow + 5,
            [
              { row: firstRow, level: 0 },
              { row: secondRow, level: 1 },
            ],
            () => 2,
          );

          expect(guides.filter((guide) => guide.active).map((guide) => guide.point.column)).toEqual(
            [0, 1],
          );
          expect(guides.every((guide) => guide.stack)).toBe(true);
        });
      }
    }

    for (const [location, visibleFrom, visibleTo, lastRow, cursorRow] of [
      ["end", 200000, 200010, 200020, 200005],
      ["start", 0, 10, 200000, 5],
    ]) {
      it(`bounds temporary row storage near the ${location} of a large buffer`, () => {
        const getIndent = jasmine.createSpy("getIndent").and.returnValue(1);
        const originalPush = Array.prototype.push;
        let appendedItems = 0;
        let guides;
        // Count temporary array entries synchronously, without timing or heap
        // thresholds. The invisible rows should never be expanded into an array.
        Array.prototype.push = function (...items) {
          appendedItems += items.length;
          return originalPush.apply(this, items);
        };
        try {
          guides = getGuides(
            visibleFrom,
            visibleTo,
            lastRow,
            [{ row: cursorRow, level: 0 }],
            getIndent,
          );
        } finally {
          Array.prototype.push = originalPush;
        }

        expect(appendedItems).toBeLessThan(100);
        expect(getIndent.calls.count()).toBeLessThan(20);
        expect(guides).toEqual(getGuides(0, 10, 20, [{ row: 5, level: 0 }], () => 1));
      });
    }
  });

  describe("toGuides", () => {
    it("floors fractional indentation levels", () => {
      const guides = toGuides([0, 1.5, 1.5, 0], []);
      expect(guides.length).toBe(1);
      expect(guides[0].length).toBe(2);
    });
  });

  describe("uniq", () => {
    it("collapses consecutive duplicates", () => {
      expect(uniq([1, 1, 2, 2, 3, 1])).toEqual([1, 2, 3, 1]);
      expect(uniq([])).toEqual([]);
    });
  });

  describe("package integration", () => {
    let workspaceElement, mainModule;

    // The runner stubs setTimeout, so poll on animation frames instead.
    async function waitUntil(condition, frames = 600) {
      for (let i = 0; i < frames; i++) {
        if (condition()) return;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      throw new Error("Timed out waiting for condition");
    }

    async function renderGuides(editor, editorElement) {
      // The component measures asynchronously; keep updating until guides land.
      await waitUntil(() => {
        mainModule.updateGuide(editor, editorElement);
        return editorElement.querySelector(".indent-guide-layer .indent-guide");
      });
    }

    beforeEach(async () => {
      jasmine.useRealClock();
      workspaceElement = lumine.views.getView(lumine.workspace);
      workspaceElement.style.height = "600px";
      jasmine.attachToDOM(workspaceElement);
      const pack = await lumine.packages.activatePackage("indent-guide");
      mainModule = pack.mainModule;
    });

    it("registers the toggle command", () => {
      const commands = lumine.commands
        .findCommands({ target: workspaceElement })
        .map((command) => command.name);
      expect(commands).toContain("indent-guide:toggle-cursor-aware-active");
    });

    it("renders guide elements for an indented buffer", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("a\n  b\n    c\n  d\ne\n");
      const editorElement = lumine.views.getView(editor);
      await renderGuides(editor, editorElement);

      const layer = editorElement.querySelector(".indent-guide-layer");
      expect(layer).not.toBeNull();
      expect(layer.querySelectorAll(".indent-guide").length).toBeGreaterThan(0);
    });

    it("renders guides above selections", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("a\n  b\n");
      editor.setSelectedBufferRange([
        [0, 0],
        [1, 3],
      ]);
      const editorElement = lumine.views.getView(editor);
      await renderGuides(editor, editorElement);

      const highlights = editorElement.querySelector(".scroll-view .lines > .highlights");
      const selection = highlights.querySelector(".selection .region");
      const layer = editorElement.querySelector(".indent-guide-layer");
      const guide = editorElement.querySelector(".indent-guide-layer .indent-guide");
      expect(selection).not.toBeNull();
      expect(layer.parentElement).toBe(editorElement.querySelector(".scroll-view"));
      expect(getComputedStyle(guide).zIndex).toBe("1");
    });

    it("renders cached guides without horizontal measurements or recursive rendering", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("a\n  b\n    c\n  d\ne\n");
      const element = lumine.views.getView(editor);
      await renderGuides(editor, element);
      spyOn(element, "pixelPositionForScreenPosition").and.throwError("Horizontal measurement");
      const original = element.pixelPositionAfterBlocksForScreenRow.bind(element);
      let depth = 0;
      spyOn(element, "pixelPositionAfterBlocksForScreenRow").and.callFake((...args) => {
        expect(depth).toBe(0);
        if (depth) throw new Error("Recursive guide rendering");
        depth++;
        try {
          mainModule.updateGuide(editor, element);
        } finally {
          depth--;
        }
        return original(...args);
      });
      mainModule.updateGuide(editor, element);
      expect(element.pixelPositionAfterBlocksForScreenRow).toHaveBeenCalled();
      expect(element.querySelectorAll(".indent-guide").length).toBeGreaterThan(0);
    });

    it("reuses projected cursor heads independently across split views", async () => {
      lumine.config.set("indent-guide.cursorAwareActive", true);
      const editor = await lumine.workspace.open();
      editor.setTabLength(2);
      editor.setText("root\n    one\n    two\ntail\n");
      const ranges = [
        [
          [1, 0],
          [1, 4],
        ],
        [
          [2, 0],
          [2, 4],
        ],
      ];
      editor.setSelectedBufferRanges(ranges, { autoscroll: false });
      const sibling = editor.copy();
      lumine.workspace.paneForItem(editor).splitRight({ items: [sibling] });
      sibling.setSelectedBufferRanges(ranges, { reversed: true, autoscroll: false });
      const element = editor.getElement();
      const other = sibling.getElement();
      const active = (view) => view.querySelector(".indent-guide-active")?.getAttribute("depth");
      await waitUntil(() => {
        mainModule.updateGuide(editor, element);
        mainModule.updateGuide(sibling, other);
        return active(element) === "1" && active(other) === "0";
      });

      const read = spyOn(editor, "getCursorBufferPositions").and.callThrough();
      const project = spyOn(editor.displayLayer, "translateBufferPositions").and.callThrough();
      mainModule.updateGuide(editor, element);
      mainModule.updateGuide(editor, element);
      expect(read).not.toHaveBeenCalled();
      expect(project).not.toHaveBeenCalled();

      const previous = mainModule.owner.tasks.get(editor);
      editor.setSelectedBufferRanges(ranges, { reversed: true, autoscroll: false });
      mainModule.updateGuide(editor, element);
      expect(previous.controller.signal.aborted).toBeTrue();
      expect(read).toHaveBeenCalledTimes(1);
      await waitUntil(() => active(element) === "0");
      sibling.destroy();
      expect(mainModule.owner.tasks.has(sibling)).toBeFalse();
      expect(mainModule.owner.tasks.has(editor)).toBeTrue();
    });

    it("reprojects cached cursor positions after a fold changes the screen mapping", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("root\n  a\n  b\n  c\ntail\n");
      editor.setCursorBufferPosition([3, 2]);
      const element = editor.getElement();
      await renderGuides(editor, element);
      const before = mainModule.owner.tasks.get(editor);
      editor.foldBufferRange([
        [0, 4],
        [2, 3],
      ]);
      mainModule.updateGuide(editor, element);
      expect(before.controller.signal.aborted).toBeTrue();
      const after = mainModule.owner.tasks.get(editor);
      expect(after.cursors.positions[0].row).toBe(editor.getCursorScreenPosition().row);
      expect(after.cursors.positions[0].row).toBe(1);
    });

    it("keeps guide segments out of block decorations", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("a\n  b\n");
      const marker = editor.markBufferPosition([0, Infinity]);
      const item = document.createElement("div");
      item.className = "inline-result";
      item.style.height = "80px";
      editor.decorateMarker(marker, {
        type: "block",
        item,
        position: "after",
      });
      const editorElement = lumine.views.getView(editor);

      await waitUntil(() => {
        mainModule.updateGuide(editor, editorElement);
        return item.isConnected && editorElement.querySelector(".indent-guide-layer .indent-guide");
      });

      const layer = editorElement.querySelector(".indent-guide-layer");
      expect(layer.parentElement).toBe(editorElement.querySelector(".scroll-view"));
      const block = item.getBoundingClientRect();
      for (const node of layer.querySelectorAll(".indent-guide")) {
        const bounds = node.getBoundingClientRect();
        expect(bounds.bottom <= block.top + 0.5 || bounds.top >= block.bottom - 0.5).toBeTrue();
      }
    });

    it("clips viewport guides and updates them as scrolling reveals other rows", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("a\n" + "  b\n".repeat(200) + "c\n");
      const editorElement = lumine.views.getView(editor);
      editorElement.style.height = "120px";
      const component = editorElement.component;
      component.didResize();
      await renderGuides(editor, editorElement);

      // With a short viewport over a long buffer the mounted tiles must reach
      // past the visible rows; smooth scrolling reveals those rows without a
      // full update, so the guides have to be there already.
      await waitUntil(() => {
        mainModule.updateGuide(editor, editorElement);
        return component.getLastVisibleRow() + 1 < component.getRenderedEndRow();
      });

      const guide = editorElement.querySelector(".indent-guide-layer .indent-guide");
      const guideBottom = parseFloat(guide.style.top) + parseFloat(guide.style.height);
      expect(guideBottom).toBeLessThanOrEqual(editorElement.getHeight());
      editorElement.setScrollTop(48);
      await waitUntil(() => {
        mainModule.updateGuide(editor, editorElement);
        return editorElement.querySelector(".indent-guide")?.style.top === "0px";
      });
      expect(
        parseFloat(editorElement.querySelector(".indent-guide").style.height),
      ).toBeLessThanOrEqual(editorElement.getHeight());
    });

    it("survives an editor update landing after the editor is destroyed", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("a\n  b\n");
      const editorElement = lumine.views.getView(editor);
      const component = editorElement.component;
      await lumine.packages.deactivatePackage("indent-guide");

      // The after-measure phase is scheduled through the view registry and can
      // flush after the editor is destroyed, once editor.component is null.
      // Stand in for the core method so the spec exercises only the wrapper.
      const original = spyOn(component, "updateSyncAfterMeasuringContent");
      mainModule = (await lumine.packages.activatePackage("indent-guide")).mainModule;
      spyOn(mainModule, "updateGuide");
      editor.destroy();
      expect(editor.component).toBeNull();

      expect(() => component.updateSyncAfterMeasuringContent()).not.toThrow();
      expect(mainModule.updateGuide).not.toHaveBeenCalled();
      expect(original).toHaveBeenCalled();
    });

    it("removes guide layers on deactivation", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("a\n  b\n");
      const editorElement = lumine.views.getView(editor);
      await renderGuides(editor, editorElement);

      await lumine.packages.deactivatePackage("indent-guide");
      expect(editorElement.querySelector(".indent-guide-layer")).toBeNull();
      expect(editorElement.querySelector(".indent-guide")).toBeNull();
    });
  });
});
