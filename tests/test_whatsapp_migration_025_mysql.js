/**
 * Real Disposable MySQL / MariaDB Integration Suite: Migration 025 & Phase 2 WhatsApp Consent
 * Run against a disposable local MariaDB/MySQL server (default 127.0.0.1:3307), NEVER production!
 *
 * Usage:
 *   TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3307 TEST_DB_USER=root TEST_DB_PASSWORD="" node tests/test_whatsapp_migration_025_mysql.js
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const mysql = require('mysql2/promise');

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const TEST_DB_HOST = String(process.env.TEST_DB_HOST || '127.0.0.1').trim();
const TEST_DB_PORT = parseInt(process.env.TEST_DB_PORT || '3307', 10);
const TEST_DB_USER = String(process.env.TEST_DB_USER || 'root').trim();
const TEST_DB_PASSWORD = process.env.TEST_DB_PASSWORD !== undefined ? String(process.env.TEST_DB_PASSWORD) : '';
const TEST_DB_NAME = String(process.env.TEST_DB_NAME || 'u781826529_chipakk').trim();

if (!ALLOWED_LOCAL_HOSTS.has(TEST_DB_HOST.toLowerCase())) {
  console.error(`[ABORT] Refusing to run disposable DB test against non-local host: '${TEST_DB_HOST}'.`);
  process.exit(1);
}

// Pin DB_* env vars BEFORE server/config/env.js runs so dotenv (override=false) never reads production .env
process.env.DB_HOST = TEST_DB_HOST;
process.env.DB_PORT = String(TEST_DB_PORT);
process.env.DB_USER = TEST_DB_USER;
process.env.DB_PASSWORD = TEST_DB_PASSWORD;
process.env.DB_NAME = TEST_DB_NAME;

const { pool } = require('../server/config/database');
const whatsappService = require('../server/services/whatsappNotificationService');
const whatsappConsentService = require('../server/services/whatsappConsentService');
const magicCheckoutService = require('../server/services/magicCheckoutService');
const customForgeService = require('../server/services/customForgeService');
const orderService = require('../server/services/orderService');
const shiprocketService = require('../server/services/shiprocketService');
const razorpayService = require('../server/services/razorpayService');

let passed = 0;
let failed = 0;

async function asyncCheck(label, fn) {
  try {
    await fn();
    console.log(`[PASS] ${label}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${label}:`, err.message);
    failed++;
    throw err;
  }
}

async function run() {
  console.log('\n===============================================================');
  console.log('🗄️  THE MARSHANS — LIVE DISPOSABLE MARIADB/MYSQL VERIFICATION');
  console.log(`   Target: ${TEST_DB_USER}@${TEST_DB_HOST}:${TEST_DB_PORT}/${TEST_DB_NAME}`);
  console.log('===============================================================\n');

  const origEnv = { ...process.env };
  const origFetch = global.fetch;
  const origCreateRzp = razorpayService.createRazorpayOrder;
  const origFetchRzp = razorpayService.fetchRazorpayOrder;
  const origVerifySig = razorpayService.verifyPaymentSignature;

  let directConn = null;

  try {
    // 1. Verify actual live MariaDB / MySQL connection
    const [verRows] = await pool.execute('SELECT VERSION() AS version, @@port AS port, @@bind_address AS bind_addr');
    const dbMeta = verRows?.[0];
    console.log(`[INFO] Connected to real DB engine: ${dbMeta.version} on ${dbMeta.bind_addr}:${dbMeta.port}`);
    assert.strictEqual(Number(dbMeta.port), TEST_DB_PORT);

    // Ensure pre-existing production legacy columns exist in fresh disposable DBs
    const [legacyOrderCols] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'courier'"
    );
    if (!legacyOrderCols || legacyOrderCols.length === 0) {
      await pool.execute(
        'ALTER TABLE orders ADD COLUMN courier VARCHAR(120) DEFAULT NULL, ADD COLUMN tracking_no VARCHAR(100) DEFAULT NULL, ADD COLUMN ship_date DATE DEFAULT NULL, ADD COLUMN ship_notes TEXT DEFAULT NULL'
      );
    }
    const [legacyOiCols] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items' AND COLUMN_NAME = 'admin_product_id_snapshot'"
    );
    if (!legacyOiCols || legacyOiCols.length === 0) {
      await pool.execute(
        "ALTER TABLE order_items ADD COLUMN admin_product_id_snapshot VARCHAR(100) DEFAULT NULL, ADD COLUMN production_status VARCHAR(50) NOT NULL DEFAULT 'queued'"
      );
    }
    const [legacyProdCols] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'admin_product_id'"
    );
    if (!legacyProdCols || legacyProdCols.length === 0) {
      await pool.execute('ALTER TABLE products ADD COLUMN admin_product_id VARCHAR(100) DEFAULT NULL');
    }

    // Prepare repeatable synthetic catalog fixtures (zero production data)
    await pool.execute(`INSERT IGNORE INTO stores (id, code, name, domain, currency, active) VALUES (1, 'chipakk', 'CHIPAKK', 'chipakk.shop', 'INR', 1), (2, 'marshans', 'THE MARSHANS', 'themarshans.shop', 'INR', 1)`);
    await pool.execute(`INSERT IGNORE INTO users (id, firebase_uid, email, full_name, phone) VALUES (501, 'uid_hist_501', 'hist_user@example.com', 'Historical User', '9876543210'), (502, 'uid_qa_cust_502', 'qa_cust@example.com', 'QA Buyer', '9876511111')`);
    await pool.execute(`INSERT IGNORE INTO categories (id, store_id, name, slug, active) VALUES (1, 1, 'Stickers', 'stickers', 1)`);
    await pool.execute(`INSERT IGNORE INTO products (id, store_id, category_id, name, sku, price, active) VALUES (10, 1, 1, 'Chipakk Vinyl Sticker', 'CHP-STK-10', 199, 1)`);
    await pool.execute(`INSERT IGNORE INTO product_variants (id, product_id, variant_slug, sku, option_combination, price, active) VALUES (100, 10, 'glossy-3in', 'CHP-STK-10-GL', JSON_OBJECT('material', 'Glossy', 'size', '3in'), 199, 1)`);
    await pool.execute(`INSERT IGNORE INTO inventory (variant_id, stock, reserved_stock) VALUES (100, 500, 0) ON DUPLICATE KEY UPDATE stock = 500, reserved_stock = 0`);
    await pool.execute(`INSERT IGNORE INTO custom_forge_products (id, store_id, slug, name, hero_image_url, active) VALUES (1, 2, 'lady-justice', 'Lady Justice', '/assets/products/custom-forge/name plate front.png', 1)`);
    await pool.execute(`INSERT IGNORE INTO custom_forge_product_variants (id, product_id, variant_sku, size_label, height_mm, price, custom_mode_allowed, active, weight_grams) VALUES (2, 1, 'MRSH-CF-LJ-1FT', '1 foot', 305, 399900, 1, 1, 1000)`);
    await pool.execute(`INSERT IGNORE INTO marshans_products (id, store_id, name, sku, price, active, weight_grams) VALUES (20, 2, 'Lumo Studio Lamp', 'MRSH-LUMO-20', 129900, 1, 500) ON DUPLICATE KEY UPDATE active = 1`);

    // Clean only non-historical synthetic test rows (> 9500 / test phones) for repeat runs
    await pool.execute('DELETE FROM whatsapp_qa_test_logs').catch(() => {});
    await pool.execute('DELETE FROM whatsapp_notification_logs WHERE order_id >= 9500 OR order_id IN (9001, 9002, 9003)').catch(() => {});
    await pool.execute('DELETE FROM whatsapp_consent_events').catch(() => {});
    await pool.execute('DELETE FROM whatsapp_phone_preferences').catch(() => {});
    await pool.execute('DELETE FROM magic_checkout_sessions');
    await pool.execute('DELETE FROM custom_forge_order_status_history WHERE order_id >= 9500');
    await pool.execute('DELETE FROM custom_forge_order_customizations WHERE order_item_id IN (SELECT id FROM custom_forge_order_items WHERE order_id >= 9500)');
    await pool.execute('DELETE FROM custom_forge_order_items WHERE order_id >= 9500');
    await pool.execute('DELETE FROM custom_forge_payments WHERE order_id >= 9500');
    await pool.execute('DELETE FROM custom_forge_orders WHERE id >= 9500');
    await pool.execute('DELETE FROM order_status_history WHERE order_id >= 9500');
    await pool.execute('DELETE FROM order_items WHERE order_id >= 9500');
    await pool.execute('DELETE FROM payments WHERE order_id >= 9500');
    await pool.execute('DELETE FROM orders WHERE id >= 9500');

    // Seed repeatable synthetic historical NULL-consent orders (9001..9003) safely
    await pool.execute(
      `INSERT IGNORE INTO orders (id, store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at)
       VALUES
       (9001, 1, 501, 'CHP-HIST-9001', 'Hist One', 'h1@ex.com', '9876543210', '{"phone":"9876543210"}', 'ONLINE', 'paid', 'PROCESSING', 19900, 0, 19900, NULL, NULL, NULL, NULL),
       (9002, 2, 501, 'MRSH-HIST-9002', 'Hist Two', 'h2@ex.com', '9876543210', '{"phone":"9876543210"}', 'ONLINE', 'paid', 'PROCESSING', 129900, 0, 129900, NULL, NULL, NULL, NULL)`
    );
    await pool.execute(
      `INSERT IGNORE INTO custom_forge_orders (id, store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, production_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at)
       VALUES (9003, 2, 501, 'CF-MRSH-HIST-9003', 'Hist Three', 'h3@ex.com', '9876543210', '{"phone":"9876543210"}', 'ONLINE', 'paid', 'order_placed', 399900, 0, 399900, NULL, NULL, NULL, NULL)`
    );
    await pool.execute(
      `INSERT IGNORE INTO payments (order_id, provider, gateway_order_id, gateway_payment_id, amount, currency, status)
       VALUES (9002, 'razorpay', 'order_hist_9002', 'pay_hist_9002', 129900, 'INR', 'captured')`
    );
    await pool.execute(
      `INSERT IGNORE INTO custom_forge_payments (order_id, provider, gateway_order_id, gateway_payment_id, amount, currency, status)
       VALUES (9003, 'razorpay', 'order_hist_9003', 'pay_hist_9003', 399900, 'INR', 'captured')`
    );

    // Configure mocked Shiprocket / Razorpay / Meta (NEVER live sends)
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
    process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '1406196542585589';
    process.env.MARSHANS_WHATSAPP_WABA_ID = '2546993972470762';
    process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'mock_token_real_db_test';
    process.env.MARSHANS_WHATSAPP_APP_SECRET = 'mock_secret_real_db_test';
    process.env.MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'mock_verify_real_db_test';
    process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION = 'v27.0';
    process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED = 'false';
    process.env.MARSHANS_WHATSAPP_TEST_MODE = 'false';
    process.env.MARSHANS_COD_ENABLED = 'true';
    process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED = 'true';
    process.env.MARSHANS_SHIPROCKET_EMAIL = 'qa@themarshans.shop';
    process.env.MARSHANS_SHIPROCKET_PASSWORD = 'mock-sr-password';
    process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
    process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_store2';
    process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'rzp_secret_store2';
    process.env.MARSHANS_GUEST_ORDER_SECRET = 'guest_secret_real_db_test';
    process.env.MARSHANS_HYBRID_CATALOG = 'true';

    shiprocketService.clearCaches();
    magicCheckoutService.clearSchemaCache();
    whatsappConsentService.clearConsentSchemaCache();
    whatsappService.clearWebhookEventCache();

    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'sr_tok_realdb' }) };
      if (u.includes('serviceability')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 200,
            data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Delhivery Air', rate: 80, cod_charges: 40, cod: 1, etd: '28 Dec 2026' }] }
          })
        };
      }
      if (u.includes('/v1/external/orders/create/adhoc')) {
        return { ok: true, status: 200, json: async () => ({ order_id: 7711, shipment_id: 7722 }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const mockedSentPayloads = [];
    whatsappService.setMetaApiTransportForTest(async (payload, cfg) => {
      mockedSentPayloads.push({ payload, graphApiVersion: cfg.graphApiVersion });
      return { statusCode: 200, body: { messages: [{ id: `wamid.realdb_${mockedSentPayloads.length}` }] } };
    });

    let rzpCounter = 1;
    const mockRzpOrders = {};
    razorpayService.createRazorpayOrder = async ({ amountPaise }) => ({
      gateway_order_id: `order_realdb_${Date.now()}_${rzpCounter++}`,
      amount: amountPaise
    });
    razorpayService.fetchRazorpayOrder = async (id) => mockRzpOrders[id];
    razorpayService.verifyPaymentSignature = () => true;

    // -------------------------------------------------------------------------
    // TEST 1: MIGRATION 025 IDEMPOTENT EXECUTION AGAINST REAL MARIADB
    // -------------------------------------------------------------------------
    await asyncCheck('1. Migration 025 executes cleanly twice on actual MariaDB without errors', async () => {
      directConn = await mysql.createConnection({
        host: TEST_DB_HOST,
        port: TEST_DB_PORT,
        user: TEST_DB_USER,
        password: TEST_DB_PASSWORD,
        database: TEST_DB_NAME,
        multipleStatements: true
      });
      const migSql = fs.readFileSync(path.join(__dirname, '../database/migration_025_marshans_whatsapp_consent.sql'), 'utf8');
      await directConn.query(migSql);
      await directConn.query(migSql);

      const [tbls] = await pool.execute("SHOW TABLES LIKE 'whatsapp_%'");
      const names = new Set(tbls.map((r) => Object.values(r)[0]));
      assert.ok(names.has('whatsapp_consent_events'));
      assert.ok(names.has('whatsapp_phone_preferences'));
      assert.ok(names.has('whatsapp_qa_test_logs'));
      assert.ok(names.has('whatsapp_notification_logs'));
    });

    // -------------------------------------------------------------------------
    // TEST 2: HISTORICAL ORDERS RETAIN NULL CONSENT & BLOCK MESSAGING
    // -------------------------------------------------------------------------
    await asyncCheck('2. Historical Store 1 & Store 2 orders retain NULL consent values and strictly block WhatsApp', async () => {
      const [ordRows] = await pool.execute('SELECT id, store_id, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at FROM orders WHERE id IN (9001, 9002) ORDER BY id');
      assert.strictEqual(ordRows.length, 2);
      for (const r of ordRows) {
        assert.strictEqual(r.whatsapp_opt_in, null);
        assert.strictEqual(r.whatsapp_feedback_opt_in, null);
        assert.strictEqual(r.whatsapp_consent_phone, null);
        assert.strictEqual(r.whatsapp_consent_at, null);
      }
      const [cfRows] = await pool.execute('SELECT id, whatsapp_opt_in, whatsapp_consent_at FROM custom_forge_orders WHERE id = 9003');
      assert.strictEqual(cfRows[0].whatsapp_opt_in, null);
      assert.strictEqual(cfRows[0].whatsapp_consent_at, null);

      const histRetailOrder = await orderService.getOrderById(9002, 2);
      const histCfOrder = await customForgeService.getCustomForgeOrderByIdInternal(9003);
      assert.strictEqual(histRetailOrder.whatsapp_opt_in, null);
      assert.strictEqual(histCfOrder.whatsapp_opt_in, null);

      const res1 = await whatsappService.notifyOrderConfirmation({ order: histRetailOrder, orderId: 9002, storeId: 2 });
      const res2 = await whatsappService.notifyOrderConfirmation({ order: histCfOrder, orderId: 9003, storeId: 2, isCustomForge: true });
      assert.strictEqual(res1.status, 'skipped');
      assert.strictEqual(res1.reason, 'CONSENT_NOT_GRANTED');
      assert.strictEqual(res2.status, 'skipped');
      assert.strictEqual(res2.reason, 'CONSENT_NOT_GRANTED');
      assert.strictEqual(mockedSentPayloads.length, 0);
    });

    // -------------------------------------------------------------------------
    // TEST 3: CHIPAKK STORE 1 UNAFFECTED IN REAL DB
    // -------------------------------------------------------------------------
    await asyncCheck('3. Store 1 (CHIPAKK) retail order succeeds in MariaDB with zero WhatsApp consent side effects', async () => {
      const chpOrder = await orderService.createCustomerOrder({
        store_id: 1,
        items: [{ product_id: 10, variant_id: 100, quantity: 1 }],
        payment_method: 'ONLINE',
        shipping_address: { name: 'Chipakk Real', phone: '9876511111', address: '123 Road Street', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }
      }, { uid: 'uid_qa_cust_502', email: 'qa_cust@example.com' });
      assert.ok(chpOrder.id >= 9500 || chpOrder.id > 0);
      assert.strictEqual(chpOrder.whatsapp_opt_in, null);
      const [evRows] = await pool.execute('SELECT COUNT(*) AS cnt FROM whatsapp_consent_events');
      assert.strictEqual(Number(evRows[0].cnt), 0);
    });

    // -------------------------------------------------------------------------
    // TEST 4: STORE 2 DIRECT CHECKOUT (UNCHECKED VS CHECKED) + v27.0 MOCKED DISPATCH
    // -------------------------------------------------------------------------
    await asyncCheck('4. Store 2 Direct COD unchecked succeeds without WhatsApp; checked persists consent & sends v27.0 mocked', async () => {
      // Advance AUTO_INCREMENT safely above 9500 so test rows are clearly separated from 9001..9003
      await pool.execute('ALTER TABLE orders AUTO_INCREMENT = 9501');
      await pool.execute('ALTER TABLE custom_forge_orders AUTO_INCREMENT = 9501');

      const uncheckedCod = await magicCheckoutService.createStore2DirectOrder({
        firebaseUser: { uid: 'uid_qa_cust_502', email: 'qa_cust@example.com' },
        payload: {
          customer_name: 'Unchecked Buyer',
          customer_phone: '9876511112',
          payment_method: 'COD',
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 1, customization: { name: 'QA Name', designation: 'Advocate', material: 'Plastic' } }],
          shipping_address: { name: 'Unchecked Buyer', phone: '9876511112', address_line1: 'Flat 22 Jubilee', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }
        }
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(uncheckedCod.id >= 9500);
      assert.strictEqual(mockedSentPayloads.length, 0);

      // Checked transactional consent ONLY (feedback unchecked)
      const checkedCod = await magicCheckoutService.createStore2DirectOrder({
        firebaseUser: { uid: 'uid_qa_cust_502', email: 'qa_cust@example.com' },
        payload: {
          customer_name: 'Consented Buyer',
          customer_phone: '9876511113',
          payment_method: 'COD',
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 1, customization: { name: 'QA Name', designation: 'Advocate', material: 'Plastic' } }],
          shipping_address: { name: 'Consented Buyer', phone: '9876511113', address_line1: 'Flat 23 Jubilee', city: 'Hyderabad', state: 'Telangana', pincode: '500001' },
          whatsapp_consent: {
            order_updates: true,
            feedback: false,
            wording_version: 'mrsh_wa_tx_v1_2026_12'
          }
        }
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.strictEqual(mockedSentPayloads.length, 1);
      assert.strictEqual(mockedSentPayloads[0].graphApiVersion, 'v27.0');

      const hydrated = await customForgeService.getCustomForgeOrderByIdInternal(checkedCod.id);
      assert.strictEqual(Number(hydrated.whatsapp_opt_in), 1);
      assert.strictEqual(Number(hydrated.whatsapp_feedback_opt_in), 0);
      assert.strictEqual(hydrated.whatsapp_consent_phone, '919876511113');
      assert.strictEqual(hydrated.whatsapp_consent_source, 'store2_direct_cod');

      const [evRows] = await pool.execute('SELECT scope, consent_status FROM whatsapp_consent_events WHERE order_id = ? AND is_custom_forge = 1 ORDER BY id', [checkedCod.id]);
      assert.strictEqual(evRows.length, 2);
      assert.deepStrictEqual(evRows.map((e) => `${e.scope}:${e.consent_status}`), ['order_updates:granted', 'feedback:denied']);
    });

    // -------------------------------------------------------------------------
    // TEST 5: MAGIC CHECKOUT PHONE BINDING + REPLAY IN REAL MARIADB
    // -------------------------------------------------------------------------
    await asyncCheck('5. Magic Checkout persists matching phone consent in MariaDB and blocks phone mismatch & forged notes', async () => {
      const beforeSent = mockedSentPayloads.length;

      // Match case (Prepaid Custom Forge via Magic Checkout)
      const sMatch = await magicCheckoutService.createMagicCheckoutSession({
        firebaseUser: { uid: 'uid_qa_cust_502', email: 'qa_cust@example.com', phoneNumber: '9876511114' },
        payload: {
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 1, customization: { name: 'QA Name', designation: 'Advocate', material: 'Plastic' } }],
          whatsapp_consent: { order_updates: true, feedback: true, phone: '9876511114', wording_version: 'mrsh_wa_tx_v1_2026_12' }
        }
      });
      mockRzpOrders[sMatch.razorpay_order_id] = {
        id: sMatch.razorpay_order_id,
        status: 'paid',
        amount_paid: 407900,
        shipping_fee: 8000,
        cod_fee: 0,
        customer_details: {
          name: 'Magic Real DB',
          email: 'qa_cust@example.com',
          contact: '+91 9876511114',
          shipping_address: { name: 'Magic Real DB', contact: '9876511114', line1: 'Road 4', city: 'Pune', state: 'Maharashtra', zipcode: '411001', country: 'India' }
        }
      };
      const finMatch = await magicCheckoutService.finalizeMagicCheckoutOrder({
        razorpayOrderId: sMatch.razorpay_order_id,
        razorpayPaymentId: 'pay_realdb_match',
        razorpaySignature: 'sig_ok',
        paymentMode: 'ONLINE',
        source: 'frontend_verify'
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.strictEqual(mockedSentPayloads.length, beforeSent + 1);
      const hydratedMagic = await customForgeService.getCustomForgeOrderByIdInternal(finMatch.order_id);
      assert.strictEqual(Number(hydratedMagic.whatsapp_opt_in), 1);
      assert.strictEqual(hydratedMagic.whatsapp_consent_phone, '919876511114');

      // Mismatch case + forged Razorpay notes
      const sMismatch = await magicCheckoutService.createMagicCheckoutSession({
        payload: {
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 1, customization: { name: 'QA Name', designation: 'Advocate', material: 'Plastic' } }],
          whatsapp_consent: { order_updates: true, phone: '9876511115', wording_version: 'mrsh_wa_tx_v1_2026_12' }
        }
      });
      mockRzpOrders[sMismatch.razorpay_order_id] = {
        id: sMismatch.razorpay_order_id,
        status: 'paid',
        amount_paid: 407900,
        shipping_fee: 8000,
        cod_fee: 0,
        notes: { whatsapp_opt_in: 'true' },
        customer_details: {
          name: 'Mismatch Phone',
          email: 'other@example.com',
          contact: '9876511116',
          shipping_address: { name: 'Mismatch Phone', contact: '9876511116', line1: 'Road 5', city: 'Pune', state: 'Maharashtra', zipcode: '411001', country: 'India' }
        }
      };
      const finMismatch = await magicCheckoutService.finalizeMagicCheckoutOrder({
        razorpayOrderId: sMismatch.razorpay_order_id,
        razorpayPaymentId: 'pay_realdb_mismatch',
        razorpaySignature: 'sig_ok',
        paymentMode: 'ONLINE',
        source: 'frontend_verify'
      });
      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(mockedSentPayloads.length, beforeSent + 1);
      const hydratedMismatch = await customForgeService.getCustomForgeOrderByIdInternal(finMismatch.order_id);
      assert.strictEqual(Number(hydratedMismatch.whatsapp_opt_in), 0);
    });

    // -------------------------------------------------------------------------
    // TEST 6: CUSTOM FORGE ORDER + DELAYED STOP / PRE-STOP ORDER LOCK / GUEST OPT-OUT
    // -------------------------------------------------------------------------
    await asyncCheck('6. Real MariaDB enforces STOP withdrawal, stale STOP protection, and HMAC-only guest opt-out', async () => {
      process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED = 'true';
      const phone = '9876511118';

      // T1: Order 1 placed in DB with older timestamp (10 seconds ago)
      const ord1 = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 1, customization: { name: 'QA Stop User', designation: 'Advocate', material: 'Plastic' } }],
        customer_name: 'DB Stop User',
        customer_phone: phone,
        shipping_address: { name: 'DB Stop User', phone, address: '18 Test Blvd', address_line1: '18 Test Blvd', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' },
        whatsapp_consent: { order_updates: true, feedback: true, wording_version: 'mrsh_wa_tx_v1_2026_12' }
      }, { uid: 'uid_qa_cust_502', email: 'qa_cust@example.com' }, 2);
      const t1 = new Date(Date.now() - 20000);
      await pool.execute('UPDATE custom_forge_orders SET whatsapp_consent_at = ? WHERE id = ?', [t1, ord1.id]);
      await pool.execute('UPDATE whatsapp_consent_events SET created_at = ? WHERE order_id = ? AND is_custom_forge = 1', [t1, ord1.id]);
      await pool.execute('UPDATE whatsapp_phone_preferences SET last_event_timestamp = ? WHERE store_id = 2 AND phone_normalized = ?', [t1, `91${phone}`]);

      // T2: STOP arrives via inbound webhook (and duplicate STOP replay is harmless)
      const t2Sec = Math.floor((Date.now() - 10000) / 1000);
      whatsappService.clearWebhookEventCache();
      const stopRes = await whatsappService.handleWebhookEvent({
        payload: {
          object: 'whatsapp_business_account',
          entry: [{
            id: '2546993972470762',
            changes: [{
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '1406196542585589' },
                messages: [{ id: 'wamid.realdb_stop_1', from: `91${phone}`, timestamp: String(t2Sec), type: 'text', text: { body: 'STOP' } }]
              }
            }]
          }]
        }
      });
      assert.strictEqual(stopRes.opt_outs_recorded, 1);

      const dupStop = await whatsappService.handleWebhookEvent({
        payload: {
          object: 'whatsapp_business_account',
          entry: [{
            id: '2546993972470762',
            changes: [{
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '1406196542585589' },
                messages: [{ id: 'wamid.realdb_stop_1', from: `91${phone}`, timestamp: String(t2Sec), type: 'text', text: { body: 'STOP' } }]
              }
            }]
          }]
        }
      });
      assert.strictEqual(dupStop.duplicates_skipped, 1);

      // T3: Newer Order 2 explicitly opts in again AFTER STOP
      const ord2 = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 1, customization: { name: 'QA Stop User', designation: 'Advocate', material: 'Plastic' } }],
        customer_name: 'DB Stop User',
        customer_phone: phone,
        shipping_address: { name: 'DB Stop User', phone, address: '18 Test Blvd', address_line1: '18 Test Blvd', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' },
        whatsapp_consent: { order_updates: true, feedback: true, wording_version: 'mrsh_wa_tx_v1_2026_12' }
      }, { uid: 'uid_qa_cust_502', email: 'qa_cust@example.com' }, 2);

      // Delayed STOP from T2 must NOT affect Order 2 shipping update
      const staleRes = await whatsappConsentService.recordOptOut({
        phone,
        source: 'whatsapp_inbound_stop',
        inboundMessageId: 'wamid.realdb_delayed_t2',
        eventTimestamp: new Date(t2Sec * 1000)
      });
      assert.strictEqual(staleRes.outcome, 'ignored_stale_replay');

      // Order 1 stays permanently withdrawn even though Order 2 opted back in!
      const oldOrdBlocked = await whatsappService.notifyShippingUpdate({ order: await customForgeService.getCustomForgeOrderByIdInternal(ord1.id), orderId: ord1.id, storeId: 2, isCustomForge: true });
      assert.strictEqual(oldOrdBlocked.reason, 'CUSTOMER_OPTED_OUT');

      // Order 2 still works with genuine persisted AWB before delivery & feedback scheduling
      await pool.execute("UPDATE custom_forge_orders SET production_status = 'shipped', awb_code = 'SRCF900201' WHERE id = ?", [ord2.id]);
      const hydratedOrd2 = await customForgeService.getCustomForgeOrderByIdInternal(ord2.id);
      const newOrdOk = await whatsappService.notifyShippingUpdate({
        order: hydratedOrd2,
        orderId: ord2.id,
        storeId: 2,
        isCustomForge: true
      });
      assert.strictEqual(newOrdOk.status, 'queued');

      // Schedule feedback on Order 2 & verify another delayed STOP from T2 does NOT cancel it
      await pool.execute("UPDATE custom_forge_orders SET production_status = 'delivered' WHERE id = ?", [ord2.id]);
      const delivOrd2 = await customForgeService.getCustomForgeOrderByIdInternal(ord2.id);
      await whatsappService.notifyOrderDelivered({ order: delivOrd2, orderId: ord2.id, storeId: 2, isCustomForge: true, deliveryDate: new Date() });
      const [schedCheck1] = await pool.execute("SELECT status FROM whatsapp_notification_logs WHERE order_id = ? AND is_custom_forge = 1 AND event_type = 'customer_feedback'", [ord2.id]);
      assert.strictEqual(schedCheck1[0].status, 'scheduled');

      const staleRes2 = await whatsappConsentService.recordOptOut({
        phone,
        source: 'whatsapp_inbound_stop',
        inboundMessageId: 'wamid.realdb_delayed_t2_2',
        eventTimestamp: new Date(t2Sec * 1000)
      });
      assert.strictEqual(staleRes2.outcome, 'ignored_stale_replay');
      const [schedCheck2] = await pool.execute("SELECT status FROM whatsapp_notification_logs WHERE order_id = ? AND is_custom_forge = 1 AND event_type = 'customer_feedback'", [ord2.id]);
      assert.strictEqual(schedCheck2[0].status, 'scheduled');

      let blockedNoTok = false;
      try {
        await magicCheckoutService.optOutStore2GuestOrder({ orderNumber: ord2.order_number });
      } catch (e) {
        blockedNoTok = e.statusCode === 403;
      }
      assert.strictEqual(blockedNoTok, true);

      const tok = magicCheckoutService.signGuestOrderToken({ orderId: ord2.id, orderNumber: ord2.order_number, isCustomForge: true });
      const guestOut = await magicCheckoutService.optOutStore2GuestOrder({ orderNumber: ord2.order_number, guestOrderToken: tok });
      assert.strictEqual(guestOut.opted_out, true);
      const afterGuestOut = await whatsappService.notifyOutForDelivery({ order: ord2, orderId: ord2.id, storeId: 2, isCustomForge: true });
      assert.strictEqual(afterGuestOut.reason, 'CUSTOMER_OPTED_OUT');
    });

    // -------------------------------------------------------------------------
    // TEST 7: DEDICATED QA TABLE, WEBHOOK STATUS TRACKING & RETENTION PURGE
    // -------------------------------------------------------------------------
    await asyncCheck('7. Real MariaDB QA table logs synthetic test, receives webhook updates, and retention purge deletes only expired rows', async () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'false';
      process.env.MARSHANS_WHATSAPP_TEST_MODE = 'true';
      process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST = '9876511199';

      const [notifCountBefore] = await pool.execute('SELECT COUNT(*) AS cnt FROM whatsapp_notification_logs');
      const qaRes = await whatsappService.dispatchInternalQaTestMessage({
        recipientPhone: '9876511199',
        eventType: 'order_confirmation',
        actorUid: 'admin_qa_realdb',
        actorEmail: 'qa@themarshans.shop'
      });
      assert.strictEqual(qaRes.ok, true);
      assert.strictEqual(qaRes.data.graph_api_version, 'v27.0');

      const [notifCountAfter] = await pool.execute('SELECT COUNT(*) AS cnt FROM whatsapp_notification_logs');
      assert.strictEqual(Number(notifCountAfter[0].cnt), Number(notifCountBefore[0].cnt));

      // Meta status webhook updates whatsapp_qa_test_logs row cleanly
      whatsappService.clearWebhookEventCache();
      const whRes = await whatsappService.handleWebhookEvent({
        payload: {
          object: 'whatsapp_business_account',
          entry: [{
            id: '2546993972470762',
            changes: [{
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '1406196542585589' },
                statuses: [
                  { id: qaRes.data.meta_message_id, status: 'sent', timestamp: String(Math.floor(Date.now() / 1000)) },
                  { id: qaRes.data.meta_message_id, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000) + 1) },
                  { id: qaRes.data.meta_message_id, status: 'read', timestamp: String(Math.floor(Date.now() / 1000) + 2) }
                ]
              }
            }]
          }]
        }
      });
      assert.strictEqual(whRes.statuses_updated, 3);
      const [qaDb] = await pool.execute('SELECT status, sent_at FROM whatsapp_qa_test_logs WHERE meta_message_id = ?', [qaRes.data.meta_message_id]);
      assert.strictEqual(qaDb[0].status, 'read');
      assert.ok(qaDb[0].sent_at);

      // Retention purge in real DB deletes expired rows only
      await pool.execute(
        `INSERT INTO whatsapp_consent_events (store_id, phone_normalized, scope, consent_status, consent_source, retention_expires_at)
         VALUES (2, '919876500099', 'order_updates', 'denied', 'store2_direct_prepaid', DATE_SUB(NOW(), INTERVAL 2 DAY))`
      );
      const [cntBefore] = await pool.execute('SELECT COUNT(*) AS cnt FROM whatsapp_consent_events');
      const purgeRes = await whatsappConsentService.purgeExpiredConsentRecords({ batchLimit: 100 });
      assert.strictEqual(purgeRes.deleted, 1);
      const [cntAfter] = await pool.execute('SELECT COUNT(*) AS cnt FROM whatsapp_consent_events');
      assert.strictEqual(Number(cntAfter[0].cnt), Number(cntBefore[0].cnt) - 1);
    });
  } finally {
    whatsappService.setMetaApiTransportForTest(null);
    whatsappConsentService.stopConsentRetentionWorker();
    global.fetch = origFetch;
    razorpayService.createRazorpayOrder = origCreateRzp;
    razorpayService.fetchRazorpayOrder = origFetchRzp;
    razorpayService.verifyPaymentSignature = origVerifySig;
    if (directConn) await directConn.end().catch(() => {});
    await pool.end().catch(() => {});
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  }

  console.log('\n===============================================================');
  console.log(`TOTAL REAL DB CHECKS: ${passed + failed}`);
  console.log(`PASSED:               ${passed}`);
  console.log(`FAILED:               ${failed}`);
  console.log('===============================================================');
  if (failed > 0) process.exit(1);
  console.log('✅ ALL LIVE DISPOSABLE MARIADB/MYSQL CHECKS PASSED!');
}

run().catch((err) => {
  console.error('❌ Live DB verification failed:', err);
  process.exit(1);
});
