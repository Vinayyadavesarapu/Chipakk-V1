'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const rootDir = path.resolve(__dirname, '..');
const customerDir = path.join(rootDir, 'customer-workspace');

const indexHtml = fs.readFileSync(path.join(customerDir, 'index.html'), 'utf8');
const homeClayCss = fs.readFileSync(path.join(customerDir, 'css', 'home-clay.css'), 'utf8');
const storefrontClayCss = fs.readFileSync(path.join(customerDir, 'css', 'storefront-clay.css'), 'utf8');
const homeClayJs = fs.readFileSync(path.join(customerDir, 'js', 'home-clay.js'), 'utf8');
const htaccess = fs.readFileSync(path.join(rootDir, '.htaccess'), 'utf8');

console.log('Running CHIPAKK Complete Storefront Claymorphism & Preservation Tests...');

// 1. Homepage remains intact and isolated from subpage overrides
assert.ok(
  indexHtml.includes('<link rel="stylesheet" href="css/home-clay.css?v=1.0.0" />'),
  'index.html must load css/home-clay.css after style.css'
);
assert.ok(
  !indexHtml.includes('storefront-clay.css'),
  'index.html must remain isolated from storefront-clay.css'
);
assert.ok(
  indexHtml.includes('<body class="home-clay-ui">'),
  'index.html body must opt in via class="home-clay-ui"'
);
assert.ok(
  indexHtml.includes('<script src="js/home-clay.js?v=1.0.0"></script>'),
  'index.html must load js/home-clay.js'
);

// 2. All 11 remaining customer HTML pages load shared Claymorphism design layers and page scope
const pageExpectations = [
  { file: 'shop.html', bodyClass: 'store-page-shop', hasBottomNav: true, tokens: ['id="shopProductGrid"', 'id="categoryPills"', 'id="shopSortSelect"'] },
  { file: 'product.html', bodyClass: 'store-page-product', hasBottomNav: true, tokens: ['id="prodStageArt"', 'id="addToCartBtn"', 'id="buyNowBtn"', 'id="relatedProductsGrid"'] },
  { file: 'categories.html', bodyClass: 'store-page-categories', hasBottomNav: true, tokens: ['id="categoriesFullGrid"'] },
  { file: 'custom-stickers.html', bodyClass: 'store-page-custom', hasBottomNav: true, tokens: ['id="artworkFileInput"', 'id="addCustomToCartBtn"', 'id="sumTotalPrice"'] },
  { file: 'checkout.html', bodyClass: 'store-page-checkout', hasBottomNav: false, tokens: ['id="placeOrderBtn"', 'id="applyCouponBtn"', 'id="custEmail"', 'id="orderSuccessModal"'] },
  { file: 'account.html', bodyClass: 'store-page-account', hasBottomNav: true, tokens: ['id="authFormsContainer"', 'id="accountDashboardContainer"', 'id="orderTrackingModal"', 'id="customerAddressModal"'] },
  { file: 'reset-password.html', bodyClass: 'store-page-reset', hasBottomNav: false, tokens: ['id="resetPasswordForm"', 'id="resetSubmitBtn"'] },
  { file: 'shipping-policy.html', bodyClass: 'store-page-legal', hasBottomNav: true, tokens: ['legal-content-card'] },
  { file: 'refund-policy.html', bodyClass: 'store-page-legal', hasBottomNav: true, tokens: ['legal-content-card'] },
  { file: 'privacy-policy.html', bodyClass: 'store-page-legal', hasBottomNav: true, tokens: ['legal-content-card'] },
  { file: 'terms.html', bodyClass: 'store-page-legal', hasBottomNav: true, tokens: ['legal-content-card'] },
];

pageExpectations.forEach(({ file, bodyClass, hasBottomNav, tokens }) => {
  const html = fs.readFileSync(path.join(customerDir, file), 'utf8');
  assert.ok(html.includes('css/home-clay.css?v=1.0.0'), `${file} must load home-clay.css`);
  assert.ok(html.includes('css/storefront-clay.css?v=1.0.0'), `${file} must load storefront-clay.css`);
  assert.ok(
    html.indexOf('css/style.css') < html.indexOf('css/home-clay.css') &&
      html.indexOf('css/home-clay.css') < html.indexOf('css/storefront-clay.css'),
    `${file} must preserve CSS cascade order: style.css -> home-clay.css -> storefront-clay.css`
  );
  assert.ok(html.includes(`<body class="home-clay-ui ${bodyClass}">`), `${file} must declare body scope ${bodyClass}`);
  assert.ok(html.includes('js/home-clay.js?v=1.0.0'), `${file} must load home-clay.js`);
  if (hasBottomNav) {
    assert.ok(html.includes('id="mobileBottomNav"'), `${file} must include mobileBottomNav`);
  }
  assert.ok(!html.includes('id="hamburgerBtn"'), `${file} must NOT include hamburgerBtn`);
  assert.ok(!html.includes('id="mobileDrawer"'), `${file} must NOT include mobileDrawer`);
  tokens.forEach((tok) => {
    assert.ok(html.includes(tok), `${file} missing preserved functional token: ${tok}`);
  });
});

// 2b. Hamburger removed on homepage & all policy pages; checkout is Pay Now online-only
assert.ok(!indexHtml.includes('id="hamburgerBtn"'), 'index.html must not include hamburgerBtn');
assert.ok(!indexHtml.includes('id="mobileDrawer"'), 'index.html must not include mobileDrawer');
const checkoutHtml = fs.readFileSync(path.join(customerDir, 'checkout.html'), 'utf8');
assert.ok(!checkoutHtml.includes('data-payment-method="cod"'), 'checkout.html must not include COD option');
assert.ok(!checkoutHtml.includes('data-payment-method="upi"'), 'checkout.html must not include separate UPI button');
assert.ok(checkoutHtml.includes('Pay Now'), 'checkout.html must render Pay Now button');
assert.ok(homeClayCss.includes('.product-qty-control'), 'home-clay.css must style synchronized .product-qty-control');

// 3. Preserved functional hooks on index.html
[
  'id="heroMount"',
  'id="categoriesGrid"',
  'id="productsGrid"',
  'id="drop"',
  'id="promoVideo"',
  'id="timerDays"',
  'id="timerHours"',
  'id="timerMins"',
  'id="timerSecs"',
  'id="cartBtn"',
  'id="cartCount"',
  'id="cartDrawer"',
  'id="checkoutBtn"',
  'id="accountBtn"',
  'id="mobileSearchBtn"',
  'id="searchPanel"',
  'id="mobileBottomNav"',
  'id="mobileBottomAccountBtn"',
  'assets/images/logo.png',
].forEach((token) => {
  assert.ok(indexHtml.includes(token), `index.html missing preserved token: ${token}`);
});

// 4. .htaccess Apache rewrite coverage
assert.ok(
  htaccess.includes('RewriteRule ^css/home-clay\\.css$ customer-workspace/css/home-clay.css [L]'),
  '.htaccess must rewrite css/home-clay.css'
);
assert.ok(
  htaccess.includes('RewriteRule ^css/storefront-clay\\.css$ customer-workspace/css/storefront-clay.css [L]'),
  '.htaccess must rewrite css/storefront-clay.css'
);
assert.ok(htaccess.includes('home-clay'), '.htaccess script rewrite list must include home-clay');

// 5. Responsive & Claymorphism styling checks in home-clay.css and storefront-clay.css
assert.ok(homeClayCss.includes('body.home-clay-ui'), 'home-clay.css must scope rules under body.home-clay-ui');
assert.ok(homeClayCss.includes('overflow-x: clip'), 'home-clay.css must prevent horizontal overflow without breaking sticky header');
assert.ok(homeClayCss.includes('prefers-reduced-motion: reduce'), 'home-clay.css must respect prefers-reduced-motion');
assert.ok(homeClayCss.includes('env(safe-area-inset-bottom)'), 'home-clay.css must include safe-area bottom spacing');

['store-page-shop', 'store-page-categories', 'store-page-product', 'store-page-custom', 'store-page-checkout', 'store-page-account', 'store-page-reset', 'store-page-legal'].forEach((cls) => {
  assert.ok(storefrontClayCss.includes(cls), `storefront-clay.css must style ${cls}`);
});
assert.ok(storefrontClayCss.includes('#shopProductGrid'), 'storefront-clay.css must customize #shopProductGrid on mobile');
assert.ok(storefrontClayCss.includes('user-invalid'), 'storefront-clay.css must style :user-invalid post-interaction');

// 6. JS safety check
assert.ok(homeClayJs.includes("document.getElementById('accountBtn')"), 'home-clay.js must delegate mobile bottom account button to #accountBtn');
assert.ok(!homeClayJs.includes('fetch('), 'home-clay.js must not override data fetching');

console.log('ALL CHIPAKK COMPLETE STOREFRONT CLAYMORPHISM TESTS PASSED!');
