// Shared Playwright launch for the tests/ benchmark scripts — mirrors
// tools/webSMLM-cli.mjs's own launch (chromium.launch/page.goto/ready-wait;
// see that file for the reference this was copied from). One deliberate
// difference: launches via the machine's own installed Chrome
// (channel:'chrome') instead of requiring the Playwright-bundled Chromium
// first. The shared Playwright dependency now lives in tools/, and a real
// installed Chrome gives more
// trustworthy WebGPU behaviour than a fresh headless-only Chromium. Falls
// back to Playwright's own Chromium if 'chrome' isn't found.
//
// Headed by default (unlike the CLI's headless default): these benchmarks
// exist to measure REAL GPU speed, and headless Chrome's GPU/WebGPU
// compositing path has historically been the less-tested one — a real,
// visible window removes that as a variable. Pass {headless:true} to force
// headless anyway once you've confirmed it behaves the same on your machine, or set
// WEBSMLM_HEADLESS=1 to keep every test and benchmark from opening a window.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(__dirname, '..', '..');
export const htmlUrl = pathToFileURL(join(repoRoot, 'webSMLM.html')).href;
const requireFromTools = createRequire(pathToFileURL(join(repoRoot, 'tools', 'package.json')));
const { chromium, firefox, webkit } = requireFromTools('playwright');

// args: extra Chrome flags. WEBSMLM_TEST_WEBGPU=swiftshader adds the software-WebGPU flags (no GPU needed).
// WEBSMLM_BROWSER_ARGS: more Chromium flags (chrome only), space-separated, e.g. on a headless Linux machine without a display
// '--enable-unsafe-webgpu --enable-features=Vulkan' gives WebGPU through SwiftShader (correctness only, not speed).
// WEBSMLM_BROWSER=chrome|firefox|webkit picks the browser; the Chrome flags above apply to chrome only.
// http: true serves webSMLM.html from 127.0.0.1 instead of file:// (a file:// page may get no Web Workers);
// 127.0.0.1 is a secure context, so crypto.subtle stays available. launchPage returns {browser, page, url}.
// highPerfGpu: true (or WEBSMLM_HIGH_PERF_GPU=1) adds --force_high_performance_gpu: on a machine with an integrated
// and a discrete GPU, Chrome's default WebGPU adapter is the integrated one and only this flag gives the discrete
// one. Opt-in, so no existing test changes adapter; an explicit false beats the environment variable.
const SWIFTSHADER = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader', '--disable-vulkan-surface'];
const extraArgs = (process.env.WEBSMLM_BROWSER_ARGS || '').split(' ').filter(Boolean);
async function serveApp(htmlFile = join(repoRoot, 'webSMLM.html')) {
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/favicon.ico') { res.writeHead(204); res.end(); return; }      // keeps the page's error log clean
    if (path !== '/webSMLM.html') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(htmlFile));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
}

// html: path of another copy of webSMLM.html to serve (a pinned `git show` copy); it implies http.
export async function launchPage({ headless = process.env.WEBSMLM_HEADLESS === '1', args = [], http = false, html = null, highPerfGpu = process.env.WEBSMLM_HIGH_PERF_GPU === '1' } = {}) {
  const selected = process.env.WEBSMLM_BROWSER || 'chrome';
  if (!['chrome', 'firefox', 'webkit'].includes(selected)) {
    throw new Error(`WEBSMLM_BROWSER must be chrome, firefox or webkit (got ${selected})`);
  }
  const all = [...(process.env.WEBSMLM_TEST_WEBGPU === 'swiftshader' ? SWIFTSHADER : []),
    ...(highPerfGpu ? ['--force_high_performance_gpu'] : []), ...extraArgs, ...args];
  let browser;
  if (selected === 'firefox' || selected === 'webkit') {
    browser = await (selected === 'firefox' ? firefox : webkit).launch({ headless });
  } else {
    try {
      browser = await chromium.launch({ headless, channel: 'chrome', args: all });
    } catch (err) {
      console.error(`(couldn't launch system Chrome (${err.message}) — trying Playwright's own Chromium. If that also fails: cd tools && npm install)`);
      browser = await chromium.launch({ headless, args: all });
    }
  }
  // Explicit desktop-sized viewport: Playwright's own default (1280x720) has
  // a height of 720px, at or under isMemoryConstrainedDevice()'s own
  // min(innerWidth,innerHeight)<=860 threshold (webSMLM.html, MODULE: params)
  // — that check exists to catch a PHONE held in landscape (wide but short),
  // but a plain, unconfigured desktop test window is wide-but-short in
  // exactly the same way, and gets misclassified into it too. A real,
  // confirmed failure: bench-real-data.mjs --full on the ~4.9GB Leterrier
  // dataset hit "over the 512 MB Total memory budget" (the mobile default)
  // instead of the desktop default (Infinity/unset) purely because of this.
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on('console', msg => { if (msg.type() === 'error') console.error('  [page error]', msg.text()); });
  page.on('pageerror', err => console.error('  [page exception]', err.message));
  const server = http || html ? await serveApp(html || undefined) : null;
  const url = server ? `http://127.0.0.1:${server.address().port}/webSMLM.html` : htmlUrl;
  if (server) { const close = browser.close.bind(browser); browser.close = async () => { await close(); server.close(); }; }
  try {
    await page.goto(url);
    await page.waitForFunction(() => window.webSMLM && window.webSMLM.analyze);
  } catch (err) { await browser.close(); throw err; }   // a failed start leaves no browser or server running
  return { browser, page, url };
}

// One-time GPU probe, reused by every script so a missing/broken WebGPU
// stack fails ONE clear message instead of N confusing per-case ones.
export async function checkGpu(page) {
  return page.evaluate(async () => {
    const engine = await window.getGpuEngine();
    return { available: engine.available, limits: engine.limits || null };
  });
}
