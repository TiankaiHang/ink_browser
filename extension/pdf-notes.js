import { AnnotationEditorType } from "./vendor/pdf.mjs";

export const HIGHLIGHT_COLOR = [255, 218, 85];

export function notePopup(rect, contents) {
  if (!contents) return undefined;
  const [,, right, top] = rect;
  return { contents, rect: [right + 1, top - 100, right + 181, top] };
}

export function selectedHighlights(selection, pages, viewports) {
  if (!selection || selection.isCollapsed || !selection.rangeCount) return [];
  const range = selection.getRangeAt(0);
  const highlights = [];
  for (const page of pages) {
    const layer = page.querySelector(".textLayer");
    const viewport = viewports.get(page);
    if (!layer || !viewport || !range.intersectsNode(layer)) continue;
    const bounds = page.getBoundingClientRect();
    const boxes = [];
    let firstRect, lastRect;
    for (const span of layer.querySelectorAll('span[role="presentation"]')) {
      const text = span.firstChild;
      if (text?.nodeType !== Node.TEXT_NODE || !text.textContent.trim() || !range.intersectsNode(text)) continue;
      const part = document.createRange();
      part.setStart(text, range.startContainer === text ? range.startOffset : 0);
      part.setEnd(text, range.endContainer === text ? range.endOffset : text.length);
      for (const rect of part.getClientRects()) {
        const left = Math.max(rect.left, bounds.left);
        const top = Math.max(rect.top, bounds.top);
        const right = Math.min(rect.right, bounds.right);
        const bottom = Math.min(rect.bottom, bounds.bottom);
        if (left >= right || top >= bottom) continue;
        lastRect = { left, top, right, bottom };
        firstRect ||= lastRect;
        const [x1, y1] = viewport.convertToPdfPoint(left - bounds.left, top - bounds.top);
        const [x2, y2] = viewport.convertToPdfPoint(right - bounds.left, bottom - bounds.top);
        boxes.push([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
      }
    }
    if (boxes.length) highlights.push({ pageIndex: Number(page.dataset.page) - 1, boxes, firstRect, lastRect });
  }
  return highlights.sort((a, b) => a.pageIndex - b.pageIndex);
}

export function highlightAnnotation({ pageIndex, boxes }, contents) {
  const rect = [Infinity, Infinity, -Infinity, -Infinity];
  const quadPoints = [];
  const outlines = [];
  for (const [left, bottom, right, top] of boxes) {
    rect[0] = Math.min(rect[0], left);
    rect[1] = Math.min(rect[1], bottom);
    rect[2] = Math.max(rect[2], right);
    rect[3] = Math.max(rect[3], top);
    quadPoints.push(left, top, right, top, left, bottom, right, bottom);
    outlines.push([left, top, right, top, right, bottom, left, bottom]);
  }
  return {
    annotationType: AnnotationEditorType.HIGHLIGHT, pageIndex, rect, quadPoints, outlines,
    color: HIGHLIGHT_COLOR, opacity: .65, rotation: 0,
    popup: notePopup(rect, contents)
  };
}

export function highlightBoxes({ quadPoints, rect }, viewport) {
  const rects = [];
  if (quadPoints?.length) {
    for (let i = 0; i < quadPoints.length; i += 8) {
      rects.push([quadPoints[i], quadPoints[i + 5], quadPoints[i + 2], quadPoints[i + 1]]);
    }
  } else if (rect) rects.push(rect);
  return rects.map(([x1, y1, x2, y2]) => {
    const [left, top] = viewport.convertToViewportPoint(x1, y1);
    const [right, bottom] = viewport.convertToViewportPoint(x2, y2);
    return { x: Math.min(left, right), y: Math.min(top, bottom), width: Math.abs(left - right), height: Math.abs(top - bottom) };
  });
}
