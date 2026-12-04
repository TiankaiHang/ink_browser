import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { AnnotationType, getDocument, VerbosityLevel } from "../extension/vendor/pdf.mjs";
import { highlightAnnotation, highlightBoxes, notePopup } from "../extension/pdf-notes.js";
import { makeFixture } from "./fixture.mjs";

const options = {
  standardFontDataUrl: fileURLToPath(new URL("../extension/vendor/standard_fonts/", import.meta.url)),
  verbosity: VerbosityLevel.ERRORS
};

test("a PDF export preserves text highlights and their notes across saves", async t => {
  const loading = getDocument({ ...options, data: new Uint8Array(makeFixture()) });
  t.after(() => loading.destroy());
  const pdf = await loading.promise;
  const boxes = [[40, 577, 128, 603], [38, 547, 176, 559]];
  const id = "pdfjs_internal_editor_1";
  const firstNote = "第一条笔记\nSecond line";
  const annotation = highlightAnnotation({ pageIndex: 0, boxes }, firstNote);
  pdf.annotationStorage.setValue(id, annotation);

  async function checkExport(contents) {
    const bytes = await pdf.saveDocument();
    assert.equal(Buffer.from(bytes.subarray(0, 5)).toString(), "%PDF-");
    const exported = getDocument({ ...options, data: bytes });
    try {
      const page = await (await exported.promise).getPage(1);
      const annotations = await page.getAnnotations({ intent: "display" });
      const [highlight] = annotations.filter(item => item.annotationType === AnnotationType.HIGHLIGHT);
      assert.equal(annotations.filter(item => item.annotationType === AnnotationType.HIGHLIGHT).length, 1);
      assert.equal(highlight.contentsObj.str, contents);
      assert.equal(highlight.hasAppearance, true);
      assert.deepEqual([...highlight.quadPoints], annotation.quadPoints);
      assert.deepEqual(highlightBoxes(highlight, page.getViewport({ scale: 2, rotation: 90 })), [
        { x: 1154, y: 80, width: 52, height: 176 },
        { x: 1094, y: 76, width: 24, height: 276 }
      ]);
      const context = createCanvas(480, 640).getContext("2d");
      await page.render({ canvasContext: context, viewport: page.getViewport({ scale: 1 }) }).promise;
      const [red, green, blue] = context.getImageData(120, 41, 1, 1).data;
      assert.ok(red > 240 && green > 200 && blue < 200, "saved highlight is visible on the page");
    } finally {
      await exported.destroy();
    }
  }

  await checkExport(firstNote);
  const updatedNote = "修改后的笔记";
  pdf.annotationStorage.setValue(id, { popup: notePopup(annotation.rect, updatedNote) });
  await checkExport(updatedNote);
});
