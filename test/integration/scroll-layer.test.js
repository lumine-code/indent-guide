const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Indent guides during vertical motion", () => {
  let editor, element, main, port;

  beforeEach(async (t) => {
    const media = window.matchMedia.bind(window);
    const preference = Object.assign(new EventTarget(), { matches: false });
    t.mock.method(window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? preference : media(query),
    );
    await lumine.packages.activatePackage("language-text");
    const workspace = lumine.workspace.getElement();
    workspace.style.height = "600px";
    globalThis.attachToDOM(workspace);
    main = (await lumine.packages.activatePackage("indent-guide")).mainModule;
    editor = await lumine.workspace.open();
    editor.update({ nativeScrolling: true, wheelScrollMultiplier: 0.5, softWrapped: false });
    editor.setTabLength(2);
    editor.setText("start\n  a\n  b\nend\n".repeat(300));
    editor.setCursorBufferPosition([1, 2]);
    element = editor.getElement();
    await waitForFrames(() => element.isVisible() && element.querySelector(".indent-guide"), {
      description: "measured editor and guides",
    });
    element.setUpdatedSynchronously(true);
    port = element.getComponent().refs.clientContainer;
    // Let Chromium sample the timelines, then end each gesture explicitly.
    // An instantaneous test write can otherwise deliver scrollend first.
    const holdMotion = (event) => {
      if (event.isTrusted) event.stopImmediatePropagation();
    };
    port.addEventListener("scrollend", holdMotion, true);
    t.after(() => port.removeEventListener("scrollend", holdMotion, true));
  });

  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("indent-guide");
  });

  function move(delta) {
    port.scrollTop += delta;
    port.dispatchEvent(new Event("scroll"));
    const layout = element.getVerticalScrollLayerLayout();
    assert.ok(layout?.animated);
    return layout;
  }

  async function waitForPaint() {
    const row = element.getFirstVisibleScreenRow() + 2;
    const offset = element.pixelPositionAfterBlocksForScreenRow(row, { viewport: true });
    const viewport = element.querySelector(".scroll-view");
    await waitForFrames(
      () => {
        const line = element.querySelector(`.lines .line[data-screen-row="${row}"]`);
        return (
          line &&
          Math.abs(
            line.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset,
          ) <= 1
        );
      },
      { description: "the text timeline to sample the new scroll position" },
    );
  }

  function assertAlignment(layer) {
    const first = element.getFirstVisibleScreenRow();
    const last = element.getLastVisibleScreenRow();
    const guides = [...layer.querySelectorAll(".indent-guide")].map((node) =>
      node.getBoundingClientRect(),
    );
    let seen = 0;
    for (const line of element.querySelectorAll(".lines .line[data-screen-row]")) {
      if (line.textContent.trim() !== "a") continue;
      const row = Number(line.dataset.screenRow);
      if (row <= first || row + 1 >= last) continue;
      const top = line.getBoundingClientRect().top;
      assert.ok(
        guides.some((rect) => Math.abs(rect.top - top) < 0.1),
        "guide starts on its row",
      );
      seen++;
    }
    assert.ok(seen > 0);
  }

  it("uses the text timeline without writing every visible segment on a small reversal", async (t) => {
    const bind = t.mock.method(element, "bindVerticalScrollLayer");
    element.setScrollTop(900);
    move(16);
    assert.equal(bind.mock.callCount(), 1);
    const surface = bind.mock.calls[0].arguments[0];
    assert.equal(surface.getAnimations()[0].timeline, element.component.nativeScroll.timeline);
    const layer = element.querySelector(".indent-guide-layer");
    assertAlignment(layer);
    await waitForPaint();
    assertAlignment(layer);
    const writes = new MutationObserver(() => {});
    t.after(() => writes.disconnect());
    writes.observe(layer, { attributes: true, attributeFilter: ["style"], subtree: true });
    for (const delta of [3, 5, -4, 1]) {
      move(delta);
      assertAlignment(layer);
    }
    assert.equal(bind.mock.callCount(), 1);
    assert.equal(
      writes.takeRecords().filter(({ target }) => target.matches(".indent-guide")).length,
      0,
    );
    await waitForPaint();
    assertAlignment(layer);
    port.dispatchEvent(new Event("scrollend"));
    element.getComponent().updateSync();
    assert.equal(surface.getAnimations().length, 0);
    assert.equal(surface.style.transform, "");
    // Releasing the selection must not restore fractional logical offsets
    // when the text stayed on the last displayed device pixel.
    assertAlignment(layer);
  });

  it("uses the displayed pixel after a fractional reveal with and without native motion", () => {
    const layer = element.querySelector(".indent-guide-layer");
    for (const nativeScrolling of [true, false]) {
      editor.update({ nativeScrolling });
      const top = 601.5 / window.devicePixelRatio;
      element.setScrollTop(top);
      element.getComponent().updateSync();
      assert.equal(element.getScrollTop(), top);
      assertAlignment(layer);
    }
  });

  it("covers both mounted viewports before the timeline samples a large impulse and reversal", async () => {
    const height = editor.getLineHeightInPixels();
    element.setScrollTop(height * 200);
    move(3);
    await waitForPaint();
    const layer = element.querySelector(".indent-guide-layer");
    const delta = 2 * height * 18;
    const nodeAt = (row) => {
      const top = element.pixelPositionAfterBlocksForScreenRow(row);
      const origin = element.getVerticalScrollLayerLayout().origin;
      return [...layer.querySelectorAll(".indent-guide")].find(
        (node) => Math.abs(parseFloat(node.style.top) + origin - top) < 0.1,
      );
    };
    const retained = nodeAt(221);
    assert.ok(retained, "a block in the overlap");
    for (const distance of [delta, -delta]) {
      const oldFirst = element.getFirstVisibleScreenRow();
      const oldLast = element.getLastVisibleScreenRow();
      const layout = move(distance);
      assert.ok(nodeAt(221) === retained, "overlapping block keeps its painted node");
      const first = element.getFirstVisibleScreenRow();
      const last = element.getLastVisibleScreenRow();
      assert.ok(Math.abs(first - oldFirst) > 12);
      const from = Math.max(layout.firstScreenRow, Math.min(first, oldFirst));
      const to = Math.min(layout.lastScreenRow, Math.max(last, oldLast));
      assert.ok(from < first - 12 || to > last + 12, "earlier viewport is still mounted");
      const segments = [...layer.querySelectorAll(".indent-guide")].map((node) => [
        parseFloat(node.style.top) + layout.origin,
        parseFloat(node.style.height),
      ]);
      for (let row = from; row <= to; row++) {
        if (row % 4 !== 1 && row % 4 !== 2) continue;
        const y = element.pixelPositionAfterBlocksForScreenRow(row) + height / 2;
        assert.ok(
          segments.some(([top, size]) => y >= top && y < top + size),
          `guide covers row ${row}`,
        );
      }
      await waitForPaint();
      assertAlignment(layer);
    }
    port.dispatchEvent(new Event("scrollend"));
    element.getComponent().updateSync();
    assertAlignment(layer);
  });

  it("keeps the guides on the same pixels through a reversal and release at fractional zoom", async (t) => {
    const { webFrame } = require("electron");
    const previous = webFrame.getZoomFactor();
    t.after(() => webFrame.setZoomFactor(previous));
    webFrame.setZoomFactor(1.25);
    const frame = () => new Promise(requestAnimationFrame);
    await frame();
    editor.setText(("start\n    a\n    b\n" + "end".repeat(120) + "\n").repeat(400));
    element.getComponent().updateSync();
    const scale = window.devicePixelRatio;
    const layer = element.querySelector(".indent-guide-layer");
    const read = () => {
      const line = [...element.querySelectorAll(".lines .line[data-screen-row]")].find(
        (node) =>
          node.textContent.trim() === "a" &&
          Number(node.dataset.screenRow) > element.getFirstVisibleScreenRow() + 1,
      );
      assert.ok(line, "visible start of an indented block");
      const text = line.getBoundingClientRect();
      const guide = [...layer.querySelectorAll('.indent-guide[depth="1"]')]
        .map((node) => node.getBoundingClientRect())
        .find((rect) => Math.abs(rect.top - text.top) * scale < 0.25);
      assert.ok(guide, "inner guide starts on the same pixel as the line");
      return [guide.left, guide.top, guide.bottom];
    };
    // Keep the idle fallback from ending the gesture between the samples.
    const time = performance.now();
    t.mock.method(performance, "now", () => time);
    for (const [top, left] of [
      [803, 5],
      [827, 13],
      [809, 7],
    ]) {
      port.scrollTo({ top: top / scale, left: left / scale, behavior: "instant" });
      port.dispatchEvent(new Event("scroll"));
      assert.ok(element.getVerticalScrollLayerLayout().animated);
      await frame();
      await frame();
      assertAlignment(layer);
      read();
    }
    const moving = read();
    port.dispatchEvent(new Event("scrollend"));
    element.getComponent().updateSync();
    await frame();
    assert.ok(!element.getVerticalScrollLayerLayout().animated);
    assertAlignment(layer);
    read().forEach((value, i) =>
      assert.ok(
        Math.abs(value - moving[i]) * scale < 0.25,
        `guide coordinate ${i} moved on release`,
      ),
    );
  });

  it("keeps the first and last blocks aligned after rebasing a distant window", async () => {
    editor.setText("start\n  a\n  b\nend\n".repeat(11000));
    element.setScrollTop(540000);
    const layout = move(5);
    assert.ok(layout.origin > 0);
    const layer = element.querySelector(".indent-guide-layer");
    assertAlignment(layer);
    await waitForPaint();
    assertAlignment(layer);
    for (const guide of layer.querySelectorAll(".indent-guide"))
      assert.ok(Math.abs(parseFloat(guide.style.top)) < 100000);
    port.dispatchEvent(new Event("scrollend"));
    element.setScrollTop(800);
    assert.equal(move(-8).origin, 0);
    await waitForPaint();
    assertAlignment(layer);
  });

  it("releases the binding on layer replacement and package deactivation", async (t) => {
    const bind = t.mock.method(element, "bindVerticalScrollLayer");
    move(16);
    assert.equal(bind.mock.callCount(), 1);
    const first = bind.mock.calls[0].arguments[0];
    element.querySelector(".indent-guide-layer").remove();
    move(20);
    assert.equal(first.getAnimations().length, 0);
    assert.equal(bind.mock.callCount(), 2);
    const current = bind.mock.calls[1].arguments[0];
    assert.equal(current.getAnimations().length, 1);
    await lumine.packages.deactivatePackage("indent-guide");
    assert.equal(current.getAnimations().length, 0);
    assert.equal(current.isConnected, false);
    assert.equal(element.verticalScrollLayers.size, 0);
  });

  it("leaves a nested guide layer alone when retiring the outer editor", () => {
    const nested = document.createElement("div");
    nested.innerHTML = '<div class="indent-guide-layer"><div class="indent-guide"></div></div>';
    element.appendChild(nested);
    main.removeGuides(element);
    assert.notEqual(nested.querySelector(".indent-guide-layer .indent-guide"), null);
    nested.remove();
  });
});
