'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');

const rootDir = path.resolve(__dirname, '..');
const customerDir = path.join(rootDir, 'customer-workspace');

/**
 * Lightweight DOM harness implementing just enough selector/mutation APIs
 * for catalog.js and app.js syncProductQtyControls() to execute authentically.
 */
function createMiniDom() {
  const allElements = [];

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this._attrs = {};
      this._classes = new Set();
      this.hidden = false;
      this.disabled = false;
      this._text = '';
      this._innerHTML = '';
      this._listeners = {};
      allElements.push(this);
    }

    get classList() {
      const self = this;
      return {
        add: (...cls) => cls.forEach((c) => self._classes.add(c)),
        remove: (...cls) => cls.forEach((c) => self._classes.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (self._classes.has(c)) self._classes.delete(c);
            else self._classes.add(c);
          } else if (force) {
            self._classes.add(c);
          } else {
            self._classes.delete(c);
          }
        },
        contains: (c) => self._classes.has(c)
      };
    }

    set className(val) {
      this._classes = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    get className() {
      return [...this._classes].join(' ');
    }

    setAttribute(k, v) {
      const s = String(v);
      this._attrs[k] = s;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = s;
      }
      if (k === 'id') this.id = s;
      if (k === 'class') this.className = s;
    }
    getAttribute(k) {
      return k in this._attrs ? this._attrs[k] : null;
    }
    hasAttribute(k) {
      return k in this._attrs || (k === 'hidden' && this.hidden);
    }
    removeAttribute(k) {
      delete this._attrs[k];
      if (k === 'hidden') this.hidden = false;
    }

    get textContent() {
      if (this._text) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
    }

    set innerHTML(html) {
      this._innerHTML = String(html || '');
      // Parse light control markup for syncProductQtyControls updates
      if (this._classes.has('product-qty-control')) {
        this.children = [];
        const decMatch = this._innerHTML.match(/data-card-qty-dec="([^"]*)"/);
        const valMatch = this._innerHTML.match(/data-card-qty-val[^>]*>(\d+)</);
        const incMatch = this._innerHTML.match(/data-card-qty-inc="([^"]*)"/);
        if (decMatch) {
          const dec = new MiniElement('button');
          dec.className = 'product-qty-btn is-dec';
          dec.setAttribute('data-card-qty-dec', decMatch[1]);
          this.appendChild(dec);
        }
        const span = new MiniElement('span');
        span.className = 'product-qty-val';
        span.setAttribute('data-card-qty-val', '');
        span.textContent = valMatch ? valMatch[1] : '1';
        this.appendChild(span);
        if (incMatch) {
          const inc = new MiniElement('button');
          inc.className = 'product-qty-btn is-inc';
          inc.setAttribute('data-card-qty-inc', incMatch[1]);
          this.appendChild(inc);
        }
      }
    }
    get innerHTML() {
      return this._innerHTML;
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    insertAdjacentElement(pos, el) {
      if (pos === 'afterend' && this.parentNode) {
        el.parentNode = this.parentNode;
        const idx = this.parentNode.children.indexOf(this);
        this.parentNode.children.splice(idx + 1, 0, el);
      }
    }

    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      }
      const idx = allElements.indexOf(this);
      if (idx > -1) allElements.splice(idx, 1);
    }

    addEventListener(ev, fn) {
      this._listeners[ev] = this._listeners[ev] || [];
      this._listeners[ev].push(fn);
    }

    matches(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      return parts.some((sel) => {
        if (sel.startsWith('.')) {
          const clsMatch = sel.match(/^\.([a-zA-Z0-9_-]+)/);
          if (clsMatch && !this._classes.has(clsMatch[1])) return false;
          const attrMatches = [...sel.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
          return attrMatches.every(([, attr, val]) => {
            const actual = this.getAttribute(attr);
            return val !== undefined ? actual === val : actual !== null;
          });
        }
        if (sel.startsWith('#')) {
          return this.id === sel.slice(1);
        }
        if (sel.startsWith('[')) {
          const attrMatches = [...sel.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
          return attrMatches.every(([, attr, val]) => {
            const actual = this.getAttribute(attr);
            return val !== undefined ? actual === val : actual !== null;
          });
        }
        return this.tagName === sel.toUpperCase();
      });
    }

    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }

    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
  }

  const root = new MiniElement('body');
  const createEl = (tag) => new MiniElement(tag);
  const byId = new Map();

  const registerId = (id, el) => {
    el.id = id;
    el.setAttribute('id', id);
    byId.set(id, el);
    root.appendChild(el);
    return el;
  };

  const docListeners = {};
  const document = {
    readyState: 'complete',
    body: root,
    createElement: createEl,
    querySelector: (sel) => {
      if (sel.startsWith('#')) return byId.get(sel.slice(1)) || null;
      return root.querySelector(sel);
    },
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener: (ev, fn) => {
      docListeners[ev] = docListeners[ev] || [];
      docListeners[ev].push(fn);
    }
  };

  return { MiniElement, root, registerId, document };
}

function loadCustomerApp({ storageData = {}, authUser = { uid: 'cust_1' } } = {}) {
  const dom = createMiniDom();
  const cartCountEl = dom.registerId('cartCount', new dom.MiniElement('span'));
  const cartSubtotalEl = dom.registerId('cartSubtotal', new dom.MiniElement('span'));
  const cartTotalEl = dom.registerId('cartTotal', new dom.MiniElement('span'));

  const store = { ...storageData };
  const localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  };

  const winListeners = {};
  const windowObj = {
    location: { hostname: 'chipakk.shop', origin: 'https://chipakk.shop', pathname: '/shop.html', search: '', href: 'https://chipakk.shop/shop.html' },
    CHIPAKK: {
      auth: {
        getCurrentUser: () => authUser,
        onAuthStateChanged: () => () => {}
      }
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: (ev, fn) => {
      winListeners[ev] = winListeners[ev] || [];
      winListeners[ev].push(fn);
    },
    dispatchEvent: () => {},
    scrollY: 0,
    innerWidth: 1440
  };
  windowObj.window = windowObj;
  windowObj.document = dom.document;
  windowObj.localStorage = localStorage;
  windowObj.CustomEvent = function (name, opts) { this.type = name; this.detail = opts?.detail; };
  windowObj.fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });

  const sandbox = {
    ...windowObj,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    URLSearchParams,
    ResizeObserver: undefined
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  for (const file of ['media.js', 'catalog.js', 'app.js']) {
    const src = fs.readFileSync(path.join(customerDir, 'js', file), 'utf8');
    vm.runInContext(src, sandbox, { filename: file });
  }

  return { dom, sandbox, store, cartCountEl, cartSubtotalEl, cartTotalEl };
}

function mountCard(dom, product, catalogApi) {
  const vKey = catalogApi.getDefaultVariantKey(product);
  const card = new dom.MiniElement('article');
  card.className = 'product-card';
  card.setAttribute('data-product-id', String(product.id));
  card.setAttribute('data-variant-key', vKey);

  const body = new dom.MiniElement('div');
  body.className = 'product-body';

  const title = new dom.MiniElement('h3');
  title.className = 'product-name';
  title.textContent = product.name;

  const btn = new dom.MiniElement('button');
  btn.className = 'product-add';
  btn.setAttribute('data-add-to-cart', String(product.id));

  body.appendChild(title);
  body.appendChild(btn);
  card.appendChild(body);
  dom.root.appendChild(card);
  return { card, btn, vKey };
}

test('Synchronized Product-Specific Cart Quantity Controls Suite', async (t) => {
  const prodA = { id: '775', store_id: 1, name: 'KIMI ANTONELLI', price: 25, materials: ['Glossy'], sizes: ['2"'] };
  const prodB = { id: '774', store_id: 1, name: 'FERRARI', price: 30, materials: ['Glossy'], sizes: ['2"'] };

  await t.test('1. catalog.js emits matching data-variant-key on product cards', () => {
    const { sandbox } = loadCustomerApp();
    const cat = sandbox.CHIPAKK_CATALOG.createCatalog({ media: sandbox.CHIPAKK.media, formatPrice: (n) => `₹${n}` });
    const normA = cat.normalizeProduct({ id: 775, store_id: 1, name: 'KIMI ANTONELLI', price_rupees: 25 });
    const html = cat.productCardHtml(normA);
    assert.ok(html.includes('data-variant-key="775_'), 'Rendered card must carry data-variant-key');
  });

  await t.test('2. Adding product replaces Add to Cart with − 1 + across all matching cards cleanly', () => {
    const ctx = loadCustomerApp();
    const cat = ctx.sandbox.CHIPAKK_CATALOG.createCatalog({ media: ctx.sandbox.CHIPAKK.media, formatPrice: (n) => `₹${n}` });

    // Mount two cards for Product A (e.g. Best Sellers + Related grid) and one card for Product B
    const cardA1 = mountCard(ctx.dom, prodA, cat);
    const cardA2 = mountCard(ctx.dom, prodA, cat);
    const cardB1 = mountCard(ctx.dom, prodB, cat);

    assert.strictEqual(ctx.sandbox.CHIPAKK.cart.addItem(prodA, 1), true);

    assert.strictEqual(cardA1.btn.hidden, true);
    assert.strictEqual(cardA2.btn.hidden, true);
    assert.strictEqual(cardB1.btn.hidden, false, 'Product B must stay Add to Cart');

    assert.strictEqual(cardA1.card.querySelector('[data-card-qty-val]').textContent, '1');
    assert.strictEqual(cardA2.card.querySelector('[data-card-qty-val]').textContent, '1');
    assert.strictEqual(cardB1.card.querySelector('[data-card-qty-control]'), null);
    assert.strictEqual(ctx.cartCountEl.textContent, '1');
    assert.strictEqual(ctx.cartSubtotalEl.textContent, '₹25');
  });

  await t.test('3. Independent quantities, live increment/decrement sync, removal at zero, and reload persistence', () => {
    const ctx = loadCustomerApp();
    const cat = ctx.sandbox.CHIPAKK_CATALOG.createCatalog({ media: ctx.sandbox.CHIPAKK.media, formatPrice: (n) => `₹${n}` });
    const cardA = mountCard(ctx.dom, prodA, cat);
    const cardB = mountCard(ctx.dom, prodB, cat);

    const { cart } = ctx.sandbox.CHIPAKK;
    cart.addItem(prodA, 1);
    cart.updateQty(cardA.vKey, 1); // A -> 2
    cart.addItem(prodB, 1);        // B -> 1

    assert.strictEqual(cardA.card.querySelector('[data-card-qty-val]').textContent, '2');
    assert.strictEqual(cardB.card.querySelector('[data-card-qty-val]').textContent, '1');
    assert.strictEqual(ctx.cartCountEl.textContent, '3');
    assert.strictEqual(ctx.cartSubtotalEl.textContent, '₹80'); // 2*25 + 30

    // Reload fresh page session using persisted localStorage
    const reloaded = loadCustomerApp({ storageData: { ...ctx.store } });
    const rCardA = mountCard(reloaded.dom, prodA, cat);
    const rCardB = mountCard(reloaded.dom, prodB, cat);
    reloaded.sandbox.CHIPAKK.syncProductQtyControls();

    assert.strictEqual(rCardA.card.querySelector('[data-card-qty-val]').textContent, '2');
    assert.strictEqual(rCardB.card.querySelector('[data-card-qty-val]').textContent, '1');

    // Decrement B to 0 -> restores Add to Cart on B while A remains 2
    reloaded.sandbox.CHIPAKK.cart.updateQty(rCardB.vKey, -1);
    assert.strictEqual(rCardB.btn.hidden, false);
    assert.strictEqual(rCardB.card.querySelector('[data-card-qty-control]'), null);
    assert.strictEqual(rCardA.card.querySelector('[data-card-qty-val]').textContent, '2');
    assert.strictEqual(reloaded.cartCountEl.textContent, '2');
    assert.strictEqual(reloaded.cartSubtotalEl.textContent, '₹50');
  });
});
