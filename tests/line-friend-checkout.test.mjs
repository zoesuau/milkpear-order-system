import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { test, before, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = new URL('../', import.meta.url);
const app = readFileSync(process.env.CHECKOUT_APP_SOURCE || new URL('app.js', root), 'utf8');
const html = readFileSync(new URL('index.html', root), 'utf8')
  .replace(/<script[^>]+src="https:[^"]+"[^>]*><\/script>/g, '')
  .replace(/<link\b[^>]*href="https:[^"]+"[^>]*>/g, '')
  .replace(/<script[^>]+src="\.\/customer-config\.js[^"]*"[^>]*><\/script>/g, '');
const css = readFileSync(new URL('style.css', root), 'utf8');
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
});
after(async () => { await browser?.close(); });

async function fixture(t, options = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const orders = [], calls = [], unexpected = [], errors = [], alerts = [];
  const api = { orderError: '', abortOrder: false, friendError: false, friend: false, hold: null, ...options };
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', async dialog => { alerts.push(dialog.message()); await dialog.dismiss(); });
  await page.addInitScript(({ friend = false }) => {
    window.ORDER_SYSTEM_CONFIG = {
      productId: 'checkout-fixture', customerId: 'synthetic', environment: 'test',
      brandName: '測試農園', gasApiUrl: 'https://checkout.test.invalid/api',
      line: { liffId: 'fixture-only' },
    };
    window.fixture = { friend, checks: 0, invitations: 0, checkError: false, holdCheck: false, login: false };
    window.liff = {
      init: async () => {}, isInClient: () => true, isLoggedIn: () => !window.fixture.login,
      getDecodedIDToken: () => ({ sub: 'Ufixture', name: '測試客人' }),
      getIDToken: () => 'fixture-id-token', getAccessToken: () => 'fixture-access-token',
      getFriendship: async () => {
        window.fixture.checks++;
        if (window.fixture.holdCheck) await new Promise(resolve => { window.fixture.releaseCheck = resolve; });
        if (window.fixture.checkError) throw Error('FIXTURE_FRIEND_LOOKUP_FAILED');
        return { friendFlag: window.fixture.friend };
      },
      requestFriendship: async () => {
        window.fixture.invitations++;
        await new Promise((resolve, reject) => {
          window.fixture.completeInvitation = (friend) => { window.fixture.friend = friend; resolve(); };
          window.fixture.rejectInvitation = () => reject(Error('FORBIDDEN'));
        });
      },
      login: () => { window.fixture.loginRequested = true; },
    };
    window.TwCitySelector = class {
      constructor() {
        document.getElementById('twzipcode_wrap').innerHTML = '<select class="county" required><option value=""></option><option>臺中市</option><option>澎湖縣</option></select><select class="district" required><option value=""></option><option>西區</option><option>馬公市</option></select>';
      }
      reset() { document.querySelectorAll('#twzipcode_wrap select').forEach(el => { el.value = ''; }); }
    };
  }, options);
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    const json = data => route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
    if (url.origin === 'https://checkout.test.invalid') {
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (url.pathname === '/seasonal-shipping.js') return route.fulfill({contentType:'application/javascript',body:readFileSync(new URL('seasonal-shipping.js',root),'utf8')});
      if (url.pathname === '/app.js') return route.fulfill({ contentType: 'application/javascript', body: app });
      if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (url.pathname.startsWith('/assets/')) return route.fulfill({ status: 404, body: '' });
      if (url.pathname === '/api') {
        const body = request.postData() ? JSON.parse(request.postData()) : null;
        const action = body?.action || url.searchParams.get('action');
        calls.push(action || 'order');
        if (action === 'readPublicProductCatalog') return json({ ok: true, action, products: [
          { id: 'p1', code: 'T1', variety: '測試鮮果', category: '一般禮盒', grade: 'A', weight: '1斤', count: '6顆', price: 1200, active: true, stock: 20, sortOrder: 1, shippingRule: 'standard_3' },
        ] });
        if (action === 'readShippingBatches') {
          if (api.shipping === 'empty') return json({ ok: true, action, batches: [], count: 0 });
          if (api.shipping === 'error') return json({ ok: false, action, error: 'SHIPPING_BATCHES_READ_FAILED' });
          return json({ ok: true, action, batches: [
            { batchId: 'batch-test', displayLabel: '測試出貨批次', shippingStartDate: '2026-11-01', shippingEndDate: '2026-11-02', sortOrder: 1 },
          ] });
        }
        if (action === 'logOrderFunnelEvent') return json({ ok: true });
        if (action === 'checkLineOfficialAccountFriendship') return json({ ok: !api.friendError, action, friend: api.friend });
        if (action === 'completeLinePairing') return json({ ok: true, action, displayName: '測試客人' });
        if (!action && body?.items) {
          orders.push(body);
          if (api.hold) await api.hold;
          if (api.abortOrder) return route.abort();
          if (api.orderError) return json({ status: 'error', message: api.orderError });
          return json({ status: 'success', orderNo: 'TEST-ONLY-1', requestedShippingBatchId: body.requestedShippingBatchId, requestedShippingBatchLabel: '測試出貨批次' });
        }
      }
    }
    // Every request is intercepted. No real LINE, customer, or GAS traffic is allowed.
    unexpected.push(`${request.method()} ${url.origin}${url.pathname}`);
    return route.abort();
  });
  await page.goto('https://checkout.test.invalid/' + (options.pairing ? '?pair=fixture-pair' : ''));
  await page.waitForFunction(() => publicProductCatalogState === 'ready');
  if (!options.shipping) await page.waitForFunction(() => shippingBatchesReady);
  if (!options.pairing) {
    await page.locator('#customerName').fill('測試收件人');
    await page.locator('#customerPhone').fill('0912345678');
    await page.locator('#senderName').fill('測試寄件人');
    await page.locator('#senderPhone').fill('0987654321');
    await page.locator('.county').selectOption('臺中市');
    await page.locator('.district').selectOption('西區');
    await page.locator('#address_detail').fill('測試路1號');
    if (!options.shipping) await page.locator('#requestedShippingBatchId').selectOption('batch-test');
    await page.locator('#note').fill('測試備註');
    await page.evaluate(() => { syncAndCalculate('p1', 2); });
  }
  t.after(() => { assert.deepEqual(unexpected, [], 'unexpected requests'); assert.deepEqual(errors, [], 'browser errors'); });
  const settle = () => page.waitForFunction(() =>
    !lineFriendshipCheckPromise && !lineIdentityPromise &&
    !document.getElementById('lineAddFriendLink').disabled &&
    !document.getElementById('lineFriendRecheck').disabled &&
    (typeof activeOrderSubmission === 'undefined' || (!activeOrderSubmission && !lineFriendActionInProgress)));
  const openGate = async () => {
    await page.locator('#submitBtn').click();
    await page.locator('#lineFriendGate').waitFor({ state: 'visible' });
    await settle();
  };
  const invite = async () => {
    await page.locator('#lineAddFriendLink').click();
    await page.waitForFunction(() => !!window.fixture.completeInvitation);
  };
  const complete = async (friend) => {
    await page.evaluate(friend => window.fixture.completeInvitation(friend), friend);
    await settle();
  };
  const snapshot = () => page.evaluate(() => ({ ...buildOrderDraft(), savedAt: 0 }));
  return { page, orders, calls, alerts, api, openGate, invite, complete, settle, snapshot };
}

test('no open shipping batches explains the closure and prevents checkout', async t => {
  const { page, orders } = await fixture(t, { shipping: 'empty' });
  await page.getByText('目前暫無開放訂購批次。', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('#requestedShippingBatchId').isDisabled(), true);
  assert.equal(await page.locator('#submitBtn').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '重新讀取批次' }).isVisible(), false);
  assert.equal(orders.length, 0);
});

test('shipping read error can be retried in place without losing checkout fields', async t => {
  const { page, api, orders, calls, snapshot } = await fixture(t, { shipping: 'error' });
  const retry = page.getByRole('button', { name: '重新讀取批次' });
  await retry.waitFor({ timeout: 5000 });
  const draft = await snapshot();
  assert.equal(await page.locator('#submitBtn').isDisabled(), true);
  api.shipping = 'available';
  await retry.click();
  await page.locator('#requestedShippingBatchId').getByRole('option', { name: '測試出貨批次' }).waitFor({ state: 'attached' });
  assert.deepEqual(await snapshot(), draft);
  assert.equal(await retry.isVisible(), false);
  assert.equal(await page.locator('#submitBtn').isEnabled(), true);
  await page.locator('#requestedShippingBatchId').selectOption('batch-test');
  assert.equal(calls.filter(action => action === 'readShippingBatches').length, 2);
  assert.equal(orders.length, 0);
});

test('new friend: retain the entire order and submit once after native confirmation', async t => {
  const f = await fixture(t), before = await f.snapshot();
  await f.openGate();
  assert.equal(f.orders.length, 0);
  assert.equal(await f.page.locator('#lineFriendRecheck').isVisible(), false);
  assert.equal(await f.page.locator('#lineFriendCancel').isVisible(), true);
  await f.invite();
  await f.complete(true);
  assert.equal(f.orders.length, 1, 'friend confirmation must resume the original submission');
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(f.orders[0].items.map(item => [item.code, item.qty]), [['T1', 2]]);
  assert.equal(f.orders[0].shippingFee, '250');
  assert.equal(f.orders[0].total, '2,650');
  assert.equal(f.orders[0].address, '臺中市西區測試路1號');
  assert.equal(await f.page.locator('#successBlock').isVisible(), true);
  assert.equal(await f.page.evaluate(() => localStorage.getItem(ORDER_DRAFT_STORAGE_KEY)), null);
});

test('still blocked or invitation cancelled: preserve draft, do not submit; unblock can then resume', async t => {
  const f = await fixture(t), before = await f.snapshot();
  await f.openGate(); await f.invite(); await f.complete(false);
  assert.equal(f.orders.length, 0);
  assert.equal(await f.page.locator('#lineFriendGate').isVisible(), true);
  assert.equal(await f.page.locator('#lineFriendRecheck').isVisible(), false);
  assert.deepEqual(await f.snapshot(), before);
  await f.invite(); await f.complete(true);
  assert.equal(f.orders.length, 1);
});

test('return to edit cancels the pending send even when an old invitation resolves later', async t => {
  const f = await fixture(t), before = await f.snapshot();
  await f.openGate(); await f.invite();
  await f.page.locator('#lineFriendCancel').click();
  await f.complete(true);
  assert.equal(f.orders.length, 0);
  assert.deepEqual(await f.snapshot(), before);
  await f.page.evaluate(() => recheckLineOfficialAccountFriendship());
  assert.equal(f.orders.length, 0, 'a stale/repeated friendship callback must not create an order');
  await f.page.locator('#note').fill('改過的備註');
  await f.page.locator('#submitBtn').click(); await f.settle();
  assert.equal(f.orders.length, 1);
  assert.equal(f.orders[0].note, '改過的備註');
});

test('add and recheck are single-flight and repeated callbacks cannot duplicate a successful order', async t => {
  const f = await fixture(t);
  await f.openGate(); await f.invite();
  await f.page.evaluate(() => { void requestLineOfficialAccountFriendship(); void recheckLineOfficialAccountFriendship(); void submitOrder(); });
  assert.equal(await f.page.evaluate(() => window.fixture.invitations), 1);
  await f.complete(true);
  await f.page.evaluate(() => Promise.all([requestLineOfficialAccountFriendship(), recheckLineOfficialAccountFriendship(), submitOrder()]));
  assert.equal(f.orders.length, 1);
});

test('existing friend: two simultaneous submit calls through a delayed friendship check produce one request', async t => {
  const f = await fixture(t, { friend: true });
  await f.page.evaluate(() => { window.fixture.holdCheck = true; void submitOrder(); void submitOrder(); });
  await f.page.waitForFunction(() => !!window.fixture.releaseCheck);
  await f.page.evaluate(() => { window.fixture.holdCheck = false; window.fixture.releaseCheck(); });
  await f.settle();
  assert.equal(f.orders.length, 1);
  assert.equal(await f.page.evaluate(() => window.fixture.invitations), 0);
});

test('friendship lookup failure never sends; explicit successful recheck resumes once', async t => {
  const f = await fixture(t);
  await f.openGate();
  await f.invite();
  f.api.friendError = true;
  await f.page.evaluate(() => { window.fixture.checkError = true; });
  await f.complete(true);
  assert.equal(f.orders.length, 0);
  assert.match(await f.page.locator('#lineFriendGateMessage').innerText(), /無法確認/);
  assert.equal(await f.page.locator('#lineFriendRecheck').isVisible(), true);
  await f.page.evaluate(() => { window.fixture.checkError = false; window.fixture.friend = true; });
  await f.page.locator('#lineFriendRecheck').click(); await f.settle();
  assert.equal(f.orders.length, 1);
});

test('unsupported/native invitation error keeps the order and permits a manual recheck', async t => {
  const f = await fixture(t), before = await f.snapshot();
  await f.openGate(); await f.invite();
  await f.page.evaluate(() => window.fixture.rejectInvitation()); await f.settle();
  assert.equal(f.orders.length, 0);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(await f.page.locator('#lineFriendRecheck').isVisible(), true);
  await f.page.evaluate(() => { window.fixture.friend = true; });
  await f.page.locator('#lineFriendRecheck').click(); await f.settle();
  assert.equal(f.orders.length, 1);
});

test('backend friendship rejection reopens confirmation; explicit recovery reuses the request key', async t => {
  const f = await fixture(t, { friend: true, orderError: 'LINE_OFFICIAL_ACCOUNT_FRIEND_REQUIRED' });
  await f.openGate();
  assert.equal(f.orders.length, 1);
  assert.equal(await f.page.locator('#lineFriendRecheck').isVisible(), false);
  f.api.orderError = '';
  await f.invite(); await f.complete(true);
  assert.equal(f.orders.length, 2);
  assert.equal(f.orders[0].requestKey, f.orders[1].requestKey);
});

test('network failure after resuming has no automatic retry; manual retry retains the same key', async t => {
  const f = await fixture(t, { abortOrder: true });
  await f.openGate(); await f.invite(); await f.complete(true);
  assert.equal(f.orders.length, 1);
  assert.equal(await f.page.evaluate(() => pendingLineFriendOrder), null);
  f.api.abortOrder = false;
  await f.page.locator('#submitBtn').click(); await f.settle();
  assert.equal(f.orders.length, 2);
  assert.equal(f.orders[0].requestKey, f.orders[1].requestKey);
});

test('resume revalidates required fields rather than sending stale or incomplete form data', async t => {
  const f = await fixture(t);
  await f.openGate(); await f.invite();
  await f.page.evaluate(() => { document.getElementById('customerPhone').value = ''; });
  await f.complete(true);
  assert.equal(f.orders.length, 0);
  assert.equal(await f.page.locator('#lineFriendGate').isVisible(), false);
  await f.page.locator('#customerPhone').fill('0912345678');
  await f.page.locator('#submitBtn').click(); await f.settle();
  assert.equal(f.orders.length, 1);
});

test('reload restores draft but never persists an automatic-send intent', async t => {
  const f = await fixture(t), before = await f.snapshot();
  await f.openGate();
  await f.page.reload();
  await f.page.waitForFunction(() => shippingBatchesReady && publicProductCatalogState === 'ready' && document.querySelector('.district')?.value);
  assert.deepEqual(await f.snapshot(), before);
  await f.page.evaluate(() => { window.fixture.friend = true; return recheckLineOfficialAccountFriendship(); });
  assert.equal(f.orders.length, 0);
});

test('phone pairing completes only the computer link, never creates an order', async t => {
  const f = await fixture(t, { pairing: true });
  await f.page.locator('#lineFriendGate').waitFor({ state: 'visible' });
  assert.equal(await f.page.locator('#lineFriendRecheck').isVisible(), false);
  await f.invite();
  await f.page.evaluate(() => window.fixture.completeInvitation(true));
  await f.page.locator('#desktopPairingConsent[open]').waitFor();
  assert.equal(f.calls.includes('completeLinePairing'), false);
  assert.equal(f.orders.length, 0);
  await f.page.locator('#desktopPairingConsent button[value="allow"]').click();
  await f.settle();
  assert.equal(f.orders.length, 0);
  assert.equal(f.calls.filter(call => call === 'completeLinePairing').length, 1);
  assert.equal(await f.page.locator('#lineFriendCancel').isVisible(), false);
  assert.equal(await f.page.locator('#linePairingCompleteClose').isVisible(), true);
  assert.equal(await f.page.locator('#lineFriendRecheck').isVisible(), false);
});

test('mobile gate fits narrow and normal phone screens; capture review screenshots', async t => {
  const f = await fixture(t);
  await f.openGate();
  const directory = new URL('../../evidence/', import.meta.url);
  mkdirSync(directory, { recursive: true });
  for (const width of [320, 390]) {
    await f.page.setViewportSize({ width, height: 844 });
    const rect = await f.page.locator('.line-friend-gate-card').boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= width);
    assert.ok(rect.y >= 0 && rect.y + rect.height <= 844);
    await f.page.screenshot({ path: fileURLToPath(new URL(`gate-${width}.png`, directory)) });
  }
});
