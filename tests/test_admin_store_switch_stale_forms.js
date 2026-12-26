/**
 * Admin panel store-switcher (web/js/admin.js) -- open edit forms / detail modals must not survive a store switch.
 *
 * BUG THIS GUARDS (found 2026-09-23 during a full-repo production audit, static code reading): switchActiveStore()
 * re-fetched every tab's LIST data for the newly active store, but never closed a currently-OPEN edit form or
 * cleared its editingXId module state, and never closed the order-detail modal / cleared activeOrderViewing.
 * Concretely: open the Product edit form on CHIPAKK for product #42 (editingProductId=42, form populated with
 * CHIPAKK values) -> switch to THE MARSHANS without closing the form -> the form is still visible showing stale
 * CHIPAKK data -> click Save -> saveProductForm() builds a THE-MARSHANS-shaped payload (it reads the NEW active
 * store) but PUTs it to /admin/products/42, i.e. a cross-store write using CHIPAKK's id under Marshans' header.
 * Same risk for the order-detail modal's Update Status / Save Courier Details actions using the stale
 * activeOrderViewing.id. Fixed by having switchActiveStore() hide every known edit-form container, null every
 * editingXId variable, and close the order-detail / customer-detail modals before loading the new store's data.
 *
 * admin.js is a large (6000+ line), DOM-and-many-globals-coupled legacy file with no existing VM test harness (no
 * admin_vm.js equivalent of tests/helpers/storefront_vm.js exists in this repo), and building one is out of
 * proportion to this fix. This test instead statically verifies the exact reset code is present in
 * switchActiveStore()'s body -- weaker than a full behavioral test, but it directly guards against this specific
 * reset being silently removed or only partially applied in a future edit, which is what actually broke here.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = [];
const results = [];
function test(name, fn) {
  tests.push({ name, fn });
}

const ADMIN_HTML = fs.readFileSync(path.join(__dirname, '..', 'web', 'admin.html'), 'utf8');
const ADMIN_JS = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'admin.js'), 'utf8');
function extractFn(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(ADMIN_JS);
  assert.ok(m, `Function ${name} must exist in web/js/admin.js`);
  // Skip parameter list (which may contain destructured `{ ... }`) to find the body `{`
  let pDepth = 0;
  let paramEnd = ADMIN_JS.indexOf('(', m.index);
  for (let i = paramEnd; i < ADMIN_JS.length; i++) {
    if (ADMIN_JS[i] === '(') pDepth++;
    else if (ADMIN_JS[i] === ')') {
      pDepth--;
      if (pDepth === 0) { paramEnd = i; break; }
    }
  }
  const braceIdx = ADMIN_JS.indexOf('{', paramEnd);
  let depth = 0;
  for (let i = braceIdx; i < ADMIN_JS.length; i++) {
    if (ADMIN_JS[i] === '{') depth++;
    else if (ADMIN_JS[i] === '}') {
      depth--;
      if (depth === 0) return ADMIN_JS.slice(m.index, i + 1);
    }
  }
  throw new Error(`Unclosed braces in ${name}`);
}

const body = extractFn('switchActiveStore');

test('STATIC :: switchActiveStore() hides every known edit-form container before loading new-store data', () => {
  const containers = ['product-form-container', 'category-form-container', 'coupon-form-container',
    'shipping-form-container', 'event-form-container', 'material-form-container', 'finishing-form-container',
    'inventory-form-container', 'hero-slide-form-container', 'banner-form-container', 'team-form-container'];
  for (const id of containers) {
    assert.ok(body.includes(`'${id}'`), `switchActiveStore() must reference and close #${id}`);
  }
});

test('STATIC :: switchActiveStore() nulls every editingXId module variable, not just editingProductId', () => {
  const vars = ['editingProductId', 'editingCategoryId', 'editingEventId', 'editingCouponId', 'editingShippingId',
    'editingMaterialId', 'editingFinishingId', 'editingHeroSlideId', 'editingBannerId'];
  for (const v of vars) {
    assert.ok(new RegExp(`\\b${v}\\s*=\\s*null`).test(body), `switchActiveStore() must reset ${v} = null`);
  }
});

test('STATIC :: switchActiveStore() closes order/CF modals, resets panel titles, and clears orders + activeOrderViewing', () => {
  assert.ok(body.includes("'order-detail-modal'"), 'switchActiveStore() must reference #order-detail-modal');
  assert.ok(body.includes("'custom-forge-order-modal'"), 'switchActiveStore() must reference #custom-forge-order-modal');
  assert.ok(body.includes("'ord-sr-panel-title'"), 'switchActiveStore() must reset #ord-sr-panel-title');
  assert.ok(body.includes("'cf-sr-panel-title'"), 'switchActiveStore() must reset #cf-sr-panel-title');
  assert.ok(/activeOrderViewing\s*=\s*null/.test(body), 'switchActiveStore() must reset activeOrderViewing = null');
  assert.ok(/activeCfOrderViewing\s*=\s*null/.test(body), 'switchActiveStore() must reset activeCfOrderViewing = null');
  assert.ok(/orders\s*=\s*\[\s*\]/.test(body), 'switchActiveStore() must clear orders = []');
});

test('STATIC :: the reset happens BEFORE the new store\'s data is fetched (Promise.allSettled), not after', () => {
  const resetIdx = body.indexOf('editingProductId = null');
  const fetchIdx = body.indexOf('Promise.allSettled');
  assert.ok(resetIdx !== -1 && fetchIdx !== -1 && resetIdx < fetchIdx, 'reset must precede the new-store data fetch so no stale form is visible even momentarily while new data loads');
});

test('STATIC :: web/admin.html does not hardcode STORE 2 on #ord-shiprocket-ops-panel and defines dynamic #ord-sr-panel-title & #cf-sr-panel-title', () => {
  const ordPanelMatch = ADMIN_HTML.match(/id="ord-shiprocket-ops-panel"[\s\S]*?<\/div>/);
  assert.ok(ordPanelMatch, '#ord-shiprocket-ops-panel must exist in web/admin.html');
  assert.ok(!/STORE\s*2/i.test(ordPanelMatch[0]), 'admin.html #ord-shiprocket-ops-panel must not hardcode STORE 2');
  assert.ok(ADMIN_HTML.includes('id="ord-sr-panel-title"'), 'admin.html must expose #ord-sr-panel-title');
  assert.ok(ADMIN_HTML.includes('id="cf-sr-panel-title"'), 'admin.html must expose #cf-sr-panel-title');
});

test('RUNTIME :: resolveOrderStoreId & formatShiprocketPanelTitle dynamically label Store 1 Chipakk, Store 2 Marshans, and Custom Forge', async () => {
  const vm = require('vm');

  function makeEl(id) {
    return {
      id,
      style: { display: '' },
      textContent: '',
      innerHTML: '',
      value: '',
      disabled: false,
      href: '',
      options: [],
      classList: { add() {}, remove() {}, toggle() {} },
      querySelectorAll() { return []; },
      insertAdjacentElement() {},
      addEventListener() {},
      click: null,
      onclick: null
    };
  }

  const elements = {};
  for (const id of [
    'order-detail-modal', 'ord-shiprocket-ops-panel', 'ord-sr-panel-title', 'ord-sr-status-badge',
    'ord-sr-meta-grid', 'ord-rts-approval-box', 'ord-sr-gate-note',
    'ord-detail-title', 'ord-detail-date', 'ord-detail-cust-name', 'ord-detail-cust-email',
    'ord-detail-cust-phone', 'ord-detail-cust-address', 'ord-detail-subtotal', 'ord-detail-shipping',
    'ord-detail-cod-fee', 'ord-detail-discount', 'ord-detail-total', 'ord-detail-status-badge',
    'ord-detail-pay-badge', 'ord-detail-pay-meta', 'ord-detail-status-select', 'ord-detail-items',
    'ord-ship-courier', 'ord-ship-tracking-no', 'ord-ship-date', 'ord-ship-notes',
    'track-shipment-external-btn', 'ord-timeline-container',
    'custom-forge-order-modal', 'cf-shiprocket-ops-panel', 'cf-sr-panel-title', 'cf-sr-status-badge',
    'cf-sr-meta-grid', 'cf-rts-approval-box', 'cf-sr-gate-note',
    'cf-detail-title', 'cf-detail-date', 'cf-detail-status-select', 'cf-detail-pay-meta', 'cf-timeline-container',
    'cf-detail-pay-badge', 'cf-detail-cust-name', 'cf-detail-cust-phone', 'cf-detail-cust-email',
    'cf-detail-address', 'cf-detail-items', 'cf-detail-subtotal', 'cf-detail-shipping', 'cf-detail-total',
    'cf-detail-cod-fee', 'cf-detail-discount'
  ]) {
    elements[id] = makeEl(id);
  }

  let currentStore = 1;
  let nextPendingResolve = [];
  const toasts = [];
  const context = vm.createContext({
    window: { __logisticsPackagingProfiles: [] },
    document: {
      getElementById: (id) => {
        if (!elements[id]) elements[id] = makeEl(id);
        return elements[id];
      },
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      querySelector: () => null
    },
    apiClient: {
      baseUrl: 'https://api.chipakk.shop/api',
      getActiveStoreId: () => currentStore,
      setActiveStoreId: (s) => { currentStore = s; },
      get: () => new Promise((resolve) => { nextPendingResolve.push(resolve); }),
      post: async () => ({})
    },
    ADMIN_IMAGE_PLACEHOLDER: '',
    BACKEND_TO_UI_PROD_STATUS: {},
    isLocalDevPreviewActive: false,
    isLocalDevHost: () => false,
    orders: [{
      id: 101,
      order_id: 'ORD-S1-101',
      store_id: 1,
      created_at: '2026-12-26T10:00:00Z',
      customer_name: 'Chipakk Buyer',
      phone: '9876543210',
      total_price: 499,
      payment_status: 'paid',
      payment_method: 'PREPAID',
      items: []
    }],
    customForgeOrders: [{
      id: 202,
      order_number: 'CF-2026-202',
      store_id: 2,
      created_at: '2026-12-26T11:00:00Z',
      customer_name: 'Marshans Collector',
      customer_phone: '9988776655',
      total_amount_paise: 289900,
      payment_status: 'paid',
      payment_method: 'PREPAID'
    }],
    activeOrderViewing: null,
    activeOrderDetailRequestSeq: 0,
    activeCfDetailRequestSeq: 0,
    activeStoreSwitchSeq: 0,
    activeCfOrderViewing: null,
    escapeHtml: (v) => String(v ?? ''),
    showToast: (msg, type) => toasts.push({ msg, type }),
    normalizeOrder: (o) => ({ ...o, order_id: o.order_number || o.order_id, total_price: 499, items: o.items || [] }),
    renderOrderTimeline: () => {},
    renderCustomForgeOrderModalSpec: undefined,
    renderCustomForgeItems: () => {},
    populateCfStatusDropdown: () => {},
    formatPaiseToInr: (p) => `₹${Math.round((p || 0) / 100)}`,
    refreshOrdersFromAPI: async () => {},
    refreshCustomForgeOrdersFromAPI: async () => {},
    checkCustomForgeUnreadCount: () => {},
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    parseInt,
    encodeURIComponent,
    console
  });

  const code = [
    extractFn('resolveOrderStoreId'),
    extractFn('formatShiprocketPanelTitle'),
    extractFn('bindShiprocketAndRefundControls'),
    extractFn('openOrderDetailModal'),
    extractFn('openCustomForgeDetailModal')
  ].join('\n\n');
  vm.runInContext(code, context);

  // Stub minimal renderOrderDetailModalContent that invokes bindShiprocketAndRefundControls with order's store
  vm.runInContext(`
    function renderOrderDetailModalContent(o) {
      const activeStoreId = parseInt(apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1, 10) || 1;
      const resolvedStoreId = resolveOrderStoreId(o, activeStoreId);
      if (o && o.store_id !== undefined && o.store_id !== null && resolvedStoreId !== activeStoreId) {
        const modal = document.getElementById('order-detail-modal');
        if (modal) modal.style.display = 'none';
        activeOrderViewing = null;
        return;
      }
      document.getElementById('ord-detail-title').textContent = '[ORDER DETAILS: ' + o.order_id + ']';
      bindShiprocketAndRefundControls({
        prefix: 'ord',
        order: o,
        isCustomForge: false,
        activeStoreId: resolvedStoreId,
        onRefresh: async () => {}
      });
    }
  `, context);

  // 1) Store 1 (CHIPAKK) retail order detail panel shows STORE 1 · CHIPAKK (never STORE 2)
  assert.strictEqual(
    context.formatShiprocketPanelTitle(1),
    '🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE 1 · CHIPAKK)'
  );
  assert.strictEqual(
    context.formatShiprocketPanelTitle(2),
    '🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE 2 · THE MARSHANS)'
  );

  currentStore = 1;
  const openStore1Promise = context.openOrderDetailModal('ORD-S1-101');
  assert.strictEqual(elements['ord-sr-panel-title'].textContent, '🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE 1 · CHIPAKK)');
  assert.ok(!elements['ord-sr-panel-title'].textContent.includes('STORE 2'), 'Store 1 retail modal must never show STORE 2');

  // Simulate switching from Store 1 -> Store 2 while Store 1's fresh fetch is still in-flight!
  currentStore = 2;
  context.activeStoreSwitchSeq += 1;
  context.activeOrderDetailRequestSeq += 1;
  elements['order-detail-modal'].style.display = 'none';
  elements['ord-sr-panel-title'].textContent = '🚀 SHIPROCKET DISPATCH & LOGISTICS';
  context.activeOrderViewing = null;
  // Stale Store 1 response arrives late -> must NOT overwrite UI or display Store 1 data
  nextPendingResolve.shift()({ id: 101, order_number: 'ORD-S1-101', store_id: 1, items: [] });
  await openStore1Promise;
  assert.strictEqual(elements['order-detail-modal'].style.display, 'none', 'Stale async fetch after store switch must not reopen modal');
  assert.strictEqual(elements['ord-sr-panel-title'].textContent, '🚀 SHIPROCKET DISPATCH & LOGISTICS', 'Stale async fetch must not overwrite reset panel title');

  // 2) Store 2 (THE MARSHANS) retail order renders STORE 2 · THE MARSHANS
  context.orders = [{ id: 205, order_id: 'MRSH-205', store_id: 2, payment_status: 'paid', payment_method: 'PREPAID', items: [] }];
  const openStore2Promise = context.openOrderDetailModal('MRSH-205');
  assert.strictEqual(elements['ord-sr-panel-title'].textContent, '🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE 2 · THE MARSHANS)');
  nextPendingResolve.shift()({ id: 205, order_number: 'MRSH-205', store_id: 2, items: [] });
  await openStore2Promise;
  assert.strictEqual(elements['ord-sr-panel-title'].textContent, '🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE 2 · THE MARSHANS)');

  // 3) Custom Forge order detail modal renders STORE 2 · THE MARSHANS
  currentStore = 2;
  const openCfPromise = context.openCustomForgeDetailModal(202);
  nextPendingResolve.shift()({ order: { ...context.customForgeOrders[0], store_id: 2, items: [], status_history: [] } });
  await openCfPromise;
  assert.strictEqual(elements['cf-sr-panel-title'].textContent, '🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE 2 · THE MARSHANS)');

  // 4) Switching back to Store 1 prevents opening a Store 2 retail or Custom Forge order directly
  currentStore = 1;
  await context.openOrderDetailModal('MRSH-205');
  assert.ok(toasts.some((t) => t.type === 'error' && t.msg.includes('another store')), 'Store 1 must reject opening Store 2 order');
  await context.openCustomForgeDetailModal(202);
  assert.ok(toasts.some((t) => t.type === 'error' && t.msg.includes('Custom Forge belongs to Store 2')), 'Store 1 must reject opening Custom Forge order');

  // 5) Switching store mid-fetch of openCustomForgeDetailModal cancels stale modal update
  currentStore = 2;
  elements['custom-forge-order-modal'].style.display = 'none';
  elements['cf-sr-panel-title'].textContent = '🚀 SHIPROCKET DISPATCH & LOGISTICS';
  const raceCfPromise = context.openCustomForgeDetailModal(202);
  currentStore = 1;
  context.activeStoreSwitchSeq += 1;
  context.activeCfDetailRequestSeq += 1;
  nextPendingResolve.shift()({ order: { ...context.customForgeOrders[0], store_id: 2, items: [], status_history: [] } });
  await raceCfPromise;
  assert.strictEqual(elements['custom-forge-order-modal'].style.display, 'none', 'Stale CF async fetch after switching to Store 1 must not open CF modal');

  // 6) Rapid Store 1 -> Store 2 -> Store 1 switch while Store 1 Order A is pending must not overwrite Order B (or idle state)
  currentStore = 1;
  context.orders = [
    { id: 101, order_id: 'ORD-S1-101', store_id: 1, customer_name: 'Order A', payment_status: 'paid', items: [] },
    { id: 102, order_id: 'ORD-S1-102', store_id: 1, customer_name: 'Order B', payment_status: 'paid', items: [] }
  ];
  const orderAPromise = context.openOrderDetailModal('ORD-S1-101');
  const resolveOrderA = nextPendingResolve.shift();
  // Rapid Store 1 -> Store 2 -> Store 1
  currentStore = 2;
  context.activeStoreSwitchSeq += 1;
  context.activeOrderDetailRequestSeq += 1;
  currentStore = 1;
  context.activeStoreSwitchSeq += 1;
  context.activeOrderDetailRequestSeq += 1;
  // Open Order B after switching back to Store 1
  const orderBPromise = context.openOrderDetailModal('ORD-S1-102');
  const resolveOrderB = nextPendingResolve.shift();
  // Delayed Order A resolves BEFORE Order B — must be completely ignored!
  resolveOrderA({ id: 101, order_number: 'ORD-S1-101', store_id: 1, customer_name: 'Stale Order A', items: [] });
  await orderAPromise;
  assert.strictEqual(elements['ord-detail-title'].textContent, '[ORDER DETAILS: ORD-S1-102]', 'Stale Order A response after Store 1 -> Store 2 -> Store 1 must not overwrite Order B');
  // Resolve Order B normally
  resolveOrderB({ id: 102, order_number: 'ORD-S1-102', store_id: 1, customer_name: 'Fresh Order B', items: [] });
  await orderBPromise;
  assert.strictEqual(elements['ord-detail-title'].textContent, '[ORDER DETAILS: ORD-S1-102]');
  assert.strictEqual(elements['ord-sr-panel-title'].textContent, '🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE 1 · CHIPAKK)');
});

(async () => {
  for (const t of tests) {
    try {
      await t.fn();
      results.push({ name: t.name, pass: true });
      console.log(`[PASS] ${t.name}`);
    } catch (err) {
      results.push({ name: t.name, pass: false, err });
      console.error(`[FAIL] ${t.name}\n       ${err && err.stack ? err.stack : err}`);
    }
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\nADMIN STORE-SWITCH STALE FORMS: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) { console.error('FAILED:\n' + failed.map((f) => ` - ${f.name}`).join('\n')); process.exit(1); }
  process.exit(0);
})();
