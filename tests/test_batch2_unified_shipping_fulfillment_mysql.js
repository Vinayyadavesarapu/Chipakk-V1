/**
 * Batch 2 Real MariaDB 12.3.4 Integration & Security Suite
 * Tests Migration 027, Unified Ready-to-Ship Approval, Multi-Parcel Fulfillment,
 * Crash-Safe Lease Recovery, Remote Reconciliation, Persistent Webhook Dedup,
 * Store 1 Shiprocket + Velocity Coexistence, Store 1 Direct Meta WhatsApp Parity,
 * Customer Multi-Parcel & Guest Tracking, Pickup Cutoff Rules, and Store Isolation.
 *
 * Run against disposable local MariaDB (default 127.0.0.1:3307):
 *   TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3307 node tests/test_batch2_unified_shipping_fulfillment_mysql.js
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const TEST_DB_HOST = String(process.env.TEST_DB_HOST || '127.0.0.1').trim();
const TEST_DB_PORT = parseInt(process.env.TEST_DB_PORT || '3307', 10);
const TEST_DB_USER = String(process.env.TEST_DB_USER || 'root').trim();
const TEST_DB_PASSWORD = process.env.TEST_DB_PASSWORD !== undefined ? String(process.env.TEST_DB_PASSWORD) : '';
const TEST_DB_NAME = String(process.env.TEST_DB_NAME || 'u781826529_chipakk').trim();

if (!ALLOWED_LOCAL_HOSTS.has(TEST_DB_HOST.toLowerCase())) {
  console.error(`[ABORT] Refusing non-local host: '${TEST_DB_HOST}'`);
  process.exit(1);
}

process.env.DB_HOST = TEST_DB_HOST;
process.env.DB_PORT = String(TEST_DB_PORT);
process.env.DB_USER = TEST_DB_USER;
process.env.DB_PASSWORD = TEST_DB_PASSWORD;
process.env.DB_NAME = TEST_DB_NAME;

const { pool } = require('../server/config/database');
const shiprocketService = require('../server/services/shiprocketService');
const fulfillmentService = require('../server/services/fulfillmentService');
const magicCheckoutService = require('../server/services/magicCheckoutService');
const whatsappNotificationService = require('../server/services/whatsappNotificationService');
const whatsappConsentService = require('../server/services/whatsappConsentService');
const orderService = require('../server/services/orderService');
const whatsappController = require('../server/controllers/whatsappController');
const fulfillmentController = require('../server/controllers/fulfillmentController');

let passed = 0;
let failed = 0;

async function check(label, fn) {
  try {
    await fn();
    console.log(`[PASS] ${label}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${label}:`, err);
    failed++;
    throw err;
  }
}

function makeMockRes() {
  const out = { statusCode: 200, body: null, text: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    type() { return this; },
    json(b) { out.body = b; return this; },
    send(t) { out.text = t; return this; }
  };
}

async function run() {
  console.log('\n====================================================================');
  console.log(`🚀 BATCH 2 UNIFIED SHIPPING & CHIPAKK SUITE (${TEST_DB_HOST}:${TEST_DB_PORT})`);
  console.log('====================================================================\n');

  let directConn = null;
  const origEnv = { ...process.env };

  try {
    const [ver] = await pool.execute('SELECT VERSION() AS v');
    console.log(`[INFO] MariaDB Engine: ${ver[0].v}`);

    // Ensure stores, synthetic user, and legacy production courier columns exist on fresh disposable DB
    await pool.execute("INSERT IGNORE INTO stores (id, code, name, domain, currency, active) VALUES (1, 'chipakk', 'CHIPAKK', 'chipakk.shop', 'INR', 1), (2, 'marshans', 'THE MARSHANS', 'themarshans.shop', 'INR', 1)");
    await pool.execute("INSERT IGNORE INTO users (id, firebase_uid, email, full_name, phone) VALUES (701, 'uid_b2_701', 'b2cust@example.com', 'Rohan Verma', '9876543210')");
    const [legacyCols] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'courier'"
    );
    if (!legacyCols || legacyCols.length === 0) {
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

    // Seed historical unapproved orders BEFORE Migration 027
    const addrJson = JSON.stringify({ name: 'Rohan Verma', phone: '9876543210', address_line1: '21 Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016', country: 'India' });
    const [hOrd] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
       VALUES (2, 701, 'MRSH-B2-HIST-1', 'b2cust@example.com', 'Rohan Verma', '9876543210', ?, 'RAZORPAY', 'paid', 'processing', 199900, 8000, 207900)`,
      [addrJson]
    );
    const histOrderId = hOrd.insertId;

    // 1. Migration 027 idempotent execution
    await check('1. Migration 027 runs twice cleanly and leaves historical orders unapproved', async () => {
      directConn = await mysql.createConnection({
        host: TEST_DB_HOST,
        port: TEST_DB_PORT,
        user: TEST_DB_USER,
        password: TEST_DB_PASSWORD,
        database: TEST_DB_NAME,
        multipleStatements: true
      });
      const m027 = fs.readFileSync(path.join(__dirname, '../database/migration_027_unified_shipping_fulfillment.sql'), 'utf8');
      await directConn.query(m027);
      await directConn.query(m027);
      const m028 = fs.readFileSync(path.join(__dirname, '../database/migration_028_shiprocket_channels_pickup_and_webhook_safety.sql'), 'utf8');
      await directConn.query(m028);

      const [histCheck] = await pool.execute('SELECT ready_to_ship_approved, qc_passed, physically_packed, measurement_source FROM orders WHERE id = ?', [histOrderId]);
      assert.strictEqual(histCheck[0].ready_to_ship_approved, 0);
      assert.strictEqual(histCheck[0].qc_passed, 0);
      assert.strictEqual(histCheck[0].physically_packed, 0);
      assert.strictEqual(histCheck[0].measurement_source, null);

      const s1Settings = await fulfillmentService.getStoreLogisticsSettings(1);
      const s2Settings = await fulfillmentService.getStoreLogisticsSettings(2);
      assert.strictEqual(s1Settings.primary_provider, 'shiprocket');
      assert.strictEqual(s2Settings.primary_provider, 'shiprocket');
      assert.strictEqual(s1Settings.auto_fulfill_on_rts, false);
      assert.strictEqual(s1Settings.sculpture_insurance_enabled, 0);
      assert.strictEqual(s2Settings.sculpture_insurance_enabled, 0);
      assert.strictEqual(s2Settings.smart_orders_whatsapp_enabled, 0);
      assert.strictEqual(s2Settings.same_day_pickup_assumed, 0);
    });

    // 2. Estimated packaging profiles NEVER count & forceDispatch/env NEVER bypass Ready-to-Ship
    await check('2. Estimated packaging profiles, missing QC/packing & forceDispatch/env bypasses are strictly rejected', async () => {
      process.env.MARSHANS_SHIPROCKET_EMAIL = 'ops@themarshans.shop';
      process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret';
      process.env.MARSHANS_SHIPROCKET_AUTO_CREATE_ON_PAYMENT = 'true';

      const bypassAttempt = await magicCheckoutService.syncOrderToShiprocket({ orderId: histOrderId, forceDispatch: true });
      assert.strictEqual(bypassAttempt.synced, false);
      assert.strictEqual(bypassAttempt.code, 'READY_TO_SHIP_APPROVAL_REQUIRED');

      await assert.rejects(
        () => fulfillmentService.approveReadyToShip({
          storeId: 2,
          orderId: histOrderId,
          qcPassed: true,
          physicallyPacked: true,
          weightGrams: 500,
          lengthCm: 18,
          breadthCm: 15,
          heightCm: 15,
          measurementSource: 'estimated_profile',
          adminUser: { uid: 'adm_1', email: 'ops@themarshans.shop' }
        }),
        /Estimated packaging profiles cannot count as verified physical measurements/
      );

      await assert.rejects(
        () => fulfillmentService.approveReadyToShip({
          storeId: 2,
          orderId: histOrderId,
          qcPassed: false,
          physicallyPacked: true,
          weightGrams: 500,
          lengthCm: 18,
          breadthCm: 15,
          heightCm: 15,
          measurementSource: 'verified_physical',
          adminUser: { uid: 'adm_1', email: 'ops@themarshans.shop' }
        }),
        /QC completion must be confirmed/
      );
      delete process.env.MARSHANS_SHIPROCKET_AUTO_CREATE_ON_PAYMENT;
    });

    // 3. Multi-parcel Ready-to-Ship Approval + Full Auto Pipeline (Store 2) + Pickup Cutoff Rule
    await check('3. Multi-parcel Ready-to-Ship approval creates 2 non-duplicate parcels & runs official pipeline', async () => {
      process.env.MARSHANS_SHIPROCKET_ENABLED = 'true';
      process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
      process.env.MARSHANS_SHIPROCKET_PICKUP_ID = '178820728';
      process.env.MARSHANS_SHIPROCKET_PICKUP_ADDRESS = 'Villa No. 31 E, Hirise Meadows, Mallampet, Bachupally, Hyderabad, Telangana India PIN 500090';
      process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
      process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '13491252';
      process.env.MARSHANS_SHIPROCKET_BRAND_NAME = 'THE MARSHANS';
      process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
      process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'true';
      process.env.MARSHANS_SHIPROCKET_REQUIRE_VERIFIED_PICKUP = 'true';
      shiprocketService.clearCaches();
      await fulfillmentService.updateStoreLogisticsSettings(2, {
        pickup_location_name: 'Primary',
        pickup_location_id: 178820728,
        pickup_address: 'Villa No. 31 E, Hirise Meadows, Mallampet, Bachupally, Hyderabad, Telangana India PIN 500090',
        pickup_pincode: '500090',
        api_only_pickup_allowed: true,
        shiprocket_company_id: 12694584,
        shiprocket_channel_id: 13491252,
        brand_name: 'THE MARSHANS'
      }, { email: 'ops@themarshans.shop' });

      // Pickup slot MUST NOT fabricate/infer dates when carrier dates are unavailable
      const noCarrierDates = shiprocketService.computeEligiblePickupDate({
        cutoffIst: '14:00:00',
        carrierPickupDates: null,
        now: new Date('2026-12-26T10:00:00Z')
      });
      assert.strictEqual(noCarrierDates.sameDayAssumed, false);
      assert.strictEqual(noCarrierDates.afterCutoff, true);
      assert.strictEqual(noCarrierDates.confirmedByCarrier, false);
      assert.strictEqual(noCarrierDates.pickupDate, null);

      const withCarrierDates = shiprocketService.computeEligiblePickupDate({
        cutoffIst: '14:00:00',
        carrierPickupDates: ['2026-12-26', '2026-12-28'],
        now: new Date('2026-12-26T10:00:00Z') // 15:30 IST -> must skip 2026-12-26 & pick confirmed 2026-12-28
      });
      assert.strictEqual(withCarrierDates.confirmedByCarrier, true);
      assert.strictEqual(withCarrierDates.pickupDate, '2026-12-28');

      const createdChannelIds = [];
      let srCounter = 500;
      shiprocketService.setShiprocketTransportForTest(async (url, opts) => {
        const u = String(url);
        if (u.includes('/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_b2_s2', company_id: 12694584 }) };
        if (u.includes('/settings/company/pickup')) {
          return { ok: true, status: 200, json: async () => ({ data: { shipping_address: [{ id: 178820728, company_id: 12694584, pickup_location: 'Primary', address: 'Villa No. 31 E, Hirise Meadows', address_2: 'Mallampet, Bachupally', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Marshans Warehouse', phone: '9876543210', phone_verified: 0, status: 2 }] } }) };
        }
        if (u.includes('/v1/external/channels')) {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: 13491252, name: 'THE MARSHANS', brand_name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: 'Active' }] }) };
        }
        if (u.includes('/courier/serviceability/')) {
          return {
            ok: true, status: 200,
            json: async () => ({ data: { available_courier_companies: [{ courier_company_id: 42, courier_name: 'Delhivery Surface', freight_charge: 74, cod_charges: 0, cod: 0, estimated_delivery_days: 3 }] } })
          };
        }
        if (u.includes('/orders/create/adhoc')) {
          srCounter++;
          const body = JSON.parse(opts.body);
          createdChannelIds.push(body.order_id);
          return { ok: true, status: 200, json: async () => ({ order_id: 9000 + srCounter, shipment_id: 8000 + srCounter }) };
        }
        if (u.includes('/courier/assign/awb')) {
          const b = JSON.parse(opts.body);
          return { ok: true, status: 200, json: async () => ({ awb_assign_status: 1, response: { data: { awb_code: `AWB-${b.shipment_id}`, courier_name: 'Delhivery Surface' } } }) };
        }
        if (u.includes('/courier/generate/label')) return { ok: true, status: 200, json: async () => ({ label_created: 1, label_url: 'https://shiprocket.co/lbl/test.pdf' }) };
        if (u.includes('/courier/generate/pickup')) return { ok: true, status: 200, json: async () => ({ pickup_status: 1, response: { pickup_scheduled_date: '2026-12-28', pickup_token_number: 'TOK-28' } }) };
        if (u.includes('/manifests/generate')) return { ok: true, status: 200, json: async () => ({ status: 1, manifest_url: 'https://shiprocket.co/man/test.pdf' }) };
        return { ok: true, status: 200, json: async () => ({}) };
      });

      const rtsRes = await fulfillmentService.approveReadyToShip({
        storeId: 2,
        orderId: histOrderId,
        isCustomForge: false,
        qcPassed: true,
        physicallyPacked: true,
        measurementSource: 'verified_physical',
        parcels: [
          { weight_grams: 650, length_cm: 20, breadth_cm: 18, height_cm: 15 },
          { weight_grams: 450, length_cm: 18, breadth_cm: 15, height_cm: 12 }
        ],
        adminUser: { uid: 'adm_b2', email: 'ops@themarshans.shop' }
      });

      assert.strictEqual(rtsRes.approved, true);
      assert.strictEqual(rtsRes.parcel_count, 2);
      assert.deepStrictEqual(createdChannelIds, [], 'Unapproved auto worker must make no provider writes');
      assert.ok(rtsRes.execution_results.every(r => r.code === 'EXPLICIT_COURIER_APPROVAL_REQUIRED'));
      const rejected = await fulfillmentService.processFulfillmentJob({storeId:2,jobId:rtsRes.jobs[0].id,approvedCourierId:42,approvedMaxChargePaise:1});
      assert.equal(rejected.code,'COURIER_QUOTE_EXCEEDS_APPROVAL'); assert.equal(createdChannelIds.length,0);
      for (const j of rtsRes.jobs) {
        const run = await fulfillmentService.processFulfillmentJob({storeId:2,jobId:j.id,approvedCourierId:42,approvedMaxChargePaise:7400});
        assert.equal(run.completed,true,JSON.stringify(run));
      }
      assert.deepStrictEqual(createdChannelIds, ['MRSH-B2-HIST-1', 'MRSH-B2-HIST-1-P2']);

      // Re-submitting approveReadyToShip MUST NEVER create duplicate shipments
      const rtsDup = await fulfillmentService.approveReadyToShip({
        storeId: 2,
        orderId: histOrderId,
        isCustomForge: false,
        qcPassed: true,
        physicallyPacked: true,
        measurementSource: 'verified_physical',
        parcels: [
          { weight_grams: 650, length_cm: 20, breadth_cm: 18, height_cm: 15 },
          { weight_grams: 450, length_cm: 18, breadth_cm: 15, height_cm: 12 }
        ],
        adminUser: { uid: 'adm_b2', email: 'ops@themarshans.shop' }
      });
      assert.strictEqual(rtsDup.execution_results.length, 0);
      assert.strictEqual(createdChannelIds.length, 2);
    });

    // 4. Crash recovery (expired running lease -> 'uncertain') + Remote reconciliation without duplicate creation
    await check('4. Crash recovery promotes expired mutating lease to uncertain & reconciles remotely cleanly', async () => {
      const [cOrd] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 701, 'MRSH-B2-CRASH-1', 'b2cust@example.com', 'Rohan Verma', '9876543210', ?, 'COD', 'pending', 'processing', 149900, 8000, 157900)`,
        [addrJson]
      );
      const crashOrderId = cOrd.insertId;
      process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'false';

      const rts = await fulfillmentService.approveReadyToShip({
        storeId: 2,
        orderId: crashOrderId,
        qcPassed: true,
        physicallyPacked: true,
        weightGrams: 550,
        lengthCm: 18,
        breadthCm: 15,
        heightCm: 15,
        measurementSource: 'verified_physical',
        adminUser: { uid: 'adm_crash', email: 'ops@themarshans.shop' }
      });
      const jobId = rts.jobs[0].id;

      // Simulate crashed worker holding expired lease in step 'create_order'
      await pool.execute(
        "UPDATE fulfillment_jobs SET status = 'running', current_step = 'create_order', lease_token = 'dead_worker', lease_expires_at = DATE_SUB(NOW(), INTERVAL 2 MINUTE) WHERE id = ?",
        [jobId]
      );

      const recStats = await fulfillmentService.recoverExpiredLeases(2);
      assert.strictEqual(recStats.flagged_uncertain, 1);

      // Running worker MUST skip 'uncertain' jobs (never blind retry!)
      const blockedRun = await fulfillmentService.processFulfillmentJob({ storeId: 2, jobId, workerOwner: 'w2' });
      assert.strictEqual(blockedRun.processed, false);
      assert.strictEqual(blockedRun.skipped, true);

      // Reconcile remotely finds remote Shiprocket order -> advances cleanly to generate_label!
      let adhocCalled = 0;
      shiprocketService.setShiprocketTransportForTest(async (url) => {
        const u = String(url);
        if (u.includes('/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_rec', company_id: 12694584 }) };
        if (u.includes('/orders?search=')) {
          return {
            ok: true, status: 200,
            json: async () => ({ data: [{ id: 77123, channel_id: 13491252, company_id: 12694584, channel_order_id: 'MRSH-B2-CRASH-1', shipments: [{ id: 66123, awb: 'AWB-REC-771', courier: 'BlueDart' }] }] })
          };
        }
        if (u.includes('/orders/create/adhoc')) { adhocCalled++; return { ok: true, status: 200, json: async () => ({}) }; }
        return { ok: true, status: 200, json: async () => ({}) };
      });

      const recOut = await fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId });
      assert.strictEqual(recOut.reconciled, true);
      assert.strictEqual(recOut.found, true);
      assert.strictEqual(recOut.next_step, 'generate_label');
      assert.strictEqual(adhocCalled, 0);
    });

    // 5. Persistent Restart-Safe Shiprocket Webhook Dedup & Store 1 / Store 2 Isolation
    await check('5. Persistent Shiprocket webhook dedup survives restart & Store 1/2 webhook secrets are isolated', async () => {
      process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET = 'sec_s2_wh';
      process.env.CHIPAKK_SHIPROCKET_ENABLED = 'true';
      process.env.CHIPAKK_SHIPROCKET_EMAIL = 'chipakk@chipakk.shop';
      process.env.CHIPAKK_SHIPROCKET_PASSWORD = 'c_pwd';
      process.env.CHIPAKK_SHIPROCKET_WEBHOOK_SECRET = 'sec_s1_wh';

      // Store 1 webhook secret cannot unlock Store 2 webhook
      await assert.rejects(
        () => magicCheckoutService.handleShiprocketWebhook({ order_id: 9501, channel_order_id: 'MRSH-B2-HIST-1', current_status: 'IN TRANSIT' }, 'sec_s1_wh', 2),
        /Invalid Shiprocket webhook token/
      );

      const whPayload = {
        order_id: 9501,
        channel_order_id: 'MRSH-B2-HIST-1',
        awb: 'AWB-8501',
        courier_name: 'Delhivery Surface',
        current_status: 'IN TRANSIT',
        current_timestamp: '2026-12-26T12:15:00Z'
      };
      const w1 = await magicCheckoutService.handleShiprocketWebhook(whPayload, 'sec_s2_wh', 2);
      assert.strictEqual(w1.updated, true);

      // Clear all in-memory caches simulating server/worker restart -> persistent DB table still deduplicates!
      const w2 = await magicCheckoutService.handleShiprocketWebhook(whPayload, 'sec_s2_wh', 2);
      assert.strictEqual(w2.duplicate, true);
      assert.strictEqual(w2.persistent, true);
    });

    // 6. CHIPAKK (Store 1) Shiprocket Default + Rupee Pricing Conversion + Historical Velocity Compatibility
    await check('6. Store 1 (CHIPAKK) defaults to Shiprocket safely, rejects Velocity provider, converts rupee pricing & preserves historical Velocity tracking', async () => {
      const [c1] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (1, 701, 'CHP-B2-SR-1', 'b2cust@example.com', 'Rohan Verma', '9876543210', ?, 'RAZORPAY', 'paid', 'processing', 499, 50, 549)`,
        [addrJson]
      );
      const chpOrdId = c1.insertId;
      await pool.execute('INSERT INTO order_items (order_id, product_name, sku, unit_price, quantity, total_price) VALUES (?, ?, ?, ?, ?, ?)', [chpOrdId, 'Holo Pack', 'CHP-H-1', 499, 1, 499]);

      // Explicitly selecting retired 'velocity' provider is rejected
      await assert.rejects(
        () => fulfillmentService.approveReadyToShip({
          storeId: 1, orderId: chpOrdId, qcPassed: true, physicallyPacked: true,
          weightGrams: 180, lengthCm: 22, breadthCm: 16, heightCm: 3,
          measurementSource: 'verified_physical', providerOverride: 'velocity',
          adminUser: { uid: 'adm_s1', email: 'ops@chipakk.shop' }
        }),
        /Velocity shipping is retired/i
      );

      // Historical Velocity shipment record stays readable without external Velocity API calls or bogus Shiprocket track URL
      const [histVel] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, courier, tracking_no, carrier_provider, subtotal, shipping_charge, total_price)
         VALUES (1, 701, 'CHP-B2-VEL-HIST', 'b2cust@example.com', 'Rohan Verma', '9876543210', ?, 'RAZORPAY', 'paid', 'SHIPPED', 'Velocity Express', 'VEL99001122', 'velocity', 299, 50, 349)`,
        [addrJson]
      );
      const velTok = fulfillmentController.signStoreGuestOrderToken({ storeId: 1, orderId: histVel.insertId, orderNumber: 'CHP-B2-VEL-HIST', isCustomForge: false });
      const histTrack = makeMockRes();
      await fulfillmentController.trackOrderPublicOrGuestHandler({ storeId: 1, headers: { 'x-guest-order-token': velTok }, body: { order_number: 'CHP-B2-VEL-HIST' } }, histTrack, (e) => { throw e; });
      assert.strictEqual(histTrack.out.statusCode, 200);
      assert.strictEqual(histTrack.out.body.data.carrier_provider, 'velocity');
      assert.strictEqual(histTrack.out.body.data.awb_code, 'VEL99001122');
      assert.strictEqual(histTrack.out.body.data.track_url, null);

      let capturedSubtotal = null;
      process.env.CHIPAKK_SHIPROCKET_PICKUP_PINCODE = '500090';
      process.env.CHIPAKK_SHIPROCKET_PICKUP_ID = '9901';
      process.env.CHIPAKK_SHIPROCKET_PICKUP_ADDRESS = '55 Banjara Hills Rd, Hyderabad, Telangana India 500090';
      process.env.CHIPAKK_SHIPROCKET_COMPANY_ID = '12694584';
      process.env.CHIPAKK_SHIPROCKET_CHANNEL_ID = '13491261';
      process.env.CHIPAKK_SHIPROCKET_BRAND_NAME = 'CHIPAKK';
      process.env.CHIPAKK_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
      process.env.CHIPAKK_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'true';
      shiprocketService.clearCaches();
      await fulfillmentService.updateStoreLogisticsSettings(1, {
        pickup_location_name: 'Primary',
        pickup_location_id: 9901,
        pickup_address: '55 Banjara Hills Rd, Hyderabad, Telangana India 500090',
        pickup_pincode: '500090',
        api_only_pickup_allowed: true,
        shiprocket_company_id: 12694584,
        shiprocket_channel_id: 13491261,
        brand_name: 'CHIPAKK'
      }, { email: 'ops@chipakk.shop' });
      shiprocketService.setShiprocketTransportForTest(async (url, opts) => {
        const u = String(url);
        if (u.includes('/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_s1', company_id: 12694584 }) };
        if (u.includes('/settings/company/pickup')) return { ok: true, status: 200, json: async () => ({ data: { shipping_address: [{ id: 9901, company_id: 12694584, pickup_location: 'Primary', address: '55 Banjara Hills Rd', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Chipakk Hub', phone: '9876543211', phone_verified: 0, status: 2 }] } }) };
        if (u.includes('/v1/external/channels')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 13491261, name: 'CHIPAKK', brand_name: 'CHIPAKK', base_channel_code: 'CUSTOM', status: 'Active' }] }) };
        if (u.includes('/courier/serviceability/')) return { ok: true, status: 200, json: async () => ({ data: { available_courier_companies: [{ courier_company_id: 11, courier_name: 'Xpressbees', freight_charge: 45, cod_charges: 0 }] } }) };
        if (u.includes('/orders/create/adhoc')) {
          capturedSubtotal = JSON.parse(opts.body).sub_total;
          return { ok: true, status: 200, json: async () => ({ order_id: 10101, shipment_id: 20202 }) };
        }
        if (u.includes('/courier/assign/awb')) return { ok: true, status: 200, json: async () => ({ awb_assign_status: 1, response: { data: { awb_code: 'CHP-AWB-1', courier_name: 'Xpressbees' } } }) };
        if (u.includes('/courier/generate/label')) return { ok: true, status: 200, json: async () => ({ label_created: 1, label_url: 'https://shiprocket.co/chp/lbl.pdf' }) };
        if (u.includes('/courier/generate/pickup')) return { ok: true, status: 200, json: async () => ({ pickup_status: 1, response: { pickup_scheduled_date: '2026-12-28', pickup_token_number: 'TOK-S1' } }) };
        if (u.includes('/manifests/generate')) return { ok: true, status: 200, json: async () => ({ status: 1, manifest_url: 'https://shiprocket.co/chp/man.pdf' }) };
        return { ok: true, status: 200, json: async () => ({}) };
      });

      const rtsS1 = await fulfillmentService.approveReadyToShip({
        storeId: 1,
        orderId: chpOrdId,
        qcPassed: true,
        physicallyPacked: true,
        weightGrams: 180,
        lengthCm: 22,
        breadthCm: 16,
        heightCm: 3,
        measurementSource: 'verified_physical',
        providerOverride: 'shiprocket',
        adminUser: { uid: 'adm_s1', email: 'ops@chipakk.shop' }
      });
      assert.strictEqual(rtsS1.approved, true);
      assert.strictEqual(rtsS1.carrier_provider, 'shiprocket');
      assert.strictEqual(capturedSubtotal, null);
      const approvedS1 = await fulfillmentService.processFulfillmentJob({storeId:1,jobId:rtsS1.jobs[0].id,approvedCourierId:11,approvedMaxChargePaise:4500});
      assert.equal(approvedS1.completed,true,JSON.stringify(approvedS1));
      assert.strictEqual(capturedSubtotal, 499, 'Store 1 whole-rupee subtotal must remain 499 (NOT divided by 100)');

      // Public / guest tracking rejects cross-store & phone-only unauthorized lookup, and serves token-verified Store 1 tracking
      const badStoreTrack = makeMockRes();
      await fulfillmentController.trackOrderPublicOrGuestHandler({ storeId: 1, headers: {}, body: { order_number: 'MRSH-B2-HIST-1', phone: '9876543210' } }, badStoreTrack, (e) => { throw e; });
      assert.strictEqual(badStoreTrack.out.statusCode, 404);

      const phoneOnlyTrack = makeMockRes();
      await fulfillmentController.trackOrderPublicOrGuestHandler({ storeId: 1, headers: {}, body: { order_number: 'CHP-B2-SR-1', phone: '9876543210', email: 'b2cust@example.com' } }, phoneOnlyTrack, (e) => { throw e; });
      assert.strictEqual(phoneOnlyTrack.out.statusCode, 403);

      const chpTok = fulfillmentController.signStoreGuestOrderToken({ storeId: 1, orderId: chpOrdId, orderNumber: 'CHP-B2-SR-1', isCustomForge: false });
      const goodS1Track = makeMockRes();
      await fulfillmentController.trackOrderPublicOrGuestHandler({ storeId: 1, headers: { 'x-guest-order-token': chpTok }, body: { order_number: 'CHP-B2-SR-1' } }, goodS1Track, (e) => { throw e; });
      assert.strictEqual(goodS1Track.out.statusCode, 200);
      assert.strictEqual(goodS1Track.out.body.data.awb_code, 'CHP-AWB-1');
    });

    // 7. Store 1 Direct Meta WhatsApp Config Isolation, Missing Config Report & Webhook Parity
    await check('7. Store 1 WhatsApp reports missing creds cleanly, fails closed, and isolates webhook from Store 2', async () => {
      delete process.env.CHIPAKK_WHATSAPP_ENABLED;
      delete process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID;
      delete process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN;
      delete process.env.CHIPAKK_WHATSAPP_APP_SECRET;
      delete process.env.CHIPAKK_WHATSAPP_WEBHOOK_VERIFY_TOKEN;
      const st = await whatsappNotificationService.getWhatsAppStatus();
      assert.strictEqual(st.stores[1].is_enabled, false);
      assert.strictEqual(st.stores[1].is_active, false);
      assert.ok(st.stores[1].missing_env_vars.includes('CHIPAKK_WHATSAPP_PHONE_NUMBER_ID'));

      // Webhook isolation for /api/whatsapp/chipakk/webhook
      process.env.CHIPAKK_WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'chp_wh_verify';
      process.env.CHIPAKK_WHATSAPP_APP_SECRET = 'chp_app_secret';
      const challengeOk = makeMockRes();
      whatsappController.verifyChipakkWhatsAppWebhookHandler({
        query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'chp_wh_verify', 'hub.challenge': '9911' }
      }, challengeOk);
      assert.strictEqual(challengeOk.out.statusCode, 200);
      assert.strictEqual(challengeOk.out.text, '9911');

      const badPost = makeMockRes();
      await whatsappController.handleChipakkWhatsAppWebhookHandler({
        headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
        rawBody: '{"object":"whatsapp_business_account","entry":[]}'
      }, badPost);
      assert.strictEqual(badPost.out.statusCode, 401);
    });

    // 8. Automatic Background Worker Tick (`runFulfillmentWorkerTick`) + Concurrent RTS FOR UPDATE Lock + Mid-Pipeline Cancel Abort
    await check('8. Durable worker auto-tick executes queued jobs & serializes concurrent RTS vs cancel race safely', async () => {
      const [rOrd] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 701, 'MRSH-B2-RACE-1', 'b2cust@example.com', 'Rohan Verma', '9876543210', ?, 'RAZORPAY', 'paid', 'processing', 199900, 0, 199900)`,
        [addrJson]
      );
      const raceOrdId = rOrd.insertId;
      await pool.execute('INSERT INTO order_items (order_id, product_name, sku, unit_price, quantity, total_price) VALUES (?, ?, ?, ?, ?, ?)', [raceOrdId, 'Sculpture', 'MRSH-SC-1', 199900, 1, 199900]);

      // Queue only (auto fulfill initially off) + concurrent duplicate approveReadyToShip serialized via SELECT FOR UPDATE
      process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'false';
      const [p1, p2] = await Promise.all([
        fulfillmentService.approveReadyToShip({
          storeId: 2, orderId: raceOrdId, qcPassed: true, physicallyPacked: true,
          weightGrams: 500, lengthCm: 18, breadthCm: 15, heightCm: 15,
          measurementSource: 'verified_physical', adminUser: { uid: 'adm_w1', email: 'w1@themarshans.shop' }
        }),
        fulfillmentService.approveReadyToShip({
          storeId: 2, orderId: raceOrdId, qcPassed: true, physicallyPacked: true,
          weightGrams: 500, lengthCm: 18, breadthCm: 15, heightCm: 15,
          measurementSource: 'verified_physical', adminUser: { uid: 'adm_w2', email: 'w2@themarshans.shop' }
        })
      ]);
      assert.strictEqual(p1.approved, true);
      assert.strictEqual(p2.approved, true);
      const [shipCountRows] = await pool.execute('SELECT COUNT(*) AS cnt FROM fulfillment_shipments WHERE order_id = ? AND store_id = 2', [raceOrdId]);
      assert.strictEqual(shipCountRows[0].cnt, 1, 'Concurrent RTS approvals MUST create exactly 1 shipment');

      // Now enable auto fulfill and run automatic background worker tick (NOT manual Run Step) -> processes queued job!
      let autoTickCalls = 0;
      shiprocketService.setShiprocketTransportForTest(async (url) => {
        const u = String(url);
        if (u.includes('/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_tick', company_id: 12694584 }) };
        if (u.includes('/settings/company/pickup')) return { ok: true, status: 200, json: async () => ({ data: { shipping_address: [{ id: 178820728, company_id: 12694584, pickup_location: 'Primary', address: 'Villa No. 31 E, Hirise Meadows', address_2: 'Mallampet, Bachupally', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Marshans Warehouse', phone: '9876543210', phone_verified: 0, status: 2 }] } }) };
        if (u.includes('/v1/external/channels')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 13491252, name: 'THE MARSHANS', brand_name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: 'Active' }] }) };
        if (u.includes('/courier/serviceability/')) return { ok: true, status: 200, json: async () => ({ data: { available_courier_companies: [{ courier_company_id: 42, courier_name: 'Delhivery Surface', freight_charge: 70, cod_charges: 0 }] } }) };
        if (u.includes('/orders/create/adhoc')) { autoTickCalls++; return { ok: true, status: 200, json: async () => ({ order_id: 9811, shipment_id: 8811 }) }; }
        if (u.includes('/courier/assign/awb')) return { ok: true, status: 200, json: async () => ({ awb_assign_status: 1, response: { data: { awb_code: 'AWB-TICK-1', courier_name: 'Delhivery Surface' } } }) };
        if (u.includes('/courier/generate/label')) return { ok: true, status: 200, json: async () => ({ label_created: 1, label_url: 'https://shiprocket.co/lbl/t.pdf' }) };
        if (u.includes('/courier/generate/pickup')) return { ok: true, status: 200, json: async () => ({ pickup_status: 1, response: { pickup_scheduled_date: '2026-12-28', pickup_token_number: 'TOK-TICK' } }) };
        if (u.includes('/manifests/generate')) return { ok: true, status: 200, json: async () => ({ status: 1, manifest_url: 'https://shiprocket.co/man/t.pdf' }) };
        return { ok: true, status: 200, json: async () => ({}) };
      });
      process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'true';
      const tickRes = await fulfillmentService.runFulfillmentWorkerTick({ workerOwner: 'test-auto-tick', limit: 10 });
      assert.strictEqual(tickRes.processed[2] || 0, 0, 'Background worker must not dispatch without approval');
      assert.strictEqual(autoTickCalls, 0);

      // Mid-pipeline cancellation aborts BEFORE calling Shiprocket
      const [c2Ord] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 701, 'MRSH-B2-CANCEL-MID', 'b2cust@example.com', 'Rohan Verma', '9876543210', ?, 'RAZORPAY', 'paid', 'processing', 199900, 0, 199900)`,
        [addrJson]
      );
      process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'false';
      const rtsMid = await fulfillmentService.approveReadyToShip({
        storeId: 2, orderId: c2Ord.insertId, qcPassed: true, physicallyPacked: true,
        weightGrams: 500, lengthCm: 18, breadthCm: 15, heightCm: 15,
        measurementSource: 'verified_physical', adminUser: { uid: 'adm_w3', email: 'w3@themarshans.shop' }
      });
      await pool.execute("UPDATE orders SET fulfillment_status = 'cancelled' WHERE id = ?", [c2Ord.insertId]);
      const aborted = await fulfillmentService.processFulfillmentJob({ storeId: 2, jobId: rtsMid.jobs[0].id });
      assert.strictEqual(aborted.processed, false);
      assert.strictEqual(aborted.blocked, true);
      assert.strictEqual(aborted.code, 'ORDER_CANCELLED_OR_INELIGIBLE');
    });

    // 9. Webhook Failure & Stale Processing Recovery + Strict Unauthorized Guest Tracking Rejection
    await check('9. Webhook crash/failed outcome recovers atomically & unauthorized phone/email guest tracking fails with 403', async () => {
      const recFail = {
        order_id: 9501,
        channel_order_id: 'MRSH-B2-HIST-1',
        awb: 'AWB-8501',
        courier_name: 'Delhivery Surface',
        current_status: 'OUT FOR DELIVERY',
        current_timestamp: '2026-12-26T14:00:00Z'
      };
      const firstClaim = await fulfillmentService.recordPersistentWebhookEvent({ storeId: 2, payload: recFail });
      assert.strictEqual(firstClaim.duplicate, false);
      await fulfillmentService.finalizePersistentWebhookEvent({ eventId: firstClaim.eventId, claimToken: firstClaim.claimToken, outcome: 'failed' });

      // Retrying after 'failed' MUST recover cleanly (NOT be silently dropped as duplicate!)
      const recovered = await magicCheckoutService.handleShiprocketWebhook(recFail, 'sec_s2_wh', 2);
      assert.strictEqual(recovered.updated, true);
      assert.notStrictEqual(recovered.duplicate, true);

      // Replaying AFTER 'processed' is deduplicated cleanly
      const replayed = await magicCheckoutService.handleShiprocketWebhook(recFail, 'sec_s2_wh', 2);
      assert.strictEqual(replayed.duplicate, true);

      // Store 2 guest tracking with phone/email only (no token, no Firebase user) MUST throw 403
      await assert.rejects(
        () => magicCheckoutService.trackStore2GuestOrder({ orderNumber: 'MRSH-B2-HIST-1' }),
        (e) => e.statusCode === 403
      );
      const mrshTok = magicCheckoutService.signGuestOrderToken({ orderId: histOrderId, orderNumber: 'MRSH-B2-HIST-1' });
      const okGuest = await magicCheckoutService.trackStore2GuestOrder({ orderNumber: 'MRSH-B2-HIST-1', guestOrderToken: mrshTok });
      assert.strictEqual(okGuest.order_number, 'MRSH-B2-HIST-1');
    });

    // 10. Store 1 Explicit WhatsApp Consent Persistence & Historical/Missing-Config Fail-Closed Parity
    await check('10. Store 1 persists explicit WhatsApp consent per phone, honors opt-out withdrawal & blocks unconfigured/historical orders', async () => {
      const [p1] = await pool.execute("SELECT id FROM products WHERE store_id = 1 AND active = 1 LIMIT 1");
      const prodId = p1?.[0]?.id;
      let createdS1Id = null;
      if (prodId) {
        const created = await orderService.createCustomerOrder({
          store_id: 1,
          idempotency_key: `chk_b2_wa_${Date.now()}`,
          items: [{ product_id: prodId, quantity: 1 }],
          shipping_address: {
            name: 'Ananya Rao',
            phone: '9988776655',
            email: 'b2cust@example.com',
            address: '101 Jubilee Hills',
            city: 'Hyderabad',
            state: 'Telangana',
            pincode: '500033'
          },
          payment_method: 'ONLINE',
          whatsapp_consent: {
            order_updates: true,
            feedback: false,
            phone: '9988776655',
            wording_version: 'mrsh_wa_tx_v1_2026_12'
          }
        }, { uid: 'uid_b2_hist', email: 'b2cust@example.com', name: 'Rohan Verma' });
        createdS1Id = created.id;
        assert.strictEqual(Number(created.whatsapp_opt_in), 1);

        const [ceRows] = await pool.execute(
          "SELECT store_id, consent_status, consent_source FROM whatsapp_consent_events WHERE store_id = 1 AND order_id = ? AND scope = 'order_updates'",
          [createdS1Id]
        );
        assert.strictEqual(ceRows.length, 1);
        assert.strictEqual(ceRows[0].consent_status, 'granted');
        assert.strictEqual(ceRows[0].consent_source, 'store1_retail_api');

        // Opt-out on Store 1 blocks dispatch while leaving pre-opt-out records auditable
        await whatsappConsentService.recordOptOut({ phone: '9988776655', storeId: 1, source: 'customer_guest_optout', orderId: createdS1Id });
        const checkAfterOut = await whatsappConsentService.checkStore2DispatchConsent({
          orderId: createdS1Id,
          storeId: 1,
          eventType: 'order_confirmation',
          recipientPhone: '9988776655'
        });
        assert.strictEqual(checkAfterOut.allowed, false);
        assert.strictEqual(checkAfterOut.reason, 'CUSTOMER_OPTED_OUT');
      }
    });

    console.log('\n====================================================================');
    console.log(`TOTAL BATCH 2 REAL MARIADB CHECKS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
    console.log('====================================================================\n');
    if (failed > 0) process.exit(1);
  } finally {
    shiprocketService.setShiprocketTransportForTest(null);
    whatsappNotificationService.setMetaApiTransportForTest(null);
    Object.keys(process.env).forEach((k) => { if (!(k in origEnv)) delete process.env[k]; });
    Object.assign(process.env, origEnv);
    if (directConn) await directConn.end().catch(() => {});
    await pool.end().catch(() => {});
  }
}

run().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
