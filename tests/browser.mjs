import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { makeFixture } from "./fixture.mjs";

// Run outside a sandbox that blocks browser launch / localhost sockets:
// npm run build && npm run test:browser
// BROWSER_PATH=/path/to/Chromium npm run test:browser
const extension = path.resolve("extension");
const executablePath = process.env.BROWSER_PATH || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const profile = await mkdtemp(path.join(tmpdir(), "ink-browser-test-"));
await mkdir("artifacts/browser", { recursive: true });
const errors = [];
async function dragText(reader, text, firstOffset, lastOffset) {
  const [start, end] = await text.evaluate((span, offsets) => {
    const range = document.createRange();
    return offsets.map((offset, index) => {
      range.setStart(span.firstChild, offset);
      range.setEnd(span.firstChild, offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: index ? rect.right - 0.1 : rect.left + 0.1, y: (rect.top + rect.bottom) / 2 };
    });
  }, [firstOffset, lastOffset]);
  await reader.mouse.move(start.x, start.y);
  await reader.mouse.down();
  await reader.mouse.move(end.x, end.y, { steps: 10 });
  await reader.mouse.up();
  return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
}
async function waitForRules(worker, predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
    if (predicate(rules)) return rules;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("PDF redirect rule synchronization timed out");
}
const pdf = makeFixture();
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"><path fill="#dc4b32" d="M0 0h30v60H0z"/><path fill="#289b5f" d="M30 0h30v60H30z"/><path fill="#3264dc" d="M60 0h30v60H60z"/></svg>';
const server = createServer((request, response) => {
  const url = new URL(request.url,"http://localhost");
  if (url.pathname === "/document.pdf" || url.pathname === "/download") {
    response.writeHead(200, { "Content-Type":"application/pdf", "Cache-Control":"no-store" }); response.end(pdf); return;
  }
  if (url.pathname === "/colors.svg") { response.writeHead(200, {"Content-Type":"image/svg+xml"}); response.end(svg); return; }
  response.writeHead(200, {"Content-Type":"text/html; charset=utf-8"});
  response.end('<!doctype html><html><head><title>Ink test article</title><style>body{background:#fff;color:#111;margin:70px;font:18px system-ui}h1{font-size:36px}.card{background:#eee;padding:20px;width:400px}</style></head><body><h1>留一点安静给阅读。</h1><p>文字变浅，图片保留原色。</p><img id="photo" width="90" height="60" src="/colors.svg"><div class="card">动态网页也可以深色阅读。</div></body></html>');
});
let context;
try {
  await new Promise((resolve,reject) => { server.once("error",reject); server.listen(0,"127.0.0.1",resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  context = await chromium.launchPersistentContext(profile, {
    executablePath,
    headless: process.env.HEADED !== "1",
    ignoreDefaultArgs:["--disable-extensions"],
    args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`,"--no-first-run"],
    viewport:{width:1280,height:900},
    deviceScaleFactor:1
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker",{timeout:20000});
  const id = new URL(worker.url()).host;
  await waitForRules(worker, rules => rules.length === 3);
  context.on("page",page => page.on("pageerror",error => errors.push(error.message)));
  const article = await context.newPage();
  await article.goto(base);
  await article.waitForFunction(() => document.documentElement.dataset.inkMaterial === "paper");
  await article.waitForFunction(() => {
    const rgb=getComputedStyle(document.body).backgroundColor.match(/\d+/g)?.map(Number);
    return rgb && rgb.slice(0,3).every(x=>x<100);
  });
  assert.equal(await article.locator("#photo").evaluate(node=>getComputedStyle(node).filter),"none");
  await article.screenshot({path:"artifacts/browser/web-paper.png"});
  const imageBefore = await article.locator("#photo").screenshot();
  const reader = await context.newPage();
  await reader.goto(`${base}/download?token=a%2Bb&second=a%26b#page=1`);
  await reader.waitForURL(`chrome-extension://${id}/viewer.html**`);
  await reader.waitForSelector('.pdf-page[data-rendered="true"] canvas');
  assert.equal(await reader.locator("#page-total").textContent(),"3");
  assert.ok(reader.url().includes("second=a%26b"),"signed/query URL preserved");
  const [originalDownload] = await Promise.all([reader.waitForEvent("download"), reader.keyboard.press("Control+s")]);
  assert.equal(originalDownload.suggestedFilename(), "download.pdf");
  assert.deepEqual(await readFile(await originalDownload.path()), pdf);
  await reader.screenshot({path:"artifacts/browser/pdf-paper.png"});
  await reader.selectOption("#material","frost");
  await reader.waitForFunction(()=>document.documentElement.dataset.material==="frost");
  await reader.waitForSelector('.pdf-page[data-rendered="true"] canvas');
  await reader.screenshot({path:"artifacts/browser/pdf-frost.png"});
  await reader.selectOption("#material","black");
  await reader.waitForFunction(()=>document.documentElement.dataset.material==="black");
  await reader.waitForSelector('.pdf-page[data-rendered="true"] canvas');
  await reader.screenshot({path:"artifacts/browser/pdf-black.png"});
  await reader.locator("#original").click();
  assert.equal(await reader.locator("#original").getAttribute("aria-pressed"),"true");
  await reader.waitForSelector('.pdf-page[data-rendered="true"] canvas');
  await reader.screenshot({path:"artifacts/browser/pdf-original.png"});
  await reader.locator("#next").click();
  await reader.locator('#page-number').evaluate(node=>{if(node.value!=="2")throw Error("Page jump failed");});
  // The local file picker works without granting file:// access to the extension.
  const local = await context.newPage();
  await local.goto(`chrome-extension://${id}/viewer.html`);
  await local.locator("#file-input").setInputFiles({name:"local-document.pdf",mimeType:"application/pdf",buffer:pdf});
  await local.waitForSelector('.pdf-page[data-rendered="true"] canvas');
  assert.equal(await local.locator("#doc-title").textContent(),"local-document.pdf");
  const canvas=local.locator('.pdf-page[data-page="1"] canvas');
  const oldWidth=await canvas.evaluate(node=>node.getBoundingClientRect().width);
  const anchorBefore=await local.locator('.pdf-page[data-page="1"]').evaluate(node=>{
    const rect=node.getBoundingClientRect(); return {x:(640-rect.left)/rect.width,y:(400-rect.top)/rect.height};
  });
  await local.mouse.move(640,400);
  await local.keyboard.down("Control");
  await local.mouse.wheel(0,-100);
  await local.keyboard.up("Control");
  await local.waitForFunction(width=>{
    const node=document.querySelector('.pdf-page[data-page="1"] canvas');return node?.getBoundingClientRect().width>width;
  },oldWidth);
  const anchorAfter=await local.locator('.pdf-page[data-page="1"]').evaluate(node=>{
    const rect=node.getBoundingClientRect(); return {x:(640-rect.left)/rect.width,y:(400-rect.top)/rect.height};
  });
  assert.ok(Math.abs(anchorAfter.x-anchorBefore.x)<.005);
  assert.ok(Math.abs(anchorAfter.y-anchorBefore.y)<.005);
  await local.keyboard.press("Control+0");
  await local.waitForFunction(()=>document.getElementById("zoom").textContent==="适宽");
  const firstPage = local.locator('.pdf-page[data-page="1"]');
  const headline = firstPage.locator(".textLayer").getByText("Ink: quieter reading.", { exact: true });
  const point = await dragText(local, headline, 5, 11);
  assert.equal(await local.evaluate(() => document.getSelection().toString()), "quieter");
  await local.locator("#quick-highlight").click();
  await firstPage.locator(".pdf-highlight").waitFor();
  assert.equal(await local.locator("#note-dialog").isVisible(), false, "highlight commits without opening the note dialog");
  await local.mouse.click(point.x, point.y);
  await local.locator("#quick-note").click();
  const note = "测试高亮笔记";
  await local.locator("#note-text").fill(note);
  await local.locator("#apply-note").click();
  await firstPage.locator(".pdf-note").waitFor();
  await local.locator("#highlight").click();
  assert.equal(await local.locator("#highlight").getAttribute("aria-pressed"), "true");
  const secondLine = firstPage.locator(".textLayer").getByText("Text changes. Images keep their colors.", { exact: true });
  const secondPoint = await dragText(local, secondLine, 0, 11);
  await firstPage.locator(".pdf-highlight").nth(1).waitFor();
  assert.equal(await local.locator("#highlight-actions").isVisible(), false, "continuous highlighting needs only a drag");
  await local.keyboard.press("Escape");
  assert.equal(await local.locator("#highlight").getAttribute("aria-pressed"), "false");
  await local.mouse.click(secondPoint.x, secondPoint.y);
  await local.locator("#quick-delete").click();
  assert.equal(await firstPage.locator(".pdf-highlight").count(), 1);
  await local.locator("#zoom-in").click();
  await local.locator('.pdf-page[data-page="1"] .pdf-note').waitFor();
  const [annotatedDownload] = await Promise.all([local.waitForEvent("download"), local.locator("#download").click()]);
  assert.equal(annotatedDownload.suggestedFilename(), "local-document.pdf");
  const annotated = await readFile(await annotatedDownload.path());
  assert.equal(annotated.subarray(0, 5).toString(), "%PDF-");
  await local.locator("#file-input").setInputFiles({name:"saved.pdf",mimeType:"application/pdf",buffer:annotated});
  await local.getByRole("button", { name: "查看笔记" }).click();
  assert.equal(await local.locator("#note-text").inputValue(), note);
  await local.locator("#close-note").click();
  const fixture=await readFile("tests/fixtures/feishu-drive.html","utf8");
  await context.route("https://ink-fixture.feishu.cn/drive/**",route=>route.fulfill({status:200,contentType:"text/html",headers:{"Content-Security-Policy":"default-src 'self'; script-src 'nonce-ink-fixture'; style-src 'unsafe-inline'; img-src data:"},body:fixture}));
  const feishu=await context.newPage();
  await feishu.goto("https://ink-fixture.feishu.cn/drive/home/");
  await feishu.waitForFunction(()=>document.documentElement.dataset.inkFeishuNativeStatus==="applied" && document.body.dataset.lateTheme==="loaded");
  for(const material of ["black","paper","frost"]) {
    await worker.evaluate(async material=>{const {settings}=await chrome.storage.local.get("settings");await chrome.storage.local.set({settings:{...settings,material}});},material);
    assert.equal(await feishu.locator("html").getAttribute("data-ink-material"),null,"no material override on Feishu");
    assert.equal(await feishu.locator("#mainBox").evaluate(node=>getComputedStyle(node).backgroundColor),"rgb(26, 26, 26)");
    assert.equal(await feishu.locator(".action-card").first().evaluate(node=>getComputedStyle(node).backgroundColor),"rgb(41, 41, 41)");
    assert.equal(await feishu.locator(".preview").evaluate(node=>getComputedStyle(node).filter),"brightness(0.8)");
  }
  assert.equal(await feishu.locator("style.darkreader").count(),0,"native Drive theme bypasses the second color engine");
  await feishu.screenshot({path:"artifacts/browser/feishu-native-fixture.png"});
  const sheetFixture=await readFile("tests/fixtures/feishu-sheet.html","utf8");
  await context.route("https://ink-fixture.feishu.cn/wiki/**",route=>route.fulfill({status:200,contentType:"text/html",headers:{"Content-Security-Policy":"default-src 'self'; script-src 'nonce-ink-fixture'; style-src 'unsafe-inline'"},body:sheetFixture}));
  const sheet=await context.newPage();
  await sheet.goto("https://ink-fixture.feishu.cn/wiki/test-sheet?contentTheme=light");
  await sheet.waitForFunction(()=>document.documentElement.dataset.inkFeishuNativeStatus==="applied" && document.body.dataset.nativeUiTheme==="dark" && document.body.dataset.contentTheme==="dark");
  assert.equal(await sheet.locator("style.darkreader").count(),0);
  assert.equal(await sheet.locator("#ssr-svg").evaluate(node=>getComputedStyle(node).backgroundColor),"rgb(26, 26, 26)");
  assert.equal(await sheet.locator("#ssr-svg text").first().evaluate(node=>getComputedStyle(node).fill),"rgb(235, 235, 235)");
  assert.equal(await sheet.locator(".sheet-surface").evaluate(node=>getComputedStyle(node).backgroundColor),"rgb(26, 26, 26)");
  const statusPixels=await sheet.locator("#sheet-canvas").evaluate(node=>[...node.getContext('2d').getImageData(350,75,1,1).data]);
  await sheet.evaluate(()=>{history.pushState({},"","/drive/home/");document.body.append(document.createElement("span"));});
  await sheet.waitForFunction(()=>document.documentElement.dataset.inkMode==="feishu-native");
  await sheet.evaluate(()=>{history.pushState({},"","/wiki/test-sheet");document.body.append(document.createElement("span"));});
  await sheet.waitForFunction(()=>document.documentElement.dataset.inkMode==="feishu-native");
  assert.equal(await sheet.locator('style[data-ink-site-theme]').count(),0);
  await sheet.screenshot({path:"artifacts/browser/feishu-sheet-fixture.png"});
  await worker.evaluate(async()=>{const {settings}=await chrome.storage.local.get("settings");await chrome.storage.local.set({settings:{...settings,enabled:false}});});
  await article.waitForFunction(()=>!document.documentElement.dataset.inkMaterial);
  assert.deepEqual(await article.locator("#photo").screenshot(),imageBefore,"web image appearance unchanged");
  await article.waitForFunction(()=>getComputedStyle(document.body).backgroundColor==="rgb(255, 255, 255)");
  await feishu.waitForFunction(()=>document.documentElement.getAttribute("data-theme")==="light");
  assert.equal(await feishu.locator(".action-card").first().evaluate(node=>getComputedStyle(node).backgroundColor),"rgb(255, 255, 255)");
  await sheet.waitForFunction(()=>document.documentElement.getAttribute("data-theme")==="light");
  assert.equal(await sheet.locator("#ssr-svg text").first().evaluate(node=>getComputedStyle(node).fill),"rgb(0, 0, 0)");
  assert.equal(await sheet.locator(".sheet-surface").evaluate(node=>getComputedStyle(node).backgroundColor),"rgb(255, 255, 255)");
  assert.deepEqual(await sheet.locator("#sheet-canvas").evaluate(node=>[...node.getContext('2d').getImageData(350,75,1,1).data]),statusPixels,"native status colors remain unchanged");
  // Wait for asynchronous rule synchronization rather than assuming storage and
  // DNR update in the same tick.
  await waitForRules(worker,rules=>rules.length===0);
  const fileAccess=await worker.evaluate(()=>chrome.extension.isAllowedFileSchemeAccess());
  assert.deepEqual(errors,[],"no uncaught browser errors");
  const report={passed:true,webTheme:true,webImagesUnchanged:true,feishuNativeFixture:true,automaticHttpPdf:true,queryPreserved:true,allMaterials:true,localFilePicker:true,automaticFileUrl:fileAccess?"available; manually verify local URL":"requires user to allow file URL access",browserErrors:errors};
  await writeFile("artifacts/browser/report.json",JSON.stringify(report,null,2)+"\n");
  console.log(report);
} catch(error) {
  await writeFile("artifacts/browser/report.json",JSON.stringify({passed:false,error:error.message},null,2)+"\n");
  throw error;
} finally {
  await context?.close();
  server.close();
  await rm(profile,{recursive:true,force:true});
}
