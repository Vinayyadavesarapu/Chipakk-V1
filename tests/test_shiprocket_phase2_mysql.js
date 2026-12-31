/**
 * Phase 2 — Shiprocket Pickup, Channel Ownership, Neutral Webhook & Real MariaDB Verification Suite
 *
 * Strictly uses mocked Shiprocket transport (`setShiprocketTransportForTest`) and isolated localhost MariaDB (127.0.0.1:3307).
 * Zero live credentials or network writes.
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const TEST_DB_HOST = process.env.DB_HOST || '127.0.0.1';
const TEST_DB_PORT = parseInt(process.env.DB_PORT || '3307', 10);
const TEST_DB_USER = process.env.DB_USER || 'root';
const TEST_DB_PASSWORD = process.env.DB_PASSWORD || '';
const TEST_DB_NAME = process.env.DB_NAME || 'u781826529_chipakk';

if (TEST_DB_HOST !== '127.0.0.1' && TEST_DB_HOST !== 'localhost') {
  console.error(`[ABORT] Refusing non-local DB host: ${TEST_DB_HOST}`);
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
const magicCheckoutController = require('../server/controllers/magicCheckoutController');

const APPROVED_ADDRESS_FULL = 'Villa No. 31 E, Hirise Meadows, Mallampet, Bachupally, Hyderabad, Telangana India PIN 500090';

function makeRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) {
      out.statusCode = c;
      return this;
    },
    json(b) {
      out.body = b;
      return this;
    }
  };
}

function makePickupRow(overrides = {}) {
  return {
    id: 178820728,
    company_id: 12694584,
    pickup_location: 'Primary',
    address: 'Villa No. 31 E, Hirise Meadows',
    address_2: 'Mallampet, Bachupally',
    city: 'Hyderabad',
    state: 'Telangana',
    country: 'India',
    pin_code: '500090',
    name: 'THE MARSHANS Operations',
    phone: '9876543210',
    status: 2,
    phone_verified: 0,
    ...overrides
  };
}

async function runSuite() {
  console.log('\n====================================================================');
  console.log('SHIPROCKET PHASE 2 VERIFICATION SUITE (127.0.0.1:3307 / MariaDB)');
  console.log('====================================================================\n');

  const conn = await mysql.createConnection({
    host: TEST_DB_HOST,
    port: TEST_DB_PORT,
    user: TEST_DB_USER,
    password: TEST_DB_PASSWORD,
    database: TEST_DB_NAME,
    multipleStatements: true
  });

  let passed = 0;
  let failed = 0;
  const origEnv = { ...process.env };

  function resetStoreEnv() {
    shiprocketService.clearCaches();
    shiprocketService.setShiprocketTransportForTest(null);
    magicCheckoutService.clearSchemaCache();

    process.env.MARSHANS_SHIPROCKET_ENABLED = 'true';
    process.env.MARSHANS_SHIPROCKET_EMAIL = 'ops@themarshans.shop';
    process.env.MARSHANS_SHIPROCKET_PASSWORD = 'mock_sr_password';
    process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
    process.env.MARSHANS_SHIPROCKET_PICKUP_ID = '178820728';
    process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION = 'Primary';
    process.env.MARSHANS_SHIPROCKET_PICKUP_ADDRESS = APPROVED_ADDRESS_FULL;
    process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
    process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'false';
    process.env.MARSHANS_SHIPROCKET_REQUIRE_PICKUP_OTP = 'false';
    process.env.MARSHANS_SHIPROCKET_REQUIRE_VERIFIED_PICKUP = 'true';
    process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '13491252';
    process.env.MARSHANS_SHIPROCKET_BRAND_NAME = 'THE MARSHANS';
    process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET = 'mrsh_sr_secret_p2';

    process.env.CHIPAKK_SHIPROCKET_ENABLED = 'false';
    process.env.CHIPAKK_SHIPROCKET_EMAIL = 'ops@chipakk.shop';
    process.env.CHIPAKK_SHIPROCKET_PASSWORD = 'mock_sr_chp_password';
    process.env.CHIPAKK_SHIPROCKET_COMPANY_ID = '12694584';
    process.env.CHIPAKK_SHIPROCKET_PICKUP_ID = '178820728';
    process.env.CHIPAKK_SHIPROCKET_PICKUP_LOCATION = 'Primary';
    process.env.CHIPAKK_SHIPROCKET_PICKUP_ADDRESS = APPROVED_ADDRESS_FULL;
    process.env.CHIPAKK_SHIPROCKET_PICKUP_PINCODE = '500090';
    process.env.CHIPAKK_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'false';
    process.env.CHIPAKK_SHIPROCKET_REQUIRE_PICKUP_OTP = 'false';
    process.env.CHIPAKK_SHIPROCKET_REQUIRE_VERIFIED_PICKUP = 'true';
    process.env.CHIPAKK_SHIPROCKET_CHANNEL_ID = '13491261';
    process.env.CHIPAKK_SHIPROCKET_BRAND_NAME = 'CHIPAKK';
    process.env.CHIPAKK_SHIPROCKET_WEBHOOK_SECRET = 'chp_sr_secret_p2';
    process.env.SHIPROCKET_WEBHOOK_SECRET = 'neutral_shared_secret_p2';
  }

  async function check(name, fn) {
    try {
      await fn();
      console.log(`[PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] ${name}: ${err && err.stack ? err.stack : err}`);
      failed++;
    }
  }

  try {
    const mig028Sql = fs.readFileSync(
      path.join(__dirname, '../database/migration_028_shiprocket_channels_pickup_and_webhook_safety.sql'),
      'utf8'
    );
    const rollback028Sql = fs.readFileSync(
      path.join(__dirname, '../database/migration_028_shiprocket_channels_pickup_and_webhook_safety_rollback.sql'),
      'utf8'
    );

    // 1. Minimal additive Migration 028 idempotency + rollback rehearsal + tax/invoice preservation
    await check('1. Migration 028 applies twice idempotently, preserves legal_suppliers + MRS/CHP invoice series, and rolls back cleanly', async () => {
      const [[beforeOrders]] = await conn.query('SELECT COUNT(*) AS c FROM orders');
      const [[beforeCf]] = await conn.query('SELECT COUNT(*) AS c FROM custom_forge_orders');
      const [beforeSeq] = await conn.query('SELECT * FROM invoice_sequences ORDER BY series_prefix, financial_year');

      await conn.query(mig028Sql);
      await conn.query(mig028Sql);

      const [slsRows] = await conn.query('SELECT store_id, brand_name, api_only_pickup_allowed FROM store_logistics_settings ORDER BY store_id');
      assert.strictEqual(slsRows.length, 2);
      assert.strictEqual(slsRows[0].brand_name, 'CHIPAKK');
      assert.strictEqual(slsRows[1].brand_name, 'THE MARSHANS');
      assert.strictEqual(Number(slsRows[0].api_only_pickup_allowed), 0);
      assert.strictEqual(Number(slsRows[1].api_only_pickup_allowed), 0);
      const [[invPrefCol]] = await conn.query(
        "SELECT COUNT(*) AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_logistics_settings' AND COLUMN_NAME = 'invoice_prefix'"
      );
      assert.strictEqual(invPrefCol.c, 0, 'store_logistics_settings MUST NOT add unused invoice_prefix column');

      // Rollback then re-apply safely
      await conn.query(rollback028Sql);
      await conn.query(mig028Sql);

      const [[afterOrders]] = await conn.query('SELECT COUNT(*) AS c FROM orders');
      const [[afterCf]] = await conn.query('SELECT COUNT(*) AS c FROM custom_forge_orders');
      const [afterSeq] = await conn.query('SELECT * FROM invoice_sequences ORDER BY series_prefix, financial_year');
      assert.strictEqual(afterOrders.c, beforeOrders.c);
      assert.strictEqual(afterCf.c, beforeCf.c);
      assert.deepStrictEqual(afterSeq, beforeSeq, 'Existing invoice sequences must never be resequenced');
    });

    // 2. Pickup Verification & API-Only Gate (Ticket #10780636)
    await check('2. Pickup verification enforces default-off API-only opt-in, company_id 12694584, ID 178820728, unique active row (status 2), complete address & truthful phone_verified=false', async () => {
      resetStoreEnv();
      let adhocPosts = 0;
      let pickupQueryUrl = null;
      let pickupList = [makePickupRow()];
      let loginCompanyId = 12694584;
      let pickupApiStatus = 200;

      shiprocketService.setShiprocketTransportForTest(async (url) => {
        const u = String(url);
        if (u.includes('/v1/external/auth/login')) {
          return { ok: true, status: 200, json: async () => ({ token: 'tok_p2', company_id: loginCompanyId }) };
        }
        if (u.includes('/v1/external/settings/company/pickup')) {
          pickupQueryUrl = u;
          if (pickupApiStatus !== 200) {
            return { ok: false, status: pickupApiStatus, json: async () => ({ message: 'Upstream failure' }) };
          }
          return { ok: true, status: 200, json: async () => ({ data: { shipping_address: pickupList } }) };
        }
        if (u.includes('/v1/external/channels')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [
                { id: 13491252, name: 'THE MARSHANS', brand_name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: 'Active' },
                { id: 13491261, name: 'CHIPAKK', brand_name: 'CHIPAKK', base_channel_code: 'CUSTOM', status: 'Active' },
                { id: 13324889, name: 'Custom', base_channel_code: 'CUSTOM', status: 'Active' }
              ]
            })
          };
        }
        if (u.includes('/v1/external/orders/create/adhoc')) {
          adhocPosts++;
          return { ok: true, status: 200, json: async () => ({ order_id: 70001, shipment_id: 80001 }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      });

      // 2a. Default-off rejects phone_verified=0 and keeps truthful phone_verified=false
      const defBlocked = await shiprocketService.verifyPickupLocation({ storeId: 2 });
      assert.strictEqual(defBlocked.verified, false);
      assert.strictEqual(defBlocked.dispatch_eligible, false);
      assert.strictEqual(defBlocked.phone_verified, false);
      assert.strictEqual(defBlocked.otp_verified, false);
      assert.strictEqual(defBlocked.reason, 'PICKUP_PHONE_UNVERIFIED');
      assert.ok(pickupQueryUrl.includes('isActive=1') && pickupQueryUrl.includes('is_order_creation=1'), 'Must pass isActive=1&is_order_creation=1');

      // 2b. Explicit Store 2 API-only approval succeeds ONLY when DB & env agree (DB false vs env true MUST fail closed!)
      process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
      const conflictSettings = await fulfillmentService.getEffectiveStoreLogisticsSettings(2, { strict: true });
      assert.strictEqual(conflictSettings.api_only_pickup_allowed, false, 'DB=0 vs env=true must NEVER OR to true');
      assert.strictEqual(conflictSettings.settings_conflict?.code, 'API_ONLY_PICKUP_SETTING_CONFLICT');
      const blockedByConflict = await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 });
      assert.strictEqual(blockedByConflict.verified, false);
      assert.strictEqual(blockedByConflict.reason, 'API_ONLY_PICKUP_SETTING_CONFLICT');

      // Sync DB explicit opt-in with env -> succeeds cleanly
      await fulfillmentService.updateStoreLogisticsSettings(2, {
        pickup_location_name: 'Primary',
        pickup_location_id: 178820728,
        pickup_address: APPROVED_ADDRESS_FULL,
        pickup_pincode: '500090',
        api_only_pickup_allowed: true,
        shiprocket_company_id: 12694584,
        shiprocket_channel_id: 13491252,
        brand_name: 'THE MARSHANS'
      }, { email: 'ops@themarshans.shop' });
      const apiOk = await shiprocketService.verifyPickupLocation({ storeId: 2 });
      assert.strictEqual(apiOk.verified, true);
      assert.strictEqual(apiOk.dispatch_eligible, true);
      assert.strictEqual(apiOk.api_eligible, true);
      assert.strictEqual(apiOk.phone_verified, false, 'Must expose truthful phone_verified=false');
      assert.strictEqual(apiOk.otp_verified, false);
      assert.strictEqual(apiOk.pickup_status_code, 2);
      assert.strictEqual(apiOk.sellerCompanyId, 12694584);
      assert.strictEqual(apiOk.pickupLocationId, 178820728);
      // Store 1 remains strictly default-off and disabled
      assert.strictEqual(shiprocketService.getShiprocketConfig(1).apiOnlyPickupAllowed, false);
      assert.strictEqual(shiprocketService.getShiprocketConfig(1).enabled, false);

      // 2c. Mismatches & failure modes all fail closed BEFORE POST /create/adhoc
      pickupList = [makePickupRow({ id: 178820729 })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_LOCATION_ID_MISMATCH');

      pickupList = [makePickupRow({ pickup_location: 'Warehouse2' })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_LOCATION_NICKNAME_MISMATCH');

      pickupList = [makePickupRow({ address: 'Villa No. 99 Other' })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_ADDRESS_MISMATCH');

      // Partial street1-only expected address must NEVER match full address
      pickupList = [makePickupRow()];
      assert.strictEqual(
        (await shiprocketService.verifyPickupLocation({ storeId: 2, pickupAddress: 'Villa No. 31 E, Hirise Meadows' })).reason,
        'PICKUP_ADDRESS_MISMATCH'
      );

      // Missing country/city on row fails incomplete
      pickupList = [makePickupRow({ country: '' })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_ADDRESS_INCOMPLETE');

      pickupList = [makePickupRow({ pin_code: '500001' })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_PINCODE_MISMATCH');

      pickupList = [makePickupRow({ status: 0 })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_LOCATION_INACTIVE');

      pickupList = [makePickupRow({ status: undefined })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_STATUS_MISSING_OR_AMBIGUOUS');

      pickupList = [makePickupRow({ status: 2 }), makePickupRow({ id: 178820999, status: 1 })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_LOCATION_AMBIGUOUS');

      pickupList = [makePickupRow({ company_id: 999999 })];
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_SELLER_COMPANY_MISMATCH');

      loginCompanyId = null;
      pickupList = [makePickupRow({ company_id: undefined })];
      shiprocketService.clearCaches(2);
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'SELLER_IDENTITY_UNAVAILABLE');

      loginCompanyId = 12694584;
      pickupApiStatus = 500;
      shiprocketService.clearCaches(2);
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_LOCATION_LOOKUP_FAILED');

      // Direct createAdhocOrder boundary refuses forged/stale evidence & caller overrides with 0 HTTP POSTs
      pickupApiStatus = 200;
      pickupList = [makePickupRow()];
      const callerOverrideAttempt = await shiprocketService.createAdhocOrder(
        { order_number: 'MRSH-OVERRIDE-1', channel_id: 13324889 },
        { storeId: 2 }
      );
      assert.strictEqual(callerOverrideAttempt.created, false);
      assert.strictEqual(callerOverrideAttempt.reason, 'CALLER_SHIPPING_OVERRIDE_FORBIDDEN');

      pickupList = [makePickupRow({ status: 0 })];
      const forgedAttempt = await shiprocketService.createAdhocOrder(
        { order_number: 'MRSH-FORGED-1' },
        { storeId: 2, verificationEvidence: { verified: true, pickupCheck: { verified: true }, channelCheck: { verified: true } } }
      );
      assert.strictEqual(forgedAttempt.created, false);
      assert.strictEqual(adhocPosts, 0, 'createAdhocOrder boundary MUST never post when pickup check fails or evidence is forged');
    });

    // 3. Fresh Channel Ownership, Store Isolation & Both Caller Pathways (exact provider GET /channels shape + no merchant company_name)
    await check('3. Fresh CUSTOM channel ownership (13491252/13491261), blocks default 13324889, buyer-only company_name & AWB reconciliation', async () => {
      resetStoreEnv();
      process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
      process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'true';
      await fulfillmentService.updateStoreLogisticsSettings(2, {
        pickup_location_name: 'Primary',
        pickup_location_id: 178820728,
        pickup_address: APPROVED_ADDRESS_FULL,
        pickup_pincode: '500090',
        api_only_pickup_allowed: true,
        shiprocket_company_id: 12694584,
        shiprocket_channel_id: 13491252,
        brand_name: 'THE MARSHANS'
      }, { email: 'ops@themarshans.shop' });
      await fulfillmentService.updateStoreLogisticsSettings(1, {
        pickup_location_name: 'Primary',
        pickup_location_id: 178820728,
        pickup_address: APPROVED_ADDRESS_FULL,
        pickup_pincode: '500090',
        api_only_pickup_allowed: false,
        shiprocket_company_id: 12694584,
        shiprocket_channel_id: 13491261,
        brand_name: 'CHIPAKK'
      }, { email: 'ops@chipakk.shop' });

      // Match actual provider GET /v1/external/channels response shape (status: 'Active', base_channel_code: 'CUSTOM', no company_id field on row)
      let channelRows = [
        { id: 13491252, name: 'THE MARSHANS', brand_name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: 'Active' },
        { id: 13491261, name: 'CHIPAKK', brand_name: 'CHIPAKK', base_channel_code: 'CUSTOM', status: 'Active' },
        { id: 13324889, name: 'Custom', base_channel_code: 'CUSTOM', status: 'Active' }
      ];
      let createPayloads = [];
      let assignAwbCalls = 0;

      shiprocketService.setShiprocketTransportForTest(async (url, opts) => {
        const u = String(url);
        if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_ch', company_id: 12694584 }) };
        if (u.includes('/v1/external/settings/company/pickup')) return { ok: true, status: 200, json: async () => ({ data: { shipping_address: [makePickupRow()] } }) };
        if (u.includes('/v1/external/channels')) return { ok: true, status: 200, json: async () => ({ data: channelRows }) };
        if (u.includes('/courier/serviceability/')) return { ok: true, status: 200, json: async () => ({ data: { available_courier_companies: [{ courier_company_id: 42, courier_name: 'Delhivery Air', freight_charge: 80, cod_charges: 0 }] } }) };
        if (u.includes('/orders/create/adhoc')) {
          createPayloads.push(JSON.parse(opts.body));
          return { ok: true, status: 200, json: async () => ({ order_id: 71000 + createPayloads.length, shipment_id: 81000 + createPayloads.length, awb_code: `AWB-P2-${createPayloads.length}`, courier_company_id:42 }) };
        }
        if (u.includes('/courier/assign/awb')) {
          assignAwbCalls++;
          return { ok: true, status: 200, json: async () => ({ awb_assign_status: 1, response: { data: { awb_code: 'AWB-P2-ASSIGNED', courier_name: 'Delhivery Air' } } }) };
        }
        if (u.includes('/courier/generate/label')) return { ok: true, status: 200, json: async () => ({ label_created: 1, label_url: 'https://shiprocket.co/lbl/p2.pdf' }) };
        if (u.includes('/courier/generate/pickup')) return { ok: true, status: 200, json: async () => ({ pickup_status: 1, response: { pickup_scheduled_date: '2026-12-29', pickup_token_number: 'PKP-P2' } }) };
        if (u.includes('/manifests/generate')) return { ok: true, status: 200, json: async () => ({ status: 1, manifest_url: 'https://shiprocket.co/man/p2.pdf' }) };
        return { ok: true, status: 200, json: async () => ({}) };
      });

      // 3a. Missing channel_id -> fail closed
      delete process.env.MARSHANS_SHIPROCKET_CHANNEL_ID;
      await pool.execute('UPDATE store_logistics_settings SET shiprocket_channel_id = NULL WHERE store_id = 2');
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'SHIPROCKET_CHANNEL_ID_REQUIRED');

      // 3b. Cross-store shared channel_id rejected
      process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '13491261';
      await pool.execute('UPDATE store_logistics_settings SET shiprocket_channel_id = 13491261 WHERE store_id = 2');
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'SHARED_SELLER_CHANNEL_CONFLICT');

      // 3c. Historical default channel 13324889 forbidden for new dispatch
      process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '13324889';
      await pool.execute('UPDATE store_logistics_settings SET shiprocket_channel_id = 13324889 WHERE store_id = 2');
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'LEGACY_DEFAULT_CHANNEL_FORBIDDEN');

      // 3d. Missing status / missing type / non-custom / inactive / wrong-company / unbranded / cross-brand channel rejected
      process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '13491252';
      await pool.execute('UPDATE store_logistics_settings SET shiprocket_channel_id = 13491252 WHERE store_id = 2');

      channelRows = [{ id: 13491252, name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: undefined }];
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'CHANNEL_STATUS_MISSING');

      channelRows = [{ id: 13491252, name: 'THE MARSHANS', status: 'Active' }];
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'CHANNEL_TYPE_MISSING');

      channelRows = [{ id: 13491252, name: 'THE MARSHANS', base_channel_code: 'SHOPIFY', status: 'Active' }];
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'CHANNEL_TYPE_NOT_CUSTOM');

      channelRows = [{ id: 13491252, name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: 'Inactive' }];
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'CHANNEL_INACTIVE');

      channelRows = [{ id: 13491252, name: 'Custom', base_channel_code: 'CUSTOM', status: 'Active' }];
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'CHANNEL_BRAND_MISMATCH');

      channelRows = [{ id: 13491252, name: 'CHIPAKK', brand_name: 'CHIPAKK', base_channel_code: 'CUSTOM', status: 'Active' }];
      assert.strictEqual((await shiprocketService.verifyDispatchPrerequisites({ storeId: 2 })).reason, 'CHANNEL_CROSS_STORE_MISMATCH');

      assert.strictEqual(createPayloads.length, 0);

      // Restore valid real-shape channels & test dispatch
      channelRows = [
        { id: 13491252, name: 'THE MARSHANS', brand_name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: 'Active' },
        { id: 13491261, name: 'CHIPAKK', brand_name: 'CHIPAKK', base_channel_code: 'CUSTOM', status: 'Active' }
      ];

      const addrJson = JSON.stringify({
        name: 'Aarav Sharma', phone: '9876543210', address_line1: '14 Jubilee Hills',
        address_line2: 'Road 12', city: 'Hyderabad', state: 'Telangana', country: 'India', pincode: '500033'
      });

      const [insA] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 1, 'MRSH-P2-WKR-A', 'a@example.com', 'Aarav Sharma', '9876543210', ?, 'RAZORPAY', 'paid', 'processing', 199900, 8000, 207900)`,
        [addrJson]
      );
      await pool.execute('INSERT INTO order_items (order_id, product_id, product_name, sku, quantity, unit_price, total_price) VALUES (?, NULL, ?, ?, 1, 199900, 199900)', [insA.insertId, 'Lumo', 'LUM-1']);

      const rtsWorker = await fulfillmentService.approveReadyToShip({
        storeId: 2, orderId: insA.insertId, qcPassed: true, physicallyPacked: true,
        weightGrams: 550, lengthCm: 18, breadthCm: 15, heightCm: 15,
        measurementSource: 'verified_physical', adminUser: { uid: 'adm_p2', email: 'ops@themarshans.shop' }
      });
      assert.strictEqual(rtsWorker.approved, true);
      assert.strictEqual(createPayloads.length, 0);
      const controlledRun = await fulfillmentService.processFulfillmentJob({storeId:2,jobId:rtsWorker.jobs[0].id,approvedCourierId:42,approvedMaxChargePaise:8000});
      assert.equal(controlledRun.completed,true,JSON.stringify(controlledRun));
      assert.strictEqual(createPayloads.length, 1);
      assert.strictEqual(createPayloads[0].channel_id, 13491252);
      assert.strictEqual(createPayloads[0].pickup_location, 'Primary');
      assert.strictEqual(createPayloads[0].company_name, undefined, 'createOrder MUST NOT set merchant brand in buyer company_name');
      assert.strictEqual(assignAwbCalls, 0, 'Must skip redundant assignAwb when create/adhoc already returned AWB');

      const [shipRowsA] = await pool.execute(
        'SELECT shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_company_id, shiprocket_channel_id, brand_name, shipment_status FROM fulfillment_shipments WHERE order_id = ? AND store_id = 2',
        [insA.insertId]
      );
      assert.strictEqual(shipRowsA[0].shiprocket_order_id, '71001');
      assert.strictEqual(shipRowsA[0].shiprocket_shipment_id, '81001');
      assert.strictEqual(shipRowsA[0].awb_code, 'AWB-P2-1');
      assert.strictEqual(Number(shipRowsA[0].shiprocket_company_id), 12694584);
      assert.strictEqual(Number(shipRowsA[0].shiprocket_channel_id), 13491252);
      assert.strictEqual(shipRowsA[0].brand_name, 'THE MARSHANS');

      // Legacy dispatch pathway uses the same verifier and omits merchant company_name
      const [insB] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, ready_to_ship_approved, ready_to_ship_approved_by, qc_passed, physically_packed, verified_weight_grams, verified_dimensions_cm, measurement_source)
         VALUES (2, 1, 'MRSH-P2-LEG-B', 'b@example.com', 'Aarav Sharma', '9876543210', ?, 'RAZORPAY', 'paid', 'processing', 199900, 8000, 207900, 1, 'ops@themarshans.shop', 1, 1, 550, ?, 'verified_physical')`,
        [addrJson, JSON.stringify({ length: 18, breadth: 15, height: 15 })]
      );
      const legRes = await magicCheckoutService.syncOrderToShiprocket({ orderId: insB.insertId, forceDispatch: true });
      assert.strictEqual(legRes.created, true, `Expected created=true, got: ${JSON.stringify(legRes)}`);
      assert.strictEqual(createPayloads.length, 2);
      assert.strictEqual(createPayloads[1].channel_id, 13491252);
      assert.strictEqual(createPayloads[1].pickup_location, 'Primary');
      assert.strictEqual(createPayloads[1].company_name, undefined);
    });

    // 4. Neutral Webhook POST /api/logistics/webhook & Journal Safety
    await check('4. Neutral webhook rejects invalid auth, ignores dummy AWB 123456, blocks conflicts (409), recovers expired lease & blocks stale regressions', async () => {
      resetStoreEnv();
      const [insWh] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_status)
         VALUES (2, 1, 'MRSH-WH-P2-1', 'wh@example.com', 'WH Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, '72001', '82001', 'AWB-LIVE-P2', 'IN_TRANSIT')`
      );
      const whOrderId = insWh.insertId;

      // 4a. Bad secret -> 401
      const rBad = makeRes();
      await magicCheckoutController.neutralLogisticsWebhookHandler({ headers: { 'x-api-key': 'wrong_sec' }, body: { channel_order_id: 'MRSH-WH-P2-1', current_status: 'DELIVERED' } }, rBad);
      assert.strictEqual(rBad.out.statusCode, 401);

      // 4b. Dummy AWB 123456 ignored without touching live order
      const rDummy = makeRes();
      await magicCheckoutController.neutralLogisticsWebhookHandler({
        headers: { 'x-api-key': 'neutral_shared_secret_p2' },
        body: { order_id: 72001, shipment_id: 82001, channel_order_id: 'MRSH-WH-P2-1', awb: '123456', current_status: 'DELIVERED' }
      }, rDummy);
      assert.strictEqual(rDummy.out.statusCode, 200);
      assert.strictEqual(rDummy.out.body.dummy_awb_ignored, true);
      const [[stillShipped]] = await pool.execute('SELECT fulfillment_status, awb_code FROM orders WHERE id = ?', [whOrderId]);
      assert.strictEqual(stillShipped.fulfillment_status, 'SHIPPED');
      assert.strictEqual(stillShipped.awb_code, 'AWB-LIVE-P2');

      // 4c. Conflicting DB vs env settings fails closed (409), then sync env & check genuine shipment/AWB conflicts (409)
      await assert.rejects(
        () => magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 13491252, order_id: 72001, shipment_id: 82001, channel_order_id: 'MRSH-WH-P2-1', awb: 'AWB-LIVE-P2', current_status: 'DELIVERED'
        }, 'neutral_shared_secret_p2'),
        (e) => e.statusCode === 409 && e.code === 'API_ONLY_PICKUP_SETTING_CONFLICT'
      );
      process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';

      const rConfShip = makeRes();
      await magicCheckoutController.neutralLogisticsWebhookHandler({
        headers: { 'x-api-key': 'neutral_shared_secret_p2' },
        body: { order_id: 72001, shipment_id: 99999, channel_order_id: 'MRSH-WH-P2-1', awb: 'AWB-LIVE-P2', current_status: 'DELIVERED' }
      }, rConfShip);
      assert.strictEqual(rConfShip.out.statusCode, 409);

      // 4d. Conflicting AWB -> 409
      const rConfAwb = makeRes();
      await magicCheckoutController.neutralLogisticsWebhookHandler({
        headers: { 'x-api-key': 'neutral_shared_secret_p2' },
        body: { order_id: 72001, shipment_id: 82001, channel_order_id: 'MRSH-WH-P2-1', awb: 'AWB-DIFFERENT', current_status: 'DELIVERED' }
      }, rConfAwb);
      assert.strictEqual(rConfAwb.out.statusCode, 409);

      // 4e. Simultaneous conflicting aliases rejected BEFORE DB lookup/mutation
      await assert.rejects(
        () => magicCheckoutService.handleNeutralLogisticsWebhook({
          order_id: 72001, sr_order_id: 72002, channel_order_id: 'MRSH-WH-P2-1', awb: 'AWB-LIVE-P2', current_status: 'DELIVERED'
        }, 'neutral_shared_secret_p2'),
        (e) => e.statusCode === 409 && e.code === 'CONFLICTING_WEBHOOK_ALIASES'
      );
      await assert.rejects(
        () => magicCheckoutService.handleNeutralLogisticsWebhook({
          shipment_id: 82001, sr_shipment_id: 99999, awb: 'AWB-LIVE-P2', awb_code: 'AWB-OTHER', current_status: 'DELIVERED'
        }, 'neutral_shared_secret_p2'),
        (e) => e.statusCode === 409 && e.code === 'CONFLICTING_WEBHOOK_ALIASES'
      );
      await assert.rejects(
        () => magicCheckoutService.handleNeutralLogisticsWebhook({
          order_id: 72001, channel_order_id: 'MRSH-WH-P2-1', current_status: 'IN TRANSIT', shipment_status: 'DELIVERED'
        }, 'neutral_shared_secret_p2'),
        (e) => e.statusCode === 409 && e.code === 'CONFLICTING_WEBHOOK_ALIASES'
      );

      // 4f. Unknown / unconfigured channel_id and unauthorized historical 13324889 rejected (403)
      await assert.rejects(
        () => magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 999999, order_id: 72001, shipment_id: 82001, channel_order_id: 'MRSH-WH-P2-1', awb: 'AWB-LIVE-P2', current_status: 'DELIVERED'
        }, 'neutral_shared_secret_p2'),
        (e) => e.statusCode === 403 && e.code === 'UNKNOWN_OR_UNCONFIGURED_CHANNEL_ID'
      );
      await assert.rejects(
        () => magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 13324889, order_id: 72001, shipment_id: 82001, channel_order_id: 'MRSH-WH-P2-1', awb: 'AWB-LIVE-P2', current_status: 'DELIVERED'
        }, 'neutral_shared_secret_p2'),
        (e) => e.statusCode === 403 && e.code === 'UNKNOWN_OR_UNCONFIGURED_CHANNEL_ID'
      );

      // 4g. Multi-parcel exact single-parcel match & concurrent non-terminal monotonic CAS race (OUT FOR DELIVERY vs IN TRANSIT)
      const [insMp] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 1, 'MRSH-MP-P2-1', 'mp@example.com', 'MP Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'SHIPPED', 299900, 0, 299900)`
      );
      const mpOrderId = insMp.insertId;
      await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_channel_id, shiprocket_company_id, shipment_status)
         VALUES
         (2, '2:0:MRSH-MP-P2-1:1', ?, 0, 1, 'MRSH-MP-P2-1', 'MRSH-MP-P2-1-P1', 'shiprocket', '73001', '83001', 'AWB-MP-1', 13491252, 12694584, 'IN_TRANSIT'),
         (2, '2:0:MRSH-MP-P2-1:2', ?, 0, 2, 'MRSH-MP-P2-1', 'MRSH-MP-P2-1-P2', 'shiprocket', '73002', '83002', 'AWB-MP-2', 13491252, 12694584, 'IN_TRANSIT')`,
        [mpOrderId, mpOrderId]
      );
      // Ambiguous order_number without parcel specifier -> 409; non-existent -P9 -> 409/not mutated
      await assert.rejects(
        () => magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 13491252, order_number: 'MRSH-MP-P2-1', current_status: 'OUT FOR DELIVERY'
        }, 'neutral_shared_secret_p2'),
        (e) => e.statusCode === 409
      );
      const [mpP1Race, mpInTransitRace] = await Promise.all([
        magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 13491252, order_id: 73001, shipment_id: 83001, channel_order_id: 'MRSH-MP-P2-1-P1', awb: 'AWB-MP-1',
          current_status: 'OUT FOR DELIVERY', current_timestamp: '2026-12-28T07:01:00Z'
        }, 'neutral_shared_secret_p2'),
        magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 13491252, order_id: 73001, shipment_id: 83001, channel_order_id: 'MRSH-MP-P2-1-P1', awb: 'AWB-MP-1',
          current_status: 'IN TRANSIT', current_timestamp: '2026-12-28T07:02:00Z'
        }, 'neutral_shared_secret_p2')
      ]);
      assert.strictEqual(mpP1Race.updated, true);
      assert.ok(mpInTransitRace.stale_downgrade_blocked === true || mpInTransitRace.updated === true);
      const [[finalMpOrd]] = await pool.execute('SELECT fulfillment_status, shiprocket_status FROM orders WHERE id = ?', [mpOrderId]);
      const [[finalMpP1]] = await pool.execute("SELECT shipment_status FROM fulfillment_shipments WHERE channel_order_id = 'MRSH-MP-P2-1-P1'");
      const [[finalMpP2]] = await pool.execute("SELECT shipment_status FROM fulfillment_shipments WHERE channel_order_id = 'MRSH-MP-P2-1-P2'");
      assert.strictEqual(finalMpOrd.fulfillment_status, 'SHIPPED');
      assert.strictEqual(finalMpOrd.shiprocket_status, 'OUT_FOR_DELIVERY', 'Concurrent IN TRANSIT must never overwrite OUT_FOR_DELIVERY');
      assert.strictEqual(finalMpP1.shipment_status, 'OUT_FOR_DELIVERY', 'Concurrent IN TRANSIT must never overwrite parcel OUT_FOR_DELIVERY');
      assert.strictEqual(finalMpP2.shipment_status, 'IN_TRANSIT', 'Sibling parcel -P2 must stay isolated');

      // 4h. Valid webhook advances to DELIVERED; active 'processing' lease returns 409 (NOT 200 duplicate); completed replay returns 200 duplicate
      const delivPayload = {
        channel_id: 13491252,
        company_id: 12694584,
        order_id: 72001,
        shipment_id: 82001,
        channel_order_id: 'MRSH-WH-P2-1',
        awb: 'AWB-LIVE-P2',
        courier_name: 'Delhivery Air',
        current_status: 'DELIVERED',
        current_timestamp: '2026-12-28T06:00:00Z'
      };
      // Active processing lease held -> concurrent identical delivery rejects 409 WEBHOOK_EVENT_IN_PROGRESS
      const activeClaim = await fulfillmentService.recordPersistentWebhookEvent({
        storeId: 2, channelId: 13491252, companyId: 12694584, payload: { ...delivPayload, current_timestamp: '2026-12-28T06:00:01Z' }
      });
      assert.strictEqual(activeClaim.duplicate, false);
      await assert.rejects(
        () => fulfillmentService.recordPersistentWebhookEvent({
          storeId: 2, channelId: 13491252, companyId: 12694584, payload: { ...delivPayload, current_timestamp: '2026-12-28T06:00:01Z' }
        }),
        (e) => e.statusCode === 409 && e.code === 'WEBHOOK_EVENT_IN_PROGRESS'
      );
      await fulfillmentService.finalizePersistentWebhookEvent({ eventId: activeClaim.eventId, claimToken: activeClaim.claimToken, outcome: 'processed' });
      // Distinct srShipmentId -> distinct fingerprint (NOT collapsed as duplicate)
      const diffShipClaim = await fulfillmentService.recordPersistentWebhookEvent({
        storeId: 2, channelId: 13491252, companyId: 12694584, payload: { ...delivPayload, shipment_id: 82002, current_timestamp: '2026-12-28T06:00:01Z' }
      });
      assert.strictEqual(diffShipClaim.duplicate, false, 'Different srShipmentId must produce distinct fingerprint');
      await fulfillmentService.finalizePersistentWebhookEvent({ eventId: diffShipClaim.eventId, claimToken: diffShipClaim.claimToken, outcome: 'processed' });

      const d1 = await magicCheckoutService.handleNeutralLogisticsWebhook(delivPayload, 'neutral_shared_secret_p2');
      const d2 = await magicCheckoutService.handleNeutralLogisticsWebhook(delivPayload, 'neutral_shared_secret_p2');
      assert.strictEqual(d1.updated, true);
      assert.strictEqual(d2.duplicate, true, 'Completed webhook replay must deduplicate');

      const [[nowDeliv]] = await pool.execute('SELECT fulfillment_status FROM orders WHERE id = ?', [whOrderId]);
      assert.strictEqual(nowDeliv.fulfillment_status, 'DELIVERED');

      const staleRes = await magicCheckoutService.handleNeutralLogisticsWebhook({
        ...delivPayload,
        current_status: 'IN TRANSIT',
        current_timestamp: '2026-12-28T06:10:00Z'
      }, 'neutral_shared_secret_p2');
      assert.strictEqual(staleRes.updated, false);
      assert.strictEqual(staleRes.stale_downgrade_blocked, true);

      const [[stillDeliv]] = await pool.execute('SELECT fulfillment_status FROM orders WHERE id = ?', [whOrderId]);
      assert.strictEqual(stillDeliv.fulfillment_status, 'DELIVERED');

      // 4i. Expired processing lease recovery & lost-lease finalization fail-closed
      const leasePayload = {
        channel_id: 13491252,
        order_id: 72001,
        shipment_id: 82001,
        channel_order_id: 'MRSH-WH-P2-1',
        awb: 'AWB-LIVE-P2',
        current_status: 'OUT FOR DELIVERY',
        current_timestamp: '2026-12-28T05:30:00Z'
      };
      const cl1 = await fulfillmentService.recordPersistentWebhookEvent({ storeId: 2, channelId: 13491252, companyId: 12694584, payload: leasePayload });
      assert.strictEqual(cl1.duplicate, false);
      await pool.execute('UPDATE shiprocket_webhook_events SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 SECOND) WHERE id = ?', [cl1.eventId]);
      const cl2 = await fulfillmentService.recordPersistentWebhookEvent({ storeId: 2, channelId: 13491252, companyId: 12694584, payload: leasePayload });
      assert.strictEqual(cl2.recovered, true);
      await assert.rejects(
        () => fulfillmentService.finalizePersistentWebhookEvent({ eventId: cl1.eventId, claimToken: cl1.claimToken, outcome: 'processed' }),
        (e) => e.code === 'WEBHOOK_FINALIZE_LEASE_LOST'
      );
      const validFin = await fulfillmentService.finalizePersistentWebhookEvent({ eventId: cl2.eventId, claimToken: cl2.claimToken, outcome: 'processed' });
      assert.strictEqual(validFin.finalized, true);

      // 4j. Unknown ownership quarantined with HTTP 422 (NOT 200 success:true) & zero mutations
      const rUnkCtrl = makeRes();
      await magicCheckoutController.neutralLogisticsWebhookHandler({
        headers: { 'x-api-key': 'neutral_shared_secret_p2' },
        body: {
          order_id: 998877,
          channel_order_id: 'MRSH-UNKNOWN-999',
          awb: 'AWB-UNK-999',
          current_status: 'IN TRANSIT'
        }
      }, rUnkCtrl, (e) => { throw e; });
      assert.strictEqual(rUnkCtrl.out.statusCode, 422);
      assert.strictEqual(rUnkCtrl.out.body.success, false);
      assert.strictEqual(rUnkCtrl.out.body.quarantined, true);

      // 4k. Historical untouched channel 13324889 explicitly allowed ONLY when historical order/shipment binds 13324889
      await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_status)
         VALUES (2, 1, 'MRSH-HIST-1332', 'h@example.com', 'Hist Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, '74001', '84001', 'AWB-HIST-1332', 'IN_TRANSIT')`
      );
      const [hOrd] = await pool.execute("SELECT id FROM orders WHERE order_number = 'MRSH-HIST-1332'");
      await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_channel_id, shiprocket_company_id, shipment_status)
         VALUES (2, '2:0:MRSH-HIST-1332:1', ?, 0, 1, 'MRSH-HIST-1332', 'MRSH-HIST-1332-P1', 'shiprocket', '74001', '84001', 'AWB-HIST-1332', 13324889, 12694584, 'IN_TRANSIT')`,
        [hOrd[0].id]
      );
      const hist1332Res = await magicCheckoutService.handleNeutralLogisticsWebhook({
        channel_id: 13324889,
        company_id: 12694584,
        order_id: 74001,
        shipment_id: 84001,
        channel_order_id: 'MRSH-HIST-1332-P1',
        awb: 'AWB-HIST-1332',
        current_status: 'OUT FOR DELIVERY',
        current_timestamp: '2026-12-28T07:30:00Z'
      }, 'neutral_shared_secret_p2');
      assert.strictEqual(hist1332Res.updated, true, 'Historical order bound to 13324889 should still receive webhook tracking updates');

      // 4l. Journal DB outage & missing row after INSERT IGNORE fail closed cleanly
      process.env.NODE_ENV = 'production';
      const prevExec = pool.execute.bind(pool);
      pool.execute = async (sql, params) => {
        if (String(sql).includes('shiprocket_webhook_events') && String(sql).includes('INSERT')) {
          throw new Error('Injected journal outage');
        }
        return prevExec(sql, params);
      };
      try {
        await assert.rejects(
          () => magicCheckoutService.handleNeutralLogisticsWebhook({
            ...delivPayload,
            current_timestamp: '2026-12-28T06:99:00Z'
          }, 'neutral_shared_secret_p2'),
          /Injected journal outage/
        );
      } finally {
        pool.execute = prevExec;
        process.env.NODE_ENV = 'test';
      }

      const prevExecMiss = pool.execute.bind(pool);
      pool.execute = async (sql, params) => {
        const s = String(sql);
        if (s.includes('INSERT IGNORE INTO shiprocket_webhook_events')) return [{ affectedRows: 0 }];
        if (s.includes('SELECT id, processing_outcome, received_at, lease_expires_at FROM shiprocket_webhook_events')) return [[]];
        return prevExecMiss(sql, params);
      };
      try {
        await assert.rejects(
          () => fulfillmentService.recordPersistentWebhookEvent({ storeId: 2, channelId: 13491252, payload: delivPayload }),
          (e) => e.statusCode === 503 && e.code === 'WEBHOOK_JOURNAL_MISSING_AFTER_IGNORE'
        );
      } finally {
        pool.execute = prevExecMiss;
      }
    });

    // 5. Shared-Seller Reconciliation, Explicit OTP State & Config Error Propagation
    await check('5. Reconciliation rejects wrong seller/channel, multiple matches, dummy AWB, failed persistence & propagates DB errors in production', async () => {
      resetStoreEnv();
      process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';

      // 5a. Unknown / malformed phone_verified status fails closed even when api_only_pickup_allowed=true
      let otpMockList = [makePickupRow({ phone_verified: null })];
      shiprocketService.setShiprocketTransportForTest(async (url) => {
        const u = String(url);
        if (u.includes('/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_otp', company_id: 12694584 }) };
        if (u.includes('/settings/company/pickup')) return { ok: true, status: 200, json: async () => ({ data: { shipping_address: otpMockList } }) };
        return { ok: true, status: 200, json: async () => ({}) };
      });
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_PHONE_VERIFICATION_UNKNOWN');

      otpMockList = [makePickupRow({ phone_verified: 'pending' })];
      shiprocketService.clearCaches(2);
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_PHONE_VERIFICATION_UNKNOWN');

      otpMockList = [makePickupRow({ phone_verified: '' })];
      shiprocketService.clearCaches(2);
      assert.strictEqual((await shiprocketService.verifyPickupLocation({ storeId: 2 })).reason, 'PICKUP_PHONE_VERIFICATION_UNKNOWN');

      // 5b. DB failure in resolveAuthoritativeStoreConfig propagates in production (never falls back silently to env)
      const prevEnvNode = process.env.NODE_ENV;
      const prevExecCfg = pool.execute.bind(pool);
      process.env.NODE_ENV = 'production';
      pool.execute = async (sql, params) => {
        if (String(sql).includes('store_logistics_settings')) throw new Error('Injected store settings DB outage');
        return prevExecCfg(sql, params);
      };
      try {
        await assert.rejects(
          () => shiprocketService.resolveAuthoritativeStoreConfig(2),
          /store_logistics_settings|Injected store settings DB outage/
        );
      } finally {
        pool.execute = prevExecCfg;
        process.env.NODE_ENV = prevEnvNode;
      }

      // 5c. Shared-seller reconcileUncertainJob enforces seller/channel/uniqueness/no-dummy-AWB/no-regression/fenced TX
      const [recOrd] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 1, 'MRSH-REC-GUARD-1', 'rec@example.com', 'Rec Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'PROCESSING', 199900, 0, 199900)`
      );
      const recOrdId = recOrd.insertId;
      const [recShip] = await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shipment_status)
         VALUES (2, '2:0:MRSH-REC-GUARD-1:1', ?, 0, 1, 'MRSH-REC-GUARD-1', 'MRSH-REC-GUARD-1', 'shiprocket', 'SYNC_UNCERTAIN')`,
        [recOrdId]
      );
      const [recJob] = await pool.execute(
        `INSERT INTO fulfillment_jobs (store_id, job_key, shipment_id, order_id, is_custom_forge, status, current_step, uncertain_step)
         VALUES (2, '2:0:MRSH-REC-GUARD-1:1', ?, ?, 0, 'uncertain', 'create_order', 'create_order')`,
        [recShip.insertId, recOrdId]
      );
      const jobId = recJob.insertId;

      let recLoginComp = 12694584;
      let recOrders = [];
      shiprocketService.clearCaches();
      shiprocketService.setShiprocketTransportForTest(async (url) => {
        const u = String(url);
        if (u.includes('/auth/login')) return { ok: true, status: 200, json: async () => ({ token: `tok_rec_${recLoginComp}`, company_id: recLoginComp }) };
        if (u.includes('/orders?search=')) return { ok: true, status: 200, json: async () => ({ data: recOrders }) };
        return { ok: true, status: 200, json: async () => ({}) };
      });

      // Wrong seller company -> refused & job stays uncertain
      recLoginComp = 999999;
      recOrders = [{ id: 88101, channel_id: 13491252, channel_order_id: 'MRSH-REC-GUARD-1', shipments: [{ id: 98101, awb: 'AWB-REC-88' }] }];
      const rWrongSeller = await fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId });
      assert.strictEqual(rWrongSeller.reconciled, false);
      assert.strictEqual(rWrongSeller.code, 'RECONCILE_SELLER_COMPANY_MISMATCH');

      // Peer store CHIPAKK channel (13491261) on Store 2 order -> refused
      recLoginComp = 12694584;
      shiprocketService.clearCaches();
      recOrders = [{ id: 88101, channel_id: 13491261, channel_order_id: 'MRSH-REC-GUARD-1', shipments: [{ id: 98101, awb: 'AWB-REC-88' }] }];
      const rWrongChan = await fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId });
      assert.strictEqual(rWrongChan.reconciled, false);
      assert.strictEqual(rWrongChan.code, 'RECONCILE_CROSS_STORE_CHANNEL');

      // Historical default channel 13324889 without persisted linkage -> refused
      recOrders = [{ id: 88101, channel_id: 13324889, channel_order_id: 'MRSH-REC-GUARD-1', shipments: [{ id: 98101, awb: 'AWB-REC-88' }] }];
      const rDefChan = await fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId });
      assert.strictEqual(rDefChan.reconciled, false);
      assert.strictEqual(rDefChan.code, 'RECONCILE_LEGACY_DEFAULT_CHANNEL_FORBIDDEN');

      // Multiple remote order matches -> refused ambiguous
      recOrders = [
        { id: 88101, channel_id: 13491252, channel_order_id: 'MRSH-REC-GUARD-1', shipments: [{ id: 98101 }] },
        { id: 88102, channel_id: 13491252, channel_order_id: 'MRSH-REC-GUARD-1', shipments: [{ id: 98102 }] }
      ];
      const rAmbig = await fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId });
      assert.strictEqual(rAmbig.reconciled, false);
      assert.strictEqual(rAmbig.code, 'RECONCILE_AMBIGUOUS_REMOTE_ORDERS');

      // Dummy AWB on remote order -> refused
      recOrders = [{ id: 88101, channel_id: 13491252, channel_order_id: 'MRSH-REC-GUARD-1', shipments: [{ id: 98101, awb: '123456' }] }];
      const rDummyAwb = await fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId });
      assert.strictEqual(rDummyAwb.reconciled, false);
      assert.strictEqual(rDummyAwb.code, 'RECONCILE_DUMMY_AWB_REJECTED');

      // Legacy reconcileRemoteShiprocketOrder also blocks wrong channel/ambiguous and throws on DB persistence failure
      const [legRecOrd] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, shiprocket_status)
         VALUES (2, 1, 'MRSH-LEG-REC-1', 'lrec@example.com', 'LRec Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'PROCESSING', 199900, 0, 199900, 'SYNC_UNCERTAIN')`
      );
      const legOrdObj = { id: legRecOrd.insertId, order_number: 'MRSH-LEG-REC-1', shiprocket_status: 'SYNC_UNCERTAIN' };
      recOrders = [{ id: 88201, channel_id: 13491252, channel_order_id: 'MRSH-LEG-REC-1', shipments: [{ id: 98201, awb: 'AWB-LEG-REC-1', courier: 'Delhivery' }] }];
      const prevExecRecFail = pool.execute.bind(pool);
      const prevGetConnRecFail = pool.getConnection.bind(pool);
      const shouldFailRecSql = (sql) => String(sql).trim().startsWith('UPDATE orders') && String(sql).includes('shiprocket_order_id = ?');
      pool.execute = async (sql, params) => {
        if (shouldFailRecSql(sql)) {
          throw new Error('Injected SQL update failure');
        }
        return prevExecRecFail(sql, params);
      };
      pool.getConnection = async () => {
        const c = await prevGetConnRecFail();
        const origConnExec = c.execute.bind(c);
        c.execute = async (sql, params) => {
          if (shouldFailRecSql(sql)) {
            throw new Error('Injected SQL update failure');
          }
          return origConnExec(sql, params);
        };
        return c;
      };
      try {
        await assert.rejects(
          () => magicCheckoutService.reconcileRemoteShiprocketOrder({ ord: legOrdObj, table: 'orders' }),
          /Injected SQL update failure/
        );
      } finally {
        pool.execute = prevExecRecFail;
        pool.getConnection = prevGetConnRecFail;
      }

      // Valid remote reconcile succeeds cleanly, never regresses, and advances past assign_awb when AWB present
      recOrders = [{ id: 88101, channel_id: 13491252, company_id: 12694584, channel_order_id: 'MRSH-REC-GUARD-1', shipments: [{ id: 98101, awb: 'AWB-REC-881', courier: 'Delhivery', status: 'IN TRANSIT' }] }];
      const rGood = await fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId });
      assert.strictEqual(rGood.reconciled, true);
      assert.strictEqual(rGood.found, true);
      assert.strictEqual(rGood.job_status, 'completed');
      assert.strictEqual(rGood.awb_code, 'AWB-REC-881');
      assert.strictEqual(Number(rGood.channel_id), 13491252);
    });

    // 6. Multi-Parcel Lifecycle (P1 DELIVERED while P2 IN_TRANSIT/OFD -> P2 DELIVERED), Atomicity, Rollback & Validation
    await check('6. Multi-parcel P1/P2 independent progression + WA suppression, atomic NDR rollback, vanished/lost fence, malformed IDs & legacy route parity', async () => {
      resetStoreEnv();
      process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
      const whatsappNotificationService = require('../server/services/whatsappNotificationService');
      const sentTemplates = [];
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2026-01-01T00:00:00Z';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '1406196542585589';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'mock_wa_token';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      whatsappNotificationService.setMetaApiTransportForTest(async (payloadBody) => {
        sentTemplates.push(payloadBody?.template?.name || 'unknown');
        return { statusCode: 200, body: { messages: [{ id: `wamid.mp.${sentTemplates.length}` }] } };
      });

      const [insMpDel] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, whatsapp_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version, subtotal, shipping_charge, total_price)
         VALUES (2, 1, 'MRSH-MP-AGG-1', 'mpagg@example.com', 'MP Agg', '9876543210', '{}', 'RAZORPAY', 'paid', 'SHIPPED', 1, '919876543210', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12', 299900, 0, 299900)`
      );
      const mpAggOrderId = insMpDel.insertId;
      await pool.execute(
        `INSERT INTO whatsapp_consent_events (store_id, order_id, phone_normalized, scope, consent_status, consent_source, wording_version)
         VALUES (2, ?, '919876543210', 'order_updates', 'granted', 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12')`,
        [mpAggOrderId]
      );
      await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_channel_id, shiprocket_company_id, shipment_status)
         VALUES
         (2, '2:0:MRSH-MP-AGG-1:1', ?, 0, 1, 'MRSH-MP-AGG-1', 'MRSH-MP-AGG-1-P1', 'shiprocket', '75001', '85001', 'AWB-AGG-1', 13491252, 12694584, 'IN_TRANSIT'),
         (2, '2:0:MRSH-MP-AGG-1:2', ?, 0, 2, 'MRSH-MP-AGG-1', 'MRSH-MP-AGG-1-P2', 'shiprocket', '75002', '85002', 'AWB-AGG-2', 13491252, 12694584, 'IN_TRANSIT')`,
        [mpAggOrderId, mpAggOrderId]
      );

      // 6a. P1 DELIVERED while P2 stays IN_TRANSIT -> parent stays SHIPPED & delivered WA suppressed
      const p1Del = await magicCheckoutService.handleNeutralLogisticsWebhook({
        channel_id: 13491252, company_id: 12694584,
        order_id: 75001, shipment_id: 85001, channel_order_id: 'MRSH-MP-AGG-1-P1', awb: 'AWB-AGG-1',
        current_status: 'DELIVERED', current_timestamp: '2026-12-28T08:00:00Z'
      }, 'neutral_shared_secret_p2');
      assert.strictEqual(p1Del.updated, true);
      assert.strictEqual(p1Del.delivered_notification_suppressed, true);
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(sentTemplates.includes('marshans_order_delivered'), false, 'Premature order_delivered WA must be suppressed when P2 still in transit');
      const [[ordAfterP1]] = await pool.execute('SELECT fulfillment_status, shiprocket_status FROM orders WHERE id = ?', [mpAggOrderId]);
      assert.strictEqual(ordAfterP1.fulfillment_status, 'SHIPPED', 'Parent order must NOT become DELIVERED while P2 is IN_TRANSIT');
      assert.strictEqual(ordAfterP1.shiprocket_status, 'IN_TRANSIT');

      // 6b. P2 then advances to OUT FOR DELIVERY & resists concurrent IN TRANSIT (never suppressed by P1 DELIVERED!)
      const [p2Ofd, p2Stale] = await Promise.all([
        magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 13491252, company_id: 12694584,
          order_id: 75002, shipment_id: 85002, channel_order_id: 'MRSH-MP-AGG-1-P2', awb: 'AWB-AGG-2',
          current_status: 'OUT FOR DELIVERY', current_timestamp: '2026-12-28T08:10:00Z'
        }, 'neutral_shared_secret_p2'),
        magicCheckoutService.handleNeutralLogisticsWebhook({
          channel_id: 13491252, company_id: 12694584,
          order_id: 75002, shipment_id: 85002, channel_order_id: 'MRSH-MP-AGG-1-P2', awb: 'AWB-AGG-2',
          current_status: 'IN TRANSIT', current_timestamp: '2026-12-28T08:11:00Z'
        }, 'neutral_shared_secret_p2')
      ]);
      assert.strictEqual(p2Ofd.updated, true);
      assert.ok(p2Stale.stale_downgrade_blocked === true || p2Stale.updated === true);
      const [[p2Row]] = await pool.execute("SELECT shipment_status FROM fulfillment_shipments WHERE channel_order_id = 'MRSH-MP-AGG-1-P2'");
      const [[ordAfterP2Ofd]] = await pool.execute('SELECT fulfillment_status, shiprocket_status FROM orders WHERE id = ?', [mpAggOrderId]);
      assert.strictEqual(p2Row.shipment_status, 'OUT_FOR_DELIVERY');
      assert.strictEqual(ordAfterP2Ofd.fulfillment_status, 'SHIPPED');
      assert.strictEqual(ordAfterP2Ofd.shiprocket_status, 'OUT_FOR_DELIVERY');

      // 6c. P2 DELIVERED -> NOW all parcels are delivered -> parent becomes DELIVERED & WA fires once
      const p2Del = await magicCheckoutService.handleNeutralLogisticsWebhook({
        channel_id: 13491252, company_id: 12694584,
        order_id: 75002, shipment_id: 85002, channel_order_id: 'MRSH-MP-AGG-1-P2', awb: 'AWB-AGG-2',
        current_status: 'DELIVERED', current_timestamp: '2026-12-28T08:20:00Z'
      }, 'neutral_shared_secret_p2');
      assert.strictEqual(p2Del.updated, true);
      assert.strictEqual(p2Del.delivered_notification_suppressed, false);
      await new Promise((r) => setTimeout(r, 60));
      const [[ordAfterAllDel]] = await pool.execute('SELECT fulfillment_status, shiprocket_status FROM orders WHERE id = ?', [mpAggOrderId]);
      assert.strictEqual(ordAfterAllDel.fulfillment_status, 'DELIVERED');
      assert.strictEqual(ordAfterAllDel.shiprocket_status, 'DELIVERED');
      assert.strictEqual(sentTemplates.filter((n) => n === 'marshans_order_delivered').length, 1);

      whatsappNotificationService.setMetaApiTransportForTest(null);
      process.env.MARSHANS_WHATSAPP_ENABLED = 'false';
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'false';
      process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'false';
      process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'false';
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'false';

      // 6d. Atomic NDR rollback when transaction fails on journal lease / history insert (0 orphaned NDR rows committed!)
      const [ndrOrd] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_status)
         VALUES (2, 1, 'MRSH-NDR-RB-1', 'ndr@example.com', 'NDR Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, '76001', '86001', 'AWB-NDR-1', 'IN_TRANSIT')`
      );
      await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_channel_id, shiprocket_company_id, shipment_status)
         VALUES (2, '2:0:MRSH-NDR-RB-1:1', ?, 0, 1, 'MRSH-NDR-RB-1', 'MRSH-NDR-RB-1', 'shiprocket', '76001', '86001', 'AWB-NDR-1', 13491252, 12694584, 'IN_TRANSIT')`,
        [ndrOrd.insertId]
      );
      const prevGetConnNdr = pool.getConnection.bind(pool);
      pool.getConnection = async () => {
        const c = await prevGetConnNdr();
        const origExec = c.execute.bind(c);
        c.execute = async (sql, params) => {
          // Simulate lost claim_token fence right after NDR insert inside same transaction
          if (String(sql).includes('UPDATE shiprocket_webhook_events') && String(sql).includes('claim_token = NULL')) {
            return [{ affectedRows: 0 }];
          }
          return origExec(sql, params);
        };
        return c;
      };
      try {
        await assert.rejects(
          () => magicCheckoutService.handleNeutralLogisticsWebhook({
            channel_id: 13491252, company_id: 12694584,
            order_id: 76001, shipment_id: 86001, channel_order_id: 'MRSH-NDR-RB-1', awb: 'AWB-NDR-1',
            current_status: 'UNDELIVERED / NDR', current_timestamp: '2026-12-28T09:00:00Z'
          }, 'neutral_shared_secret_p2'),
          (e) => e.code === 'WEBHOOK_FINALIZE_LEASE_LOST'
        );
      } finally {
        pool.getConnection = prevGetConnNdr;
      }
      const [[ndrCountAfterRb]] = await pool.execute('SELECT COUNT(*) AS cnt FROM fulfillment_exceptions WHERE order_id = ?', [ndrOrd.insertId]);
      const [[shipAfterRb]] = await pool.execute("SELECT shipment_status FROM fulfillment_shipments WHERE order_id = ?", [ndrOrd.insertId]);
      assert.strictEqual(ndrCountAfterRb.cnt, 0, 'Rolled-back webhook MUST leave zero orphaned NDR exception rows');
      assert.strictEqual(shipAfterRb.shipment_status, 'IN_TRANSIT', 'Rolled-back webhook MUST revert shipment status');

      // 6e. Malformed IDs rejected on BOTH neutral (/api/logistics/webhook) AND legacy (/api/shiprocket/webhook) routes
      for (const badPayload of [
        { channel_id: '13491252junk', order_id: 76001, shipment_id: 86001, current_status: 'OUT FOR DELIVERY' },
        { channel_id: 13491252, order_id: '76001x', shipment_id: 86001, current_status: 'OUT FOR DELIVERY' },
        { channel_id: 13491252, company_id: 'bad', order_id: 76001, shipment_id: 86001, current_status: 'OUT FOR DELIVERY' },
        { channel_id: 13491252, order_id: 76001, shipment_id: 0, current_status: 'OUT FOR DELIVERY' }
      ]) {
        const rNeut = makeRes();
        await magicCheckoutController.neutralLogisticsWebhookHandler({
          headers: { 'x-api-key': 'neutral_shared_secret_p2' },
          body: badPayload
        }, rNeut, (e) => { throw e; });
        assert.strictEqual(rNeut.out.statusCode, 400);
        assert.strictEqual(rNeut.out.body.code, 'MALFORMED_WEBHOOK_IDENTIFIER');

        const rLeg = makeRes();
        await magicCheckoutController.shiprocketWebhookHandler({
          headers: { 'x-api-key': 'mrsh_sr_secret_p2' },
          body: badPayload
        }, rLeg, (e) => { throw e; });
        assert.strictEqual(rLeg.out.statusCode, 400);
        assert.strictEqual(rLeg.out.body.code, 'MALFORMED_WEBHOOK_IDENTIFIER');
      }

      // 6f. Conflicting company_id rejected 403; unlinked local order rejected 409 with zero mutations
      await assert.rejects(
        () => magicCheckoutService.handleShiprocketWebhook({
          channel_id: 13491252, company_id: 888888, order_id: 76001, shipment_id: 86001, channel_order_id: 'MRSH-NDR-RB-1', awb: 'AWB-NDR-1', current_status: 'DELIVERED'
        }, 'mrsh_sr_secret_p2', 2),
        (e) => e.statusCode === 403 && e.code === 'CONFLICTING_COMPANY_ID'
      );

      await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 1, 'MRSH-UNLINKED-99', 'ul@example.com', 'Unlinked', '9876543210', '{}', 'RAZORPAY', 'paid', 'PROCESSING', 199900, 0, 199900)`
      );
      await assert.rejects(
        () => magicCheckoutService.handleShiprocketWebhook({
          channel_id: 13491252, company_id: 12694584, order_id: 99123, shipment_id: 99456, channel_order_id: 'MRSH-UNLINKED-99', awb: 'AWB-ARBITRARY-99', current_status: 'DELIVERED'
        }, 'mrsh_sr_secret_p2', 2),
        (e) => e.statusCode === 409 && e.code === 'UNLINKED_REMOTE_SHIPMENT_REJECTED'
      );
      const [[unlinkedRow]] = await pool.execute("SELECT fulfillment_status, shiprocket_order_id, awb_code FROM orders WHERE order_number = 'MRSH-UNLINKED-99'");
      assert.strictEqual(unlinkedRow.fulfillment_status, 'PROCESSING');
      assert.strictEqual(unlinkedRow.shiprocket_order_id, null);
      assert.strictEqual(unlinkedRow.awb_code, null);
    });

    // 7. Final Hardening Gates: Locked Reconcile Drift, AWB_UNCERTAIN, Malformed Search, Multi-Parcel & Terminal Parent, Legacy Partial Binding, Metadata Errors & Replay Quarantine 422
    await check('7. Locked reconcile concurrency fence, AWB_UNCERTAIN recovery, malformed search guard, multi-parcel/cancelled aggregation, legacy partial-ID rejection, metadata propagation & quarantine 422 replay', async () => {
      resetStoreEnv();
      process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'false';

      // Configure Store 2 pickup + channel Fetch-style mock transport
      let searchBody = { data: [] };
      let orderShowBody = { data: null };
      let assignAwbCalls7 = 0;

      shiprocketService.setShiprocketTransportForTest(async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts?.method || 'GET').toUpperCase();
        if (u.includes('/v1/external/auth/login')) {
          return { ok: true, status: 200, json: async () => ({ token: 'tok_p2_7', company_id: 12694584 }) };
        }
        if (u.includes('/settings/company/pickup')) {
          return { ok: true, status: 200, json: async () => ({ data: { shipping_address: [makePickupRow()] } }) };
        }
        if (u.includes('/channels') && method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [
                { id: 13491252, name: 'THE MARSHANS', brand_name: 'THE MARSHANS', base_channel_code: 'CUSTOM', status: 'Active' },
                { id: 13491261, name: 'CHIPAKK', brand_name: 'CHIPAKK', base_channel_code: 'CUSTOM', status: 'Active' }
              ]
            })
          };
        }
        if (u.includes('/orders/show/')) {
          const payload = typeof orderShowBody === 'function' ? orderShowBody(u) : orderShowBody;
          return { ok: true, status: 200, json: async () => payload };
        }
        if (u.includes('/orders')) {
          const payload = typeof searchBody === 'function' ? searchBody(u) : searchBody;
          return { ok: true, status: 200, json: async () => payload };
        }
        if (u.includes('/courier/assign/awb')) {
          assignAwbCalls7 += 1;
          return { ok: true, status: 200, json: async () => ({ awb_assign_status: 1, response: { data: { awb_code: 'SHOULD-NOT-CALL', courier_name: 'Blue Dart' } } }) };
        }
        return { ok: false, status: 500, json: async () => ({ error: `Unexpected URL ${u}` }) };
      });

      // 7a. Stale reconcileUncertainJob (FOUND branch & ABSENT-REQUEUE branch) blocked under lock when concurrent mutation occurs before FOR UPDATE
      const [ord7a] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price)
         VALUES (2, 1, 'MRSH-7A-1', '7a@example.com', 'Rohan', '9876543210', '{}', 'RAZORPAY', 'paid', 'PROCESSING', 199900, 0, 199900)`
      );
      const [ship7aIns] = await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shipment_status)
         VALUES (2, '2:0:MRSH-7A-1:1', ?, 0, 1, 'MRSH-7A-1', 'MRSH-7A-1', 'shiprocket', 'SYNC_UNCERTAIN')`,
        [ord7a.insertId]
      );
      const [job7aIns] = await pool.execute(
        `INSERT INTO fulfillment_jobs (store_id, shipment_id, order_id, is_custom_forge, job_key, status, current_step, uncertain_step, attempts)
         VALUES (2, ?, ?, 0, 'job:7a:1', 'uncertain', 'create_shipment', 'create_shipment', 1)`,
        [ship7aIns.insertId, ord7a.insertId]
      );

      // Concurrent webhook/worker binds AWB + advances shipment right when lock transaction opens
      searchBody = {
        data: [{
          id: 77001,
          channel_order_id: 'MRSH-7A-1',
          channel_id: 13491252,
          company_id: 12694584,
          status: 'NEW',
          shipments: [{ id: 87001, awb: null, courier: null }]
        }]
      };
      const origGetConn7a = pool.getConnection.bind(pool);
      let injectedFoundDrift = false;
      pool.getConnection = async () => {
        const c = await origGetConn7a();
        if (!injectedFoundDrift) {
          injectedFoundDrift = true;
          await conn.execute(
            "UPDATE fulfillment_shipments SET shiprocket_order_id = '77001', shiprocket_shipment_id = '87001', awb_code = 'AWB-WEBHOOK-WON', shipment_status = 'SHIPPED' WHERE id = ?",
            [ship7aIns.insertId]
          );
        }
        return c;
      };
      try {
        await assert.rejects(
          () => fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId: job7aIns.insertId }),
          (e) => e.statusCode === 409 && e.code === 'RECONCILE_CONCURRENT_STATE_CHANGED'
        );
      } finally {
        pool.getConnection = origGetConn7a;
      }
      const [[ship7aAfterFound]] = await pool.execute('SELECT awb_code, shipment_status FROM fulfillment_shipments WHERE id = ?', [ship7aIns.insertId]);
      assert.strictEqual(ship7aAfterFound.awb_code, 'AWB-WEBHOOK-WON');
      assert.strictEqual(ship7aAfterFound.shipment_status, 'SHIPPED');

      // 7a-bis: Absent-requeue branch also acquires FOR UPDATE and refuses requeue when shipment concurrently gained IDs/AWB
      const [ship7a2Ins] = await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shipment_status)
         VALUES (2, '2:0:MRSH-7A-2:1', ?, 0, 2, 'MRSH-7A-1', 'MRSH-7A-2', 'shiprocket', 'SYNC_UNCERTAIN')`,
        [ord7a.insertId]
      );
      const [job7a2Ins] = await pool.execute(
        `INSERT INTO fulfillment_jobs (store_id, shipment_id, order_id, is_custom_forge, job_key, status, current_step, uncertain_step, attempts)
         VALUES (2, ?, ?, 0, 'job:7a:2', 'uncertain', 'create_shipment', 'create_shipment', 1)`,
        [ship7a2Ins.insertId, ord7a.insertId]
      );
      searchBody = { data: [] };
      let injectedAbsentDrift = false;
      pool.getConnection = async () => {
        const c = await origGetConn7a();
        if (!injectedAbsentDrift) {
          injectedAbsentDrift = true;
          await conn.execute(
            "UPDATE fulfillment_shipments SET shiprocket_order_id = '77002', awb_code = 'AWB-RACE-LATE', shipment_status = 'AWB_ASSIGNED' WHERE id = ?",
            [ship7a2Ins.insertId]
          );
        }
        return c;
      };
      try {
        await assert.rejects(
          () => fulfillmentService.reconcileUncertainJob({ storeId: 2, jobId: job7a2Ins.insertId, confirmRetryIfAbsent: true }),
          (e) => e.statusCode === 409 && e.code === 'RECONCILE_CONCURRENT_STATE_CHANGED'
        );
      } finally {
        pool.getConnection = origGetConn7a;
      }
      const [[job7a2After]] = await pool.execute('SELECT status FROM fulfillment_jobs WHERE id = ?', [job7a2Ins.insertId]);
      assert.strictEqual(job7a2After.status, 'uncertain', 'Stale absent reconcile must NOT requeue concurrently bound job');

      // 7b. Legacy assignShiprocketAwbForOrder recovers AWB_UNCERTAIN via reconcileRemoteShiprocketOrder without repeating assignAwb
      const [ord7b] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, shiprocket_order_id, shiprocket_shipment_id, shiprocket_status, ready_to_ship_approved, ready_to_ship_approved_by, qc_passed, physically_packed, verified_weight_grams, verified_dimensions_cm, measurement_source)
         VALUES (2, 1, 'MRSH-7B-AWB', '7b@example.com', 'Aarav', '9876543210', ?, 'RAZORPAY', 'paid', 'processing', 199900, 0, 199900, '77100', '87100', 'AWB_UNCERTAIN', 1, 'ops@themarshans.shop', 1, 1, 500, ?, 'verified_physical')`,
        [
          JSON.stringify({ name: 'Aarav', phone: '9876543210', address_line1: 'Road 1', city: 'Hyderabad', state: 'Telangana', country: 'India', pincode: '500033' }),
          JSON.stringify({ length: 18, breadth: 15, height: 15 })
        ]
      );
      orderShowBody = {
        data: {
          id: 77100,
          channel_order_id: 'MRSH-7B-AWB',
          channel_id: 13491252,
          company_id: 12694584,
          shipments: [{ id: 87100, awb: 'AWB-RECOVERED-7B', courier: 'Blue Dart' }]
        }
      };
      const awbRec = await magicCheckoutService.assignShiprocketAwbForOrder({ orderId: ord7b.insertId });
      assert.strictEqual(awbRec.assigned, true);
      assert.strictEqual(awbRec.reconciled, true);
      assert.strictEqual(awbRec.awb_code, 'AWB-RECOVERED-7B');
      assert.strictEqual(assignAwbCalls7, 0, 'AWB_UNCERTAIN recovery MUST NOT call paid assignAwb again');
      const [[ord7bRow]] = await pool.execute('SELECT awb_code, shiprocket_status FROM orders WHERE id = ?', [ord7b.insertId]);
      assert.strictEqual(ord7bRow.awb_code, 'AWB-RECOVERED-7B');
      assert.strictEqual(ord7bRow.shiprocket_status, 'AWB_ASSIGNED');

      // 7c. Malformed / truncated Shiprocket HTTP 200 search response treated as ambiguous (never confirmed absent)
      searchBody = { data: { unexpected: 'object' } };
      const malSearch = await shiprocketService.lookupOrdersBySearch({ searchQuery: 'MRSH-MAL', storeId: 2 });
      assert.strictEqual(malSearch.ok, false);
      assert.strictEqual(malSearch.ambiguous, true);

      searchBody = { data: [], meta: { pagination: { total_pages: 2, current_page: 1, total: 5 } } };
      const pagSearch = await shiprocketService.lookupOrdersBySearch({ searchQuery: 'MRSH-PAG', storeId: 2 });
      assert.strictEqual(pagSearch.ok, false);
      assert.strictEqual(pagSearch.ambiguous, true);

      orderShowBody = { data: [] };
      const malShow = await shiprocketService.getShiprocketOrderById({ shiprocketOrderId: 77199, storeId: 2 });
      assert.strictEqual(malShow.ok, false);
      assert.strictEqual(malShow.ambiguous, true);

      // 7d & 7e. Multi-parcel P1 DELIVERED + P2 NEW keeps parent SHIPPED (never PROCESSING); CANCELLED parent ignores late DELIVERED webhooks
      const [ord7d] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, shiprocket_status)
         VALUES (2, 1, 'MRSH-7D-MP', '7d@example.com', 'MP Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'SHIPPED', 299900, 0, 299900, 'IN_TRANSIT')`
      );
      await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_channel_id, shiprocket_company_id, shipment_status)
         VALUES
         (2, '2:0:MRSH-7D-MP:1', ?, 0, 1, 'MRSH-7D-MP', 'MRSH-7D-MP-P1', 'shiprocket', '77401', '87401', 'AWB-7D-P1', 13491252, 12694584, 'IN_TRANSIT'),
         (2, '2:0:MRSH-7D-MP:2', ?, 0, 2, 'MRSH-7D-MP', 'MRSH-7D-MP-P2', 'shiprocket', '77402', '87402', 'AWB-7D-P2', 13491252, 12694584, 'NEW')`,
        [ord7d.insertId, ord7d.insertId]
      );
      const mpP1Deliv = await magicCheckoutService.handleNeutralLogisticsWebhook({
        channel_id: 13491252, company_id: 12694584,
        order_id: 77401, shipment_id: 87401, channel_order_id: 'MRSH-7D-MP-P1', awb: 'AWB-7D-P1',
        current_status: 'DELIVERED', current_timestamp: '2026-12-29T08:00:00Z'
      }, 'neutral_shared_secret_p2');
      assert.strictEqual(mpP1Deliv.status, 'SHIPPED', 'Delivered P1 + NEW P2 MUST keep parent SHIPPED, not PROCESSING');
      assert.strictEqual(mpP1Deliv.delivered_notification_suppressed, true);
      const [[ord7dRow]] = await pool.execute('SELECT fulfillment_status FROM orders WHERE id = ?', [ord7d.insertId]);
      assert.strictEqual(ord7dRow.fulfillment_status, 'SHIPPED');

      // 7e. Cancelled multi-parcel parent rejects late DELIVERED webhook and NEVER resurrects DELIVERED
      const [ord7e] = await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, shiprocket_status)
         VALUES (2, 1, 'MRSH-7E-CAN', '7e@example.com', 'Can Buyer', '9876543210', '{}', 'RAZORPAY', 'paid', 'CANCELLED', 199900, 0, 199900, 'CANCELLED')`
      );
      await pool.execute(
        `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_channel_id, shiprocket_company_id, shipment_status)
         VALUES
         (2, '2:0:MRSH-7E-CAN:1', ?, 0, 1, 'MRSH-7E-CAN', 'MRSH-7E-CAN-P1', 'shiprocket', '77501', '87501', 'AWB-7E-P1', 13491252, 12694584, 'DELIVERED'),
         (2, '2:0:MRSH-7E-CAN:2', ?, 0, 2, 'MRSH-7E-CAN', 'MRSH-7E-CAN-P2', 'shiprocket', '77502', '87502', 'AWB-7E-P2', 13491252, 12694584, 'IN_TRANSIT')`,
        [ord7e.insertId, ord7e.insertId]
      );
      const canLateRes = await magicCheckoutService.handleNeutralLogisticsWebhook({
        channel_id: 13491252, company_id: 12694584,
        order_id: 77502, shipment_id: 87502, channel_order_id: 'MRSH-7E-CAN-P2', awb: 'AWB-7E-P2',
        current_status: 'DELIVERED', current_timestamp: '2026-12-29T08:05:00Z'
      }, 'neutral_shared_secret_p2');
      assert.strictEqual(canLateRes.stale_downgrade_blocked, true);
      const [[ord7eRow]] = await pool.execute('SELECT fulfillment_status, shiprocket_status FROM orders WHERE id = ?', [ord7e.insertId]);
      assert.strictEqual(ord7eRow.fulfillment_status, 'CANCELLED');
      assert.strictEqual(ord7eRow.shiprocket_status, 'CANCELLED');

      // 7f. Legacy partial-bound order (awb_code bound, shiprocket_order_id NULL): reject non-matching ID and unverified unbound adoption
      await pool.execute(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_email, customer_name, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, awb_code, shiprocket_status)
         VALUES (2, 1, 'MRSH-PARTIAL-7F', '7f@example.com', 'Partial', '9876543210', '{}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, 'AWB-OLD-7F', 'IN_TRANSIT')`
      );
      await assert.rejects(
        () => magicCheckoutService.handleShiprocketWebhook({
          order_id: 77601,
          channel_order_id: 'MRSH-PARTIAL-7F',
          current_status: 'DELIVERED'
        }, 'mrsh_sr_secret_p2', 2),
        (e) => e.statusCode === 409 && e.code === 'UNLINKED_REMOTE_SHIPMENT_REJECTED'
      );
      await assert.rejects(
        () => magicCheckoutService.handleShiprocketWebhook({
          order_id: 77601,
          channel_order_id: 'MRSH-PARTIAL-7F',
          awb: 'AWB-OLD-7F',
          current_status: 'DELIVERED'
        }, 'mrsh_sr_secret_p2', 2),
        (e) => e.statusCode === 409 && e.code === 'UNBOUND_REMOTE_ID_REJECTED'
      );
      const [[part7fRow]] = await pool.execute("SELECT shiprocket_order_id, fulfillment_status FROM orders WHERE order_number = 'MRSH-PARTIAL-7F'");
      assert.strictEqual(part7fRow.shiprocket_order_id, null);
      assert.strictEqual(part7fRow.fulfillment_status, 'SHIPPED');

      // 7g. INFORMATION_SCHEMA.COLUMNS metadata SQL error propagates cleanly instead of silently disabling fulfillment_shipments checks
      const origPoolExec7g = pool.execute.bind(pool);
      pool.execute = async (sql, params) => {
        if (String(sql).includes('INFORMATION_SCHEMA.COLUMNS') && Array.isArray(params) && params[0] === 'fulfillment_shipments') {
          throw Object.assign(new Error('Simulated metadata query timeout'), { code: 'ER_QUERY_TIMEOUT' });
        }
        return origPoolExec7g(sql, params);
      };
      magicCheckoutService.clearSchemaCache();
      try {
        await assert.rejects(
          () => magicCheckoutService.handleShiprocketWebhook({
            channel_id: 13491252,
            company_id: 12694584,
            order_id: 77401,
            shipment_id: 87401,
            channel_order_id: 'MRSH-7D-MP-P1',
            awb: 'AWB-7D-P1',
            current_status: 'DELIVERED'
          }, 'mrsh_sr_secret_p2', 2),
          (e) => e.code === 'ER_QUERY_TIMEOUT'
        );
      } finally {
        pool.execute = origPoolExec7g;
        magicCheckoutService.clearSchemaCache();
      }

      // 7h. Quarantined unknown-ownership webhook MUST return HTTP 422 on BOTH initial delivery AND repeat replay (never 200 duplicate!)
      const unknownPayload = {
        channel_id: 13491252,
        company_id: 12694584,
        order_id: 999888,
        shipment_id: 999777,
        channel_order_id: 'MRSH-NO-SUCH-ORDER-7H',
        awb: 'AWB-GHOST-7H',
        current_status: 'DELIVERED',
        current_timestamp: '2026-12-29T08:10:00Z'
      };
      for (const attempt of [1, 2]) {
        const resLeg = makeRes();
        await magicCheckoutController.shiprocketWebhookHandler({
          headers: { 'x-api-key': 'mrsh_sr_secret_p2' },
          body: unknownPayload
        }, resLeg);
        assert.strictEqual(resLeg.out.statusCode, 422, `Legacy unknown webhook delivery #${attempt} MUST return HTTP 422`);
        assert.strictEqual(resLeg.out.body.code, 'UNKNOWN_WEBHOOK_OWNERSHIP');
      }
      const unknownNoChanPayload = { order_id: 999890, shipment_id: 999779, channel_order_id: 'MRSH-NO-CHAN-7H', awb: 'AWB-GHOST-7H-3', current_status: 'DELIVERED', current_timestamp: '2026-12-29T08:11:00Z' };
      for (const attempt of [1, 2]) {
        const resNeut = makeRes();
        await magicCheckoutController.neutralLogisticsWebhookHandler({
          headers: { 'x-api-key': 'neutral_shared_secret_p2' },
          body: unknownNoChanPayload
        }, resNeut);
        assert.strictEqual(resNeut.out.statusCode, 422, `Neutral unknown webhook delivery #${attempt} MUST return HTTP 422`);
        assert.strictEqual(resNeut.out.body.code, 'UNKNOWN_WEBHOOK_OWNERSHIP');
      }
    });

    // Controlled manual shipment regression checks, each on its own unique disposable fixture.
    resetStoreEnv();
    process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
    process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS = 'false';
    await fulfillmentService.updateStoreLogisticsSettings(2, {
      pickup_location_name:'Primary',pickup_location_id:178820728,pickup_address:APPROVED_ADDRESS_FULL,pickup_pincode:'500090',
      api_only_pickup_allowed:true,shiprocket_company_id:12694584,shiprocket_channel_id:13491252,brand_name:'THE MARSHANS'
    }, {email:'ops@example.invalid'});
    let paidWrites=0, quoteMode='valid', mismatch=false, onQuote=null, onCreate=null;
    shiprocketService.setShiprocketTransportForTest(async (url, opts) => {
      const u=String(url);
      const reply = data => ({ok:true,status:200,json:async()=>data});
      if(u.includes('/auth/login')) return reply({token:'mockcontrolled',company_id:12694584});
      if(u.includes('/settings/company/pickup')) return reply({data:{shipping_address:[makePickupRow()]}});
      if(u.includes('/external/channels')) return reply({data:[
        {id:13491252,name:'THE MARSHANS',status:'Active',base_channel_code:'CS',base_channel:{id:4,name:'MANUAL',code:'CS',description:'Manual channel',type:'Carts'}},
        {id:13491261,name:'CHIPAKK',status:'Active',base_channel_code:'CUSTOM'}
      ]});
      if(u.includes('/courier/serviceability')) {
        if(onQuote) await onQuote();
        return reply({data:{available_courier_companies:quoteMode==='invalid'?[]:[{courier_company_id:42,courier_name:'Mock courier',freight_charge:80,cod:1,cod_charges:50}]}});
      }
      if(u.includes('/orders/create/adhoc')) {
        paidWrites++;
        if(onCreate) await onCreate();
        return reply({order_id:91999+paidWrites,shipment_id:92999+paidWrites,awb_code:'AWB-MISMATCH-CONTROLLED-'+paidWrites,courier_id:mismatch?43:42});
      }
      if(opts?.method==='POST') paidWrites++;
      throw new Error('Unexpected mock carrier mutation');
    });
    let seq=0;
    const newControlledJob=async()=>{
      const key='MRSH-CONTROLLED-TEST-'+(++seq);
      const address=JSON.stringify({name:'Mock Customer',phone:'9876543210',address_line1:'Test only 1',address_line2:'',city:'Hyderabad',state:'Telangana',country:'India',pincode:'500033'});
      const [r]=await pool.execute(`INSERT INTO orders (store_id,customer_id,order_number,customer_email,customer_name,customer_phone,shipping_address,payment_method,payment_status,fulfillment_status,subtotal,shipping_charge,total_price)
        VALUES (2,1,?,'test@example.invalid','Mock Customer','9876543210',?,'RAZORPAY','paid','processing',199900,8000,207900)`,[key,address]);
      const rts=await fulfillmentService.approveReadyToShip({storeId:2,orderId:r.insertId,qcPassed:true,physicallyPacked:true,weightGrams:1001,lengthCm:20,breadthCm:15,heightCm:15,measurementSource:'verified_physical',adminUser:{uid:'mock'}});
      return rts.jobs[0].id;
    };
    const runControlled=(jobId, approvedCourierId, approvedMaxChargePaise)=>fulfillmentService.processFulfillmentJob({storeId:2,jobId,approvedCourierId,approvedMaxChargePaise});
    await check('8. Missing explicit courier approval cannot invoke any carrier mutation',async()=>{
      const id=await newControlledJob();
      const r=await runControlled(id);
      assert.equal(r.code,'EXPLICIT_COURIER_APPROVAL_REQUIRED');
      assert.equal(paidWrites,0);
    });
    await check('9. Failed/overbudget serviceability quote blocks external order creation',async()=>{
      const id=await newControlledJob();
      quoteMode='invalid';
      assert.equal((await runControlled(id,42,8000)).code,'COURIER_QUOTE_UNAVAILABLE');
      quoteMode='valid';
      assert.equal((await runControlled(id,42,7999)).code,'COURIER_QUOTE_EXCEEDS_APPROVAL');
      assert.equal(paidWrites,0);
    });
    await check('10. Lost quote fence and write failure never call carrier mutation',async()=>{
      const origExec=pool.execute.bind(pool);
      for(const failMode of ['lease','sql']){
        const id=await newControlledJob();
        pool.execute=async(sql,params)=>{
          if(String(sql).includes('UPDATE fulfillment_shipments fs JOIN fulfillment_jobs fj')){
            if(failMode==='sql')throw new Error('Injected quote persistence SQL failure');
            await origExec("UPDATE fulfillment_jobs SET lease_token = 'fence-lost', lease_expires_at = NOW() WHERE id = ?",[id]);
          }
          return origExec(sql,params);
        };
        try {
          await assert.rejects(() => runControlled(id,42,8000), failMode === 'sql' ? /Injected quote persistence SQL failure/ : /Could not persist approved quote under held lease/);
          assert.equal(paidWrites,0);
          const [[result]]=await origExec('SELECT s.courier_id,s.freight_charge_paise,s.shiprocket_order_id FROM fulfillment_shipments s JOIN fulfillment_jobs j ON j.shipment_id=s.id WHERE j.id=?',[id]);
          assert.equal(result.courier_id,null);
          assert.equal(Number(result.freight_charge_paise),0);
          assert.equal(result.shiprocket_order_id,null);
        } finally {pool.execute=origExec;}
      }
    });
    await check('11. Provider auto-assignment with different courier stays quarantined through reconciliation',async()=>{
      const id=await newControlledJob();
      mismatch=true;
      const r=await runControlled(id,42,8000);
      assert.equal(r.code,'UNVERIFIED_AUTO_ASSIGNED_COURIER');
      assert.equal(paidWrites,1,'Only initial provider create permitted; no further external mutation');
      assert.equal((await fulfillmentService.reconcileUncertainJob({storeId:2,jobId:id,confirmRetryIfAbsent:true})).code,'UNVERIFIED_AUTO_ASSIGNED_COURIER');
      const [[row]]=await pool.execute('SELECT status,current_step FROM fulfillment_jobs WHERE id=?',[id]);
      assert.equal(row.status,'uncertain'); assert.equal(paidWrites,1);
    });

    await check('12. Address change during quote rejects stale snapshot before any paid write',async()=>{
      const id=await newControlledJob(), priorWrites=paidWrites;
      onQuote=async()=>{
        const [[j]]=await pool.execute('SELECT order_id FROM fulfillment_jobs WHERE id=?',[id]);
        await pool.execute("UPDATE orders SET shipping_address=JSON_SET(shipping_address,'$.pincode','560001') WHERE id=?",[j.order_id]);
      };
      try{await assert.rejects(()=>runControlled(id,42,8000),/snapshot or lease changed/);assert.equal(paidWrites,priorWrites);}
      finally{onQuote=null;}
    });
    await check('13. Lost lease after remote create cannot persist result, parent or quarantine over new owner',async()=>{
      const id=await newControlledJob(), priorWrites=paidWrites;
      onCreate=async()=>{await pool.execute("UPDATE fulfillment_jobs SET lease_token='new-owner-lease',lease_expires_at=NOW() WHERE id=?",[id]);};
      try{
        await assert.rejects(()=>runControlled(id,42,8000),/Remote result not persisted/);
        assert.equal(paidWrites,priorWrites+1);
        const [[row]]=await pool.execute('SELECT j.lease_token,s.shiprocket_order_id AS remote_id,o.shiprocket_order_id AS parent_remote_id FROM fulfillment_jobs j JOIN fulfillment_shipments s ON s.id=j.shipment_id JOIN orders o ON o.id=j.order_id WHERE j.id=?',[id]);
        assert.equal(row.lease_token,'new-owner-lease');assert.equal(row.remote_id,null);assert.equal(row.parent_remote_id,null);
      }finally{onCreate=null;}
    });
  } finally {
    shiprocketService.setShiprocketTransportForTest(null);
    shiprocketService.clearCaches();
    process.env = origEnv;
    await conn.end().catch(() => {});
    await pool.end().catch(() => {});
  }

  console.log(`\n====================================================================`);
  console.log(`TOTAL PHASE 2 SHIPROCKET CHECKS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('====================================================================\n');
  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
