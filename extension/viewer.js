import { AnnotationType, getDocument, getPdfFilenameFromUrl, GlobalWorkerOptions, TextLayer, PasswordResponses } from "./vendor/pdf.mjs";
import { readSettings, saveSettings, applyMaterial, THEMES, sourceFromViewer, pdfSource, isExcluded } from "./settings.js";
import { createPaperPattern } from "./paper.js";
import { attachPdfZoom, clampScale, anchoredScroll } from "./zoom.js";
import { HIGHLIGHT_COLOR, highlightAnnotation, highlightBoxes, notePopup, selectedHighlights } from "./pdf-notes.js";

GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.mjs", import.meta.url).href;
const $ = id => document.getElementById(id);
let settings = await readSettings();
let pdf = null;
let loading = null;
let generation = 0;
let documentGeneration = 0;
let observer;
let currentPage = 1;
let zoom = "fit";
let raw = false;
let source = sourceFromViewer(location);
let filename = "document.pdf";
let saving = null;
let queue = Promise.resolve();
let passwordCallback;
const tasks = new Set();
const visible = new Set();
let statusTimer;
let zoomFrame;
let zoomAnchor;
const pageDimensions = new Map();
const viewports = new WeakMap();
const existingHighlights = new WeakMap();
const addedHighlights = new Map();
const highlightActions = $("highlight-actions");
let highlightId = 0;
let highlighterActive = false;
let highlightContext;
let selectionFrame;
let selectionPointer;
let noteDraft;

function status(message, temporary = false) {
  clearTimeout(statusTimer);
  $("status").textContent = message;
  if (temporary) statusTimer = setTimeout(() => { $("status").textContent = ""; }, 6000);
}
function darkEnabled() { return settings.enabled && settings.pdfEnabled && !raw && !isExcluded(source, settings); }
function paint() {
  applyMaterial(settings);
  $("material").value = settings.material;
  $("original").textContent = raw ? "深色阅读" : "查看原色";
  $("original").setAttribute("aria-pressed", String(raw));
}
function setControls(enabled) {
  for (const id of ["page-number", "next", "previous", "zoom", "zoom-in", "zoom-out", "original", "highlight"]) $(id).disabled = !enabled;
  $("download").disabled = !enabled || saving === pdf;
  if (enabled) {
    $("previous").disabled = currentPage === 1;
    $("next").disabled = currentPage === pdf.numPages;
  }
}
function cancelRender() {
  generation++;
  observer?.disconnect();
  visible.clear();
  cancelAnimationFrame(selectionFrame);
  selectionFrame = null;
  endSelectionPointer();
  hideHighlightActions();
  for (const task of tasks) task.cancel();
  tasks.clear();
  queue = Promise.resolve();
}
function viewportFor(page) {
  const base = page.getViewport({ scale: 1 });
  const available = Math.max(240, document.documentElement.clientWidth - 48);
  const scale = zoom === "fit" ? Math.min(available / base.width, 1.7) : zoom;
  return page.getViewport({ scale });
}
function pageSize(node, viewport) {
  pageDimensions.set(Number(node.dataset.page), { width: viewport.width / viewport.scale, height: viewport.height / viewport.scale });
  node.style.width = `${viewport.width}px`;
  node.style.height = `${viewport.height}px`;
  node.style.setProperty("--scale-factor", viewport.scale);
  node.style.setProperty("--user-unit", viewport.userUnit || 1);
  node.style.setProperty("--total-scale-factor", "calc(var(--scale-factor) * var(--user-unit))");
}
function placeholder(node) {
  node.replaceChildren();
  const label = document.createElement("div");
  label.className = "page-placeholder";
  label.textContent = `第 ${node.dataset.page} 页`;
  node.append(label);
  delete node.dataset.rendered;
}
function updateHighlights(node) {
  const viewport = viewports.get(node);
  if (!viewport || !node.dataset.rendered) return;
  node.querySelectorAll(".pdf-highlights").forEach(layer => layer.remove());
  const marks = document.createElement("div");
  marks.className = "pdf-highlights marks";
  marks.setAttribute("aria-hidden", "true");
  const notes = document.createElement("div");
  notes.className = "pdf-highlights notes";
  const pageIndex = Number(node.dataset.page) - 1;
  function draw(annotation, contents, id) {
    const boxes = highlightBoxes(annotation, viewport);
    if (!boxes.length) return;
    if (id || darkEnabled()) {
      const color = annotation.color || HIGHLIGHT_COLOR;
      for (const { x, y, width, height } of boxes) {
        const mark = document.createElement("div");
        mark.className = "pdf-highlight";
        if (id) mark.dataset.highlightId = id;
        Object.assign(mark.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, backgroundColor: `rgba(${color.join(",")}, .34)` });
        marks.append(mark);
      }
    }
    if (!contents) return;
    const first = boxes[0];
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pdf-note";
    button.textContent = "▤";
    button.title = id ? "编辑高亮笔记" : "查看笔记";
    button.setAttribute("aria-label", button.title);
    button.style.left = `${Math.max(0, Math.min(viewport.width - 18, first.x + first.width + 3))}px`;
    button.style.top = `${Math.max(0, Math.min(viewport.height - 18, first.y - 14))}px`;
    button.addEventListener("click", () => showNote({ id, annotation, contents, readOnly: !id }));
    notes.append(button);
  }
  for (const annotation of existingHighlights.get(node) || []) draw(annotation, annotation.contentsObj?.str);
  for (const [id, annotation] of addedHighlights.get(pageIndex) || []) draw(annotation, annotation.popup?.contents, id);
  if (marks.childElementCount) node.append(marks);
  if (notes.childElementCount) node.append(notes);
}
async function renderPage(node, epoch) {
  if (epoch !== generation || !visible.has(node) || node.dataset.rendered) return;
  const activePdf = pdf;
  const page = await activePdf.getPage(Number(node.dataset.page));
  if (epoch !== generation) return;
  const viewport = viewportFor(page);
  viewports.set(node, viewport);
  pageSize(node, viewport);
  // Bound memory per canvas even on high-DPI screens or unusually large pages.
  const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(8_000_000 / (viewport.width * viewport.height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width * ratio);
  canvas.height = Math.ceil(viewport.height * ratio);
  const theme = THEMES[settings.material];
  const dark = darkEnabled();
  const context = canvas.getContext("2d", { alpha: false });
  const inkTexture = dark && settings.material === "paper" ? createPaperPattern((width, height) => {
    const tile = document.createElement("canvas"); tile.width = width; tile.height = height; return tile;
  }, context, theme.background) : null;
  const task = page.render({
    canvasContext: context,
    viewport,
    transform: [ratio, 0, 0, ratio, 0, 0],
    background: dark ? inkTexture || theme.background : "#ffffff",
    pageColors: dark ? { foreground: theme.foreground, background: theme.background, ink: true, inkTexture } : null
  });
  tasks.add(task);
  try { await task.promise; } finally { tasks.delete(task); }
  if (epoch !== generation || !visible.has(node)) { canvas.width = canvas.height = 0; return; }
  node.replaceChildren(canvas);
  node.dataset.rendered = "true";
  const text = await page.getTextContent();
  if (epoch !== generation || canvas.parentNode !== node) return;
  if (text.items.some(item => item.str?.trim())) {
    const container = document.createElement("div");
    container.className = "textLayer";
    node.append(container);
    const textLayer = new TextLayer({ textContentSource: text, container, viewport });
    tasks.add(textLayer);
    try { await textLayer.render(); } finally { tasks.delete(textLayer); }
    const end = document.createElement("div");
    end.className = "endOfContent";
    container.append(end);
  } else if (dark) {
    status("此页可能是扫描图片：已保留原色，扫描文字无法与图片分开改色。", true);
  }
  const annotations = await page.getAnnotations({ intent: "display" });
  if (epoch !== generation || canvas.parentNode !== node) return;
  existingHighlights.set(node, annotations.filter(annotation => annotation.annotationType === AnnotationType.HIGHLIGHT));
  updateHighlights(node);
}
function enqueue(node, epoch) {
  queue = queue.catch(() => {}).then(() => renderPage(node, epoch)).catch(error => {
    if (error.name === "RenderingCancelledException" || error.name === "AbortException" || epoch !== generation) return;
    console.error(error);
    const retry = document.createElement("button");
    retry.className = "page-placeholder";
    retry.textContent = `第 ${node.dataset.page} 页渲染失败，点击重试`;
    retry.addEventListener("click", () => { placeholder(node); enqueue(node, epoch); });
    node.replaceChildren(retry);
    status(`页面渲染失败：${error.message}`);
  });
}
async function layout(keepPage = true, anchor = null) {
  if (!pdf) return;
  cancelRender();
  const epoch = generation;
  const activePdf = pdf;
  const first = await activePdf.getPage(1);
  if (epoch !== generation) return;
  const viewport = viewportFor(first);
  const nodes = [];
  for (let number = 1; number <= activePdf.numPages; number++) {
    const node = document.createElement("article");
    node.className = "pdf-page";
    node.dataset.page = number;
    node.setAttribute("aria-label", `第 ${number} 页`);
    const dimension = pageDimensions.get(number);
    if (dimension) {
      const scale = zoom === "fit" ? Math.min(Math.max(240, document.documentElement.clientWidth - 48) / dimension.width, 1.7) : zoom;
      pageSize(node, { width: dimension.width * scale, height: dimension.height * scale, scale });
    } else pageSize(node, viewport);
    placeholder(node);
    nodes.push(node);
  }
  $("pages").replaceChildren(...nodes);
  $("pages").hidden = false;
  $("welcome").hidden = true;
  observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const node = entry.target;
      if (entry.isIntersecting) { visible.add(node); enqueue(node, epoch); }
      else {
        visible.delete(node);
        node.querySelectorAll("canvas").forEach(canvas => { canvas.width = canvas.height = 0; });
        placeholder(node);
      }
    }
  }, { rootMargin: "900px 0px" });
  nodes.forEach(node => observer.observe(node));
  $("zoom").textContent = zoom === "fit" ? "适宽" : `${Math.round(zoom * 100)}%`;
  if (anchor) {
    const node = nodes[anchor.page - 1];
    if (node) {
      const position = anchoredScroll(node.getBoundingClientRect(), anchor, { x: scrollX, y: scrollY });
      window.scrollTo({ ...position, behavior: "instant" });
    }
  } else if (keepPage) jump(currentPage);
}
function readingTop() { return document.querySelector(".toolbar").offsetHeight + 22; }
function jump(number) {
  currentPage = Math.max(1, Math.min(pdf?.numPages || 1, Number(number) || 1));
  const node = $("pages").children[currentPage - 1];
  if (node) window.scrollTo({ top: node.getBoundingClientRect().top + scrollY - readingTop(), behavior: "instant" });
  $("page-number").value = currentPage;
  if (pdf) setControls(true);
  if (source) history.replaceState(null, "", `${location.pathname}${location.search}#page=${currentPage}`);
}
let scrollFrame;
window.addEventListener("scroll", () => {
  hideHighlightActions();
  if (scrollFrame || !pdf) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = null;
    if (!pdf) return;
    const top = readingTop() + 5;
    const near = [...visible].filter(node => node.getBoundingClientRect().bottom > top).sort((a, b) => Number(a.dataset.page) - Number(b.dataset.page))[0];
    if (near) currentPage = Number(near.dataset.page);
    $("page-number").value = currentPage;
    setControls(true);
  });
}, { passive: true });

async function open(input, name) {
  const ticket = ++documentGeneration;
  cancelRender();
  cancelAnimationFrame(zoomFrame);
  zoomFrame = null;
  zoomAnchor = null;
  pageDimensions.clear();
  addedHighlights.clear();
  setHighlighter(false);
  $("note-dialog").close();
  pdf = null;
  setControls(false);
  await loading?.destroy();
  if (ticket !== documentGeneration) return;
  $("pages").replaceChildren();
  $("pages").hidden = true;
  $("welcome").hidden = false;
  $("password-dialog").close();
  $("progress").style.width = "0";
  setFilename(name);
  status("正在打开 PDF…");
  const parameters = {
    cMapUrl: new URL("./vendor/cmaps/", import.meta.url).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("./vendor/standard_fonts/", import.meta.url).href,
    wasmUrl: new URL("./vendor/wasm/", import.meta.url).href,
    iccUrl: new URL("./vendor/iccs/", import.meta.url).href,
    isEvalSupported: false,
    useWorkerFetch: true,
    enableXfa: false,
    ...(typeof input === "string" ? { url: input, withCredentials: true } : { data: input })
  };
  const activeLoading = loading = getDocument(parameters);
  activeLoading.onProgress = ({ loaded, total }) => { if (ticket === documentGeneration && total) $("progress").style.width = `${Math.min(100, loaded / total * 100)}%`; };
  activeLoading.onPassword = (callback, reason) => {
    if (ticket !== documentGeneration) return;
    passwordCallback = callback;
    $("password-message").textContent = reason === PasswordResponses.INCORRECT_PASSWORD ? "密码不正确，请再试一次。" : "密码只用于在本机解锁这份文件。";
    if (!$("password-dialog").open) $("password-dialog").showModal();
    $("password").focus();
  };
  try {
    const document = await activeLoading.promise;
    if (ticket !== documentGeneration) { await activeLoading.destroy(); return; }
    pdf = document;
    currentPage = Math.max(1, Math.min(pdf.numPages, Number(new URLSearchParams(location.hash.slice(1)).get("page")) || 1));
    $("page-total").textContent = pdf.numPages;
    $("page-number").max = pdf.numPages;
    $("progress").style.width = "100%";
    $("password-dialog").close();
    setControls(true);
    status("");
    if (typeof input === "string") {
      pdf.getMetadata().then(({ contentDispositionFilename }) => {
        if (ticket === documentGeneration && contentDispositionFilename) setFilename(contentDispositionFilename);
      }).catch(() => {});
    }
    await layout();
  } catch (error) {
    if (ticket !== documentGeneration) return;
    console.error(error);
    $("progress").style.width = "0";
    status(`无法打开 PDF：${error.message}。在线文件可先下载，再选择本地文件打开。`);
  }
}
function fileName(url) {
  let fallback;
  try { fallback = decodeURIComponent(new URL(url).pathname.split("/").pop()); } catch {}
  return getPdfFilenameFromUrl(url, fallback || "document.pdf");
}
function setFilename(name) {
  filename = name?.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim().replace(/\.+$/, "") || "document.pdf";
  if (!/\.pdf$/i.test(filename)) filename += ".pdf";
  $("doc-title").textContent = filename;
  document.title = `${filename} · 墨阅`;
}
async function openFile(file) {
  if (!file) return;
  source = null;
  history.replaceState(null, "", location.pathname);
  raw = false;
  paint();
  try { await open(new Uint8Array(await file.arrayBuffer()), file.name); }
  catch (error) { status(`文件读取失败：${error.message}`); }
}
$("open-file").addEventListener("click", () => $("file-input").click());
$("choose-file").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", event => { openFile(event.target.files[0]); event.target.value = ""; });
$("url-form").addEventListener("submit", event => {
  event.preventDefault();
  const value = pdfSource($("pdf-url").value);
  if (!value || !/^https?:/.test(value)) { status("请输入 HTTP 或 HTTPS 的 PDF 链接。"); return; }
  const url = new URL(value);
  const hash = url.hash;
  url.hash = "";
  history.replaceState(null, "", `${location.pathname}?file=${encodeURIComponent(url.href)}${hash}`);
  source = url.href;
  open(source, fileName(source));
});
$("previous").addEventListener("click", () => jump(currentPage - 1));
$("next").addEventListener("click", () => jump(currentPage + 1));
$("page-number").addEventListener("change", event => jump(event.target.value));
function changeZoom(delta) {
  requestZoom(clampScale(currentScale() + delta));
}
function currentScale() {
  const node = $("pages").children[currentPage - 1];
  return zoom === "fit" ? Number(node?.style.getPropertyValue("--scale-factor")) || 1 : zoom;
}
function captureZoomAnchor(point) {
  const clientX = point?.clientX ?? innerWidth / 2;
  const clientY = Math.max(readingTop(), point?.clientY ?? innerHeight / 2);
  const nodes = [...$("pages").children];
  const node = nodes.find(node => { const rect = node.getBoundingClientRect(); return rect.top <= clientY && rect.bottom >= clientY; }) || nodes[currentPage - 1];
  if (!node) return null;
  const rect = node.getBoundingClientRect();
  return { page: Number(node.dataset.page), x: (clientX - rect.left) / rect.width, y: (clientY - rect.top) / rect.height, clientX, clientY };
}
function requestZoom(scale, point) {
  if (!pdf) return;
  zoomAnchor = captureZoomAnchor(point);
  zoom = clampScale(scale);
  if (zoomFrame) return;
  zoomFrame = requestAnimationFrame(() => {
    zoomFrame = null;
    const anchor = zoomAnchor;
    zoomAnchor = null;
    layout(true, anchor).catch(error => status(error.message));
  });
}
attachPdfZoom(window, {
  isEnabled: event => Boolean(pdf && !$("password-dialog").open && !$("note-dialog").open && !event.target?.closest?.("input,textarea,select,[contenteditable=true]")),
  getScale: currentScale,
  onZoom: requestZoom,
  onFit: () => { zoom = "fit"; layout(); }
});
$("zoom-in").addEventListener("click", () => changeZoom(.2));
$("zoom-out").addEventListener("click", () => changeZoom(-.2));
$("zoom").addEventListener("click", () => { zoom = "fit"; layout(); });
$("original").addEventListener("click", () => { raw = !raw; paint(); layout(); });
$("material").addEventListener("change", async event => {
  try { settings = await saveSettings({ material: event.target.value }); paint(); }
  catch (error) { status(`设置保存失败：${error.message}`); }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  readSettings().then(value => { settings = value; paint(); return layout(); }).catch(error => status(error.message));
});
function showNote(draft) {
  noteDraft = draft;
  $("note-title").textContent = draft.readOnly ? "PDF 笔记" : draft.contents ? "编辑笔记" : "添加笔记";
  $("note-text").value = draft.contents || "";
  $("note-text").readOnly = Boolean(draft.readOnly);
  $("note-text").required = !draft.id && !draft.readOnly;
  $("note-text").setCustomValidity("");
  $("apply-note").hidden = Boolean(draft.readOnly);
  $("close-note").textContent = draft.readOnly ? "关闭" : "取消";
  $("note-dialog").showModal();
}
function hideHighlightActions() {
  highlightActions.hidden = true;
  highlightContext = null;
}
function showHighlightActions(context, anchor, backward = false) {
  const toolbarBottom = $("progress").getBoundingClientRect().bottom;
  if (anchor.bottom < toolbarBottom || anchor.top > innerHeight) {
    hideHighlightActions();
    return;
  }
  highlightContext = context;
  $("quick-highlight").hidden = Boolean(context.id);
  $("quick-delete").hidden = !context.id;
  $("quick-note").textContent = context.contents ? "编辑笔记" : "添加笔记";
  highlightActions.hidden = false;
  const { offsetWidth: width, offsetHeight: height } = highlightActions;
  const horizontal = backward ? anchor.left : anchor.right;
  const left = Math.max(8, Math.min(horizontal - width / 2, document.documentElement.clientWidth - width - 8));
  const above = anchor.top - height - 8;
  const below = anchor.bottom + 8;
  const bottomLimit = innerHeight - height - 8;
  const top = (backward || below > bottomLimit) && above >= toolbarBottom + 8 ? above : Math.min(below, bottomLimit);
  highlightActions.style.left = `${left}px`;
  highlightActions.style.top = `${top}px`;
}
function setHighlighter(active) {
  highlighterActive = active;
  $("highlight").setAttribute("aria-pressed", String(active));
  $("pages").classList.toggle("highlighter-active", active);
  hideHighlightActions();
}
function refreshSelection(commit = false) {
  if (!pdf || selectionPointer || $("note-dialog").open || $("password-dialog").open) return;
  const selection = document.getSelection();
  const highlights = selectedHighlights(selection, visible, viewports);
  if (!highlights.length) {
    if (highlightContext?.highlights) hideHighlightActions();
    return;
  }
  if (commit && highlighterActive) {
    addHighlights(highlights);
    hideHighlightActions();
    selection.removeAllRanges();
    return;
  }
  const range = selection.getRangeAt(0);
  const backward = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
  showHighlightActions({ highlights }, backward ? highlights[0].firstRect : highlights.at(-1).lastRect, backward);
}
function scheduleSelectionRefresh(commit = false) {
  if (selectionFrame && !commit) return;
  cancelAnimationFrame(selectionFrame);
  selectionFrame = requestAnimationFrame(() => {
    selectionFrame = null;
    refreshSelection(commit);
  });
}
document.addEventListener("pointerdown", event => {
  if (highlightActions.contains(event.target)) return;
  hideHighlightActions();
  if (event.button !== 0 || !event.isPrimary) return;
  const layer = event.target.closest("#pages .textLayer");
  if (!layer) return;
  selectionPointer = { id: event.pointerId, layer };
  layer.classList.add("selecting");
});
function endSelectionPointer() {
  selectionPointer?.layer.classList.remove("selecting");
  selectionPointer = null;
}
window.addEventListener("pointerup", event => {
  if (selectionPointer?.id !== event.pointerId) return;
  endSelectionPointer();
  scheduleSelectionRefresh(event.pointerType !== "touch");
});
window.addEventListener("pointercancel", event => {
  if (selectionPointer?.id !== event.pointerId) return;
  endSelectionPointer();
  scheduleSelectionRefresh();
});
window.addEventListener("blur", () => {
  endSelectionPointer();
  hideHighlightActions();
});
document.addEventListener("selectionchange", () => {
  if (!selectionPointer) scheduleSelectionRefresh();
});
$("pages").addEventListener("click", event => {
  if (event.detail !== 1 || !document.getSelection().isCollapsed || event.target.closest("button")) return;
  const node = event.target.closest(".pdf-page");
  if (!node) return;
  // The marks leave pointer events to the text layer so a new selection can start on a highlight.
  for (const mark of [...node.querySelectorAll("[data-highlight-id]")].reverse()) {
    const rect = mark.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) continue;
    const id = mark.dataset.highlightId;
    const annotation = addedHighlights.get(Number(node.dataset.page) - 1)?.get(id);
    if (!annotation) continue;
    showHighlightActions({ id, annotation, contents: annotation.popup?.contents }, rect);
    break;
  }
});
$("highlight").addEventListener("click", () => setHighlighter(!highlighterActive));
highlightActions.addEventListener("mousedown", event => event.preventDefault());
$("quick-highlight").addEventListener("click", () => {
  if (!highlightContext?.highlights) return;
  addHighlights(highlightContext.highlights);
  hideHighlightActions();
  document.getSelection().removeAllRanges();
});
$("quick-note").addEventListener("click", () => {
  if (!highlightContext) return;
  const draft = highlightContext;
  hideHighlightActions();
  document.getSelection().removeAllRanges();
  showNote(draft);
});
$("close-note").addEventListener("click", () => $("note-dialog").close());
$("note-dialog").addEventListener("close", () => {
  if (!$("note-dialog").open) noteDraft = null;
});
$("note-text").addEventListener("input", event => event.target.setCustomValidity(""));
$("note-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!pdf || !noteDraft || noteDraft.readOnly) return;
  const contents = $("note-text").value.trim();
  if (noteDraft.id) {
    const { id, annotation } = noteDraft;
    pdf.annotationStorage.setValue(id, { popup: notePopup(annotation.rect, contents) });
    updatePageHighlights(annotation.pageIndex);
  } else {
    if (!contents) {
      $("note-text").setCustomValidity("请输入笔记内容。");
      $("note-text").reportValidity();
      return;
    }
    addHighlights(noteDraft.highlights, contents);
  }
  $("note-dialog").close();
  status("已记录，点击「保存 PDF」将高亮和笔记写入文件。", true);
});
function addHighlights(highlights, contents) {
  for (const highlight of highlights) {
    const { pageIndex } = highlight;
    const annotation = highlightAnnotation(highlight, contents);
    // Match the editor storage key prefix recognized by the bundled PDF.js worker.
    const id = `pdfjs_internal_editor_${++highlightId}`;
    const pageHighlights = addedHighlights.get(pageIndex) || new Map();
    pageHighlights.set(id, annotation);
    addedHighlights.set(pageIndex, pageHighlights);
    pdf.annotationStorage.setValue(id, annotation);
    updatePageHighlights(pageIndex);
  }
}
function updatePageHighlights(pageIndex) {
  const node = $("pages").children[pageIndex];
  if (node) updateHighlights(node);
}
$("quick-delete").addEventListener("click", () => {
  if (!pdf || !highlightContext?.id) return;
  const { id, annotation: { pageIndex } } = highlightContext;
  addedHighlights.get(pageIndex).delete(id);
  pdf.annotationStorage.remove(id);
  updatePageHighlights(pageIndex);
  hideHighlightActions();
});
async function downloadPdf() {
  const activePdf = pdf;
  if (!activePdf || activePdf === saving) return;
  saving = activePdf;
  $("download").disabled = true;
  try {
    const data = await (activePdf.annotationStorage.size ? activePdf.saveDocument() : activePdf.getData());
    if (activePdf !== pdf) return;
    const url = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    status(`已发送到浏览器下载：${filename}`, true);
  } catch (error) {
    if (activePdf === pdf) status(`PDF 保存失败：${error.message}`);
  } finally {
    if (saving === activePdf) saving = null;
    if (activePdf === pdf) $("download").disabled = false;
  }
}
$("download").addEventListener("click", downloadPdf);
$("password-form").addEventListener("submit", event => {
  event.preventDefault();
  const password = $("password").value;
  $("password").value = "";
  $("password-dialog").close();
  passwordCallback?.(password);
  passwordCallback = null;
});
async function cancelPassword() {
  documentGeneration++;
  await loading?.destroy();
  $("password").value = "";
  $("password-dialog").close();
  passwordCallback = null;
  status("已取消打开加密文件。");
}
$("cancel-password").addEventListener("click", cancelPassword);
$("password-dialog").addEventListener("cancel", event => { event.preventDefault(); cancelPassword(); });
let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (zoom === "fit") layout(); }, 180); });
window.addEventListener("dragover", event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); document.body.classList.add("dragging"); } });
window.addEventListener("dragleave", event => { if (!event.relatedTarget) document.body.classList.remove("dragging"); });
window.addEventListener("drop", event => {
  event.preventDefault(); document.body.classList.remove("dragging");
  const file = event.dataTransfer.files[0];
  if (file && (file.type === "application/pdf" || /\.pdf$/i.test(file.name))) openFile(file);
  else status("请选择 PDF 文件。");
});
window.addEventListener("keydown", event => {
  if (!pdf || $("password-dialog").open || $("note-dialog").open) return;
  if (event.key === "Escape" && (highlighterActive || highlightContext)) {
    event.preventDefault();
    setHighlighter(false);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") {
    event.preventDefault();
    downloadPdf();
    return;
  }
  if (event.key === "Tab" && !event.shiftKey && highlightContext && !event.target.closest("button,input,textarea,select,a")) {
    event.preventDefault();
    highlightActions.querySelector("button:not([hidden])").focus({ preventScroll: true });
    return;
  }
  if (event.target.matches("input,textarea,select") || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || !document.getSelection().isCollapsed) return;
  if (event.key === "ArrowLeft") jump(currentPage - 1);
  if (event.key === "ArrowRight") jump(currentPage + 1);
});
paint();
if (source) {
  if (source.startsWith("file:") && !await chrome.extension.isAllowedFileSchemeAccess()) status("请在扩展详情开启「允许访问文件网址」，或点击「打开文件」选择此 PDF。");
  else open(source, fileName(source));
} else if (location.search) status("PDF 链接无效，请选择本地文件或粘贴有效链接。");
