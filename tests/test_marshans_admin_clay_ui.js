const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

function splitTopLevelCommas(input) {
  const parts = [];
  let cur = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  for (const ch of input) {
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.filter(Boolean);
}

function assertAllSelectorsScoped(cssSource, allowedPrefixes, label) {
  const stripped = cssSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@media[^{]*\{/g, '')
    .trim();

  const rules = stripped.split('}').map(chunk => chunk.trim()).filter(Boolean);
  const unScoped = rules.filter(chunk => {
    const selectorPart = chunk.split('{')[0].trim();
    if (!selectorPart) return false;
    const selectors = splitTopLevelCommas(selectorPart);
    return selectors.some(sel => !allowedPrefixes.some(prefix => sel.startsWith(prefix)));
  });

  assert.strictEqual(
    unScoped.length,
    0,
    `${label} contains unscoped rules: ${unScoped.map(u => u.split('{')[0]).join(' | ')}`
  );
}

function runTests() {
  let passed = 0;
  let failed = 0;

  function check(name, fn) {
    try {
      fn();
      console.log(`[PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] ${name}: ${err.message}`);
      failed++;
    }
  }

  const adminHtml = fs.readFileSync(path.join(ROOT, 'web/admin.html'), 'utf8');
  const sharedClayCss = fs.readFileSync(path.join(ROOT, 'web/css/admin-clay.css'), 'utf8');
  const marshansClayCss = fs.readFileSync(path.join(ROOT, 'web/css/marshans-admin-clay.css'), 'utf8');
  const adminJs = fs.readFileSync(path.join(ROOT, 'web/js/admin.js'), 'utf8');
  const htaccess = fs.readFileSync(path.join(ROOT, '.htaccess'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'server/app.js'), 'utf8');
  const firebaseCfgJs = fs.readFileSync(path.join(ROOT, 'server/config/firebase.js'), 'utf8');

  check('1. admin.html links admin-clay.css and marshans-admin-clay.css in order after core styles', () => {
    const adminCssPos = adminHtml.indexOf('href="css/admin.css"');
    const sharedClayPos = adminHtml.indexOf('href="css/admin-clay.css"');
    const marshansClayPos = adminHtml.indexOf('href="css/marshans-admin-clay.css"');
    assert(adminCssPos !== -1, 'css/admin.css missing');
    assert(sharedClayPos > adminCssPos, 'css/admin-clay.css must load after css/admin.css');
    assert(marshansClayPos > sharedClayPos, 'css/marshans-admin-clay.css must load after css/admin-clay.css');
  });

  check('2. admin.html preserves initial auth gate and all CHIPAKK + MARSHANS DOM IDs', () => {
    assert(adminHtml.includes('<div id="admin-workspace" style="display: none;">'), 'Initial workspace hidden state altered');
    const requiredIds = [
      'login-section', 'admin-workspace', 'switch-store-chipakk', 'switch-store-marshans',
      'tab-dashboard', 'tab-products', 'tab-categories', 'tab-materials', 'tab-production',
      'tab-chipakk-inventory', 'tab-events', 'tab-logs', 'tab-team', 'tab-settings',
      'tab-custom-forge', 'tab-reviews', 'tab-orders', 'tab-customers', 'tab-coupons',
      'tab-shipping', 'order-detail-modal', 'custom-forge-order-modal',
      'customer-detail-modal', 'modal-chipakk-material', 'modal-chipakk-movement',
      'modal-chipakk-movement-history', 'confirm-modal', 'admin-toast',
      'sales-comparison-canvas', 'dev-preview-login-box', 'dev-preview-banner'
    ];
    for (const id of requiredIds) {
      assert(adminHtml.includes(`id="${id}"`), `Missing DOM ID: #${id}`);
    }
  });

  check('3. admin-clay.css and marshans-admin-clay.css strictly scope selectors to Admin UI', () => {
    assertAllSelectorsScoped(sharedClayCss, ['body.admin-clay-ui'], 'admin-clay.css');
    assertAllSelectorsScoped(marshansClayCss, ['body.marshans-clay-theme', 'body.admin-clay-ui'], 'marshans-admin-clay.css');
  });

  check('4. Distinct Claymorphism + Glossy brand tokens & responsive breakpoints exist for both stores', () => {
    assert(sharedClayCss.includes('--clay-accent: #e11d48'), 'Missing CHIPAKK primary crimson-rose accent');
    assert(marshansClayCss.includes('--clay-accent: #685ce4'), 'Missing THE MARSHANS primary lavender-indigo accent');
    assert(sharedClayCss.includes('--clay-shadow-card'), 'Missing clay card shadow token');
    assert(sharedClayCss.includes('--clay-shadow-well'), 'Missing clay input well token');
    assert(sharedClayCss.includes('@media (max-width: 1200px)'), 'Missing laptop breakpoint');
    assert(sharedClayCss.includes('@media (max-width: 900px)'), 'Missing tablet/drawer breakpoint');
    assert(sharedClayCss.includes('@media (max-width: 640px)'), 'Missing mobile breakpoint');
    assert(sharedClayCss.includes('@media (max-width: 420px)'), 'Missing compact mobile breakpoint');
    assert(sharedClayCss.includes('@media (prefers-reduced-motion: reduce)'), 'Missing reduced motion support');
  });

  check('5. .htaccess, server/app.js, and firebase.js configure static routes, CORS PATCH, and key trimming', () => {
    assert(htaccess.includes('RewriteRule ^css/admin-clay\\.css$ web/css/admin-clay.css [L]'));
    assert(htaccess.includes('RewriteRule ^css/marshans-admin-clay\\.css$ web/css/marshans-admin-clay.css [L]'));
    assert(appJs.includes("app.get('/css/admin-clay.css'"));
    assert(appJs.includes("app.get('/css/marshans-admin-clay.css'"));
    assert(appJs.includes("'PATCH'"), 'CORS methods must include PATCH');
    assert(firebaseCfgJs.includes(".trim().replace(/^[\"\']|[\"\']$/g, '')") && firebaseCfgJs.includes("replace(/\\\\n/g, '\\n')"), 'Private key outer-quote sanitization missing');
  });

  check('6. admin.js switches Clay themes & distinct headers between CHIPAKK (Store 1) and THE MARSHANS (Store 2)', () => {
    assert(adminJs.includes('function applyAdminStoreTheme(storeId)'), 'applyAdminStoreTheme helper missing');
    assert(adminJs.includes("document.body.classList.add('admin-clay-ui')"), 'admin-clay-ui class toggle missing');
    assert(adminJs.includes("document.body.classList.toggle('marshans-clay-theme', isMarshans)"), 'marshans theme toggle missing');
    assert(adminJs.includes("document.body.classList.toggle('chipakk-clay-theme', !isMarshans)"), 'chipakk theme toggle missing');
    assert(adminJs.includes("sidebarTitle.textContent = 'CHIPAKK STUDIO'"), 'CHIPAKK distinct title missing');
    assert(adminJs.includes("sidebarTitle.textContent = 'THE MARSHANS'"), 'MARSHANS distinct title missing');
  });

  check('7. Behavioral: isLocalDevHost strictly rejects production & lookalike hostnames', () => {
    const fnStart = adminJs.indexOf('function isLocalDevHost()');
    const fnEnd = adminJs.indexOf('function seedLocalDevPreviewData');
    assert(fnStart !== -1 && fnEnd > fnStart, 'isLocalDevHost function not found');
    const fnSrc = adminJs.slice(fnStart, fnEnd);

    const runCheck = (hostname) => {
      const ctx = { window: { location: { hostname } } };
      vm.runInNewContext(`${fnSrc}; this.result = isLocalDevHost();`, ctx);
      return ctx.result;
    };

    assert.strictEqual(runCheck('localhost'), true);
    assert.strictEqual(runCheck('127.0.0.1'), true);
    assert.strictEqual(runCheck('chipakk.shop'), false);
    assert.strictEqual(runCheck('themarshans.shop'), false);
    assert.strictEqual(runCheck('api.chipakk.shop'), false);
    assert.strictEqual(runCheck('localhost.chipakk.shop'), false);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests();
