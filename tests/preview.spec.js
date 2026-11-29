const { test, expect } = require('@playwright/test');
const { hermetic, createProfile, watch } = require('./helpers');

test.beforeEach(async ({ context }) => { await hermetic(context); });

// A page that reports what it can and cannot do from inside the script-enabled preview.
const PROBE = `<!doctype html><title>probe</title><h1 id="h">static text</h1><pre id="out">waiting</pre><script>
  const out = { ran: true, origin: self.origin };
  try { localStorage.setItem('k', 'v'); out.storage = localStorage.getItem('k'); } catch (e) { out.storage = 'ERR ' + e.name; }
  try { indexedDB.open('x'); out.idb = 'opened'; } catch (e) { out.idb = 'ERR ' + e.name; }
  try { out.parent = window.parent.document.title; } catch (e) { out.parent = 'ERR ' + e.name; }
  try { out.top = top.localStorage.length; } catch (e) { out.top = 'ERR ' + e.name; }
  (async () => {
    try { out.sha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('x')))).slice(0, 2).join(','); } catch (e) { out.sha = 'ERR ' + e.name; }
    try { await fetch(location.origin + '/__canary__'); out.fetch = 'REACHED'; } catch (e) { out.fetch = 'blocked'; }
    try { await fetch('http://localhost:1/__canary__'); out.fetch2 = 'REACHED'; } catch (e) { out.fetch2 = 'blocked'; }
    try { out.blob = await (await fetch(URL.createObjectURL(new Blob(['ok'])))).text(); } catch (e) { out.blob = 'ERR ' + e.name; }
    document.getElementById('out').textContent = JSON.stringify(out);
  })();
<\/script>`;

async function openPreview(page, name, html) {
  await page.evaluate(([name, html]) => ulyOS.FS.writeSandboxFile('Documents/' + name, new Blob([html])), [name, html]);
  await page.evaluate(() => ulyOS.FS.open({ path: ['Documents'] }));
  await page.waitForSelector('.fm');
  await page.locator('.fm [data-name="' + name + '"]').dblclick();
  await expect(page.locator('iframe.vw-web')).toBeVisible();
}

test('Enable scripts: the page runs, but is cut off from ulyOS, storage and the network; it is asked every time', async ({ page }) => {
  const problems = watch(page);
  let canary = 0;
  await page.route('**/__canary__', (r) => { canary++; r.fulfill({ status: 200, body: 'x', headers: { 'access-control-allow-origin': '*' } }); });
  await createProfile(page, 'Prev');
  await page.evaluate(() => ulyOS.vault.set('probe', 'untouched'));
  await openPreview(page, 'probe.html', PROBE);

  // default: scripts off
  await expect(page.frameLocator('iframe.vw-web').locator('#out')).toHaveText('waiting');
  await expect(page.locator('.vw-bar')).toContainText('scripts off');

  // cancelling the warning leaves scripts off
  await page.locator('.vw-bar button:has-text("Enable scripts")').click();
  await expect(page.locator('.modal')).toContainText('Only enable scripts for files you trust');
  await page.click('.modal button:has-text("Cancel")');
  await expect(page.locator('.vw-bar')).toContainText('scripts off');

  // confirm → scripts run in sandbox/preview.html
  await page.locator('.vw-bar button:has-text("Enable scripts")').click();
  await page.click('.modal button:has-text("Enable scripts")');
  await expect(page.locator('.vw-bar')).toContainText('scripts ON');
  const frame = page.frameLocator('iframe.vw-web');
  await expect(frame.locator('#out')).toContainText('"ran":true', { timeout: 15000 });
  const r = JSON.parse(await frame.locator('#out').textContent());
  expect(r.origin).toBe('null');                       // opaque origin: not ulyOS's origin
  expect(r.parent).toMatch(/^ERR SecurityError/);      // cannot read the ulyOS page
  expect(r.top).toMatch(/^ERR SecurityError/);         // cannot read ulyOS storage
  expect(r.idb).toMatch(/^ERR SecurityError/);         // no real browser storage
  expect(r.storage).toBe('v');                         // in-memory localStorage stand-in keeps simple pages alive
  expect(r.sha).toBe('45,113');                        // WebCrypto works (password-manager style pages)
  expect(r.fetch).toBe('blocked');                     // no network, even to the same site
  expect(r.fetch2).toBe('blocked');
  expect(r.blob).toBe('ok');                           // data:/blob: still fine
  expect(canary).toBe(0);                              // the network never saw a request
  expect(await page.evaluate(() => ulyOS.vault.get('probe'))).toBe('untouched');
  expect(await page.evaluate(() => (ulyOS.vault.get('__x') ?? null))).toBeNull();

  // turning scripts off goes back to the static preview
  await page.locator('.vw-bar button:has-text("Turn scripts off")').click();
  await expect(page.locator('.vw-bar')).toContainText('scripts off');
  await expect(page.frameLocator('iframe.vw-web').locator('#out')).toHaveText('waiting');

  // and it is asked again next time (never remembered)
  await page.locator('.vw-bar button:has-text("Enable scripts")').click();
  await expect(page.locator('.modal')).toBeVisible();
  await page.click('.modal button:has-text("Cancel")');
  expect(problems.filter((p) => !/Content Security Policy|Refused to|script-src|sandbox|Blocked|Failed to (construct|read)|SecurityError/i.test(p))).toEqual([]);
});

test('the preview page refuses to render anything unless it is inside the opaque-origin sandbox', async ({ page, browser }) => {
  await createProfile(page, 'Guard');
  // (a) framed by a page WITHOUT the sandbox attribute (the attack: same-origin framing + postMessage)
  const framed = await page.evaluate(async () => {
    const f = document.createElement('iframe'); f.src = 'sandbox/preview.html'; document.body.append(f);
    await new Promise((r) => f.addEventListener('load', r));
    f.contentWindow.postMessage({ type: 'ulyos-preview', html: '<script>parent.__pwn = 1<\/script><h1>pwned</h1>' }, '*');
    await new Promise((r) => setTimeout(r, 600));
    return { pwn: window.__pwn === 1, text: f.contentDocument.body.textContent };
  });
  expect(framed.pwn).toBe(false);
  expect(framed.text).toContain('only works inside the ulyOS preview');
  expect(framed.text).not.toContain('pwned');
  // (b) opened directly as a top-level page
  const direct = await page.context().newPage();
  await direct.goto('/sandbox/preview.html');
  await direct.evaluate(() => window.postMessage({ type: 'ulyos-preview', html: '<script>window.__pwn = 1<\/script><h1>pwned</h1>' }, '*'));
  await direct.waitForTimeout(500);
  expect(await direct.evaluate(() => ({ pwn: window.__pwn === 1, text: document.body.textContent.trim() }))).toEqual({ pwn: false, text: 'This page only works inside the ulyOS preview.' });
});

test('the preview page policy has no network sources and the shell policy is unchanged', async ({ page }) => {
  await page.goto('/sandbox/preview.html');
  const csp = await page.evaluate(() => document.querySelector('meta[http-equiv=Content-Security-Policy]').content);
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("connect-src data: blob:");
  expect(csp).toContain("form-action 'none'");
  expect(csp).not.toMatch(/https?:|\*/);
  await page.goto('/index.html');
  const shell = await page.evaluate(() => document.querySelector('meta[http-equiv=Content-Security-Policy]').content);
  expect(shell).toMatch(/script-src 'self' 'wasm-unsafe-eval';/);
  expect(shell).not.toMatch(/script-src[^;]*unsafe-inline/);
});
