/**
 * Phase B (Batch 1) — Shipping Safety, Quote Accuracy, Concurrency Idempotency & Webhook Deduplication Tests
 *
 * Strictly uses mocked Shiprocket transport (`setShiprocketTransportForTest`); zero external writes.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { pool } = require('../server/config/database');
const shiprocketService = require('../server/services/shiprocketService');
const magicCheckoutService = require('../server/services/magicCheckoutService');

test('THE MARSHANS & CHIPAKK — Phase B Shipping Safety & Quote Accuracy Suite', async (t) => {
  const origEnv = { ...process.env };
  const origExecute = pool.execute.bind(pool);

  const resetEnv = () => {
    process.env.MARSHANS_SHIPROCKET_EMAIL = 'ops@themarshans.shop';
    process.env.MARSHANS_SHIPROCKET_PASSWORD = 'mock_sr_password';
    process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
    process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION = 'Primary';
    process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET = 'sr_webhook_secret_test';
    delete process.env.CHIPAKK_SHIPROCKET_ENABLED;
    delete process.env.CHIPAKK_SHIPROCKET_EMAIL;
    delete process.env.CHIPAKK_SHIPROCKET_PASSWORD;
    delete process.env.CHIPAKK_SHIPROCKET_PICKUP_PINCODE;
    delete process.env.MARSHANS_SHIPROCKET_AUTO_CREATE_ON_PAYMENT;
    delete process.env.MARSHANS_SHIPROCKET_AUTO_CREATE_CF;
    delete process.env.MARSHANS_SHIPROCKET_REQUIRE_VERIFIED_PICKUP;
    delete process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION;
    delete process.env.MARSHANS_SHIPROCKET_PICKUP_ID;
    delete process.env.MARSHANS_SHIPROCKET_PICKUP_ADDRESS;
    delete process.env.MARSHANS_SHIPROCKET_COMPANY_ID;
    delete process.env.MARSHANS_SHIPROCKET_CHANNEL_ID;
    delete process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED;
    delete process.env.MARSHANS_SHIPROCKET_REQUIRE_PICKUP_OTP;
    process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION = 'Primary';
    process.env.MARSHANS_COD_ENABLED = 'true';
    process.env.MARSHANS_COD_MAX_AMOUNT_RUPEES = '10000';
    shiprocketService.clearCaches();
    magicCheckoutService.clearSchemaCache();
  };

  t.after(() => {
    pool.execute = origExecute;
    shiprocketService.setShiprocketTransportForTest(null);
    shiprocketService.clearCaches();
    magicCheckoutService.clearSchemaCache();
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  });

  await t.test('1. Quote cache distinguishes dimensions, declared value, pickup location & storeId', async () => {
    resetEnv();
    const seenUrls = [];
    shiprocketService.setShiprocketTransportForTest(async (url) => {
      const u = String(url);
      if (u.includes('/v1/external/auth/login')) {
        return { ok: true, status: 200, json: async () => ({ token: 'tok_cache_1' }) };
      }
      if (u.includes('/v1/external/courier/serviceability/')) {
        seenUrls.push(u);
        const parsed = new URL(u);
        const len = Number(parsed.searchParams.get('length') || 10);
        const dv = Number(parsed.searchParams.get('declared_value') || 0);
        const rate = 70 + len + Math.floor(dv / 1000);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              recommended_courier_company_id: 11,
              available_courier_companies: [{ courier_company_id: 11, courier_name: 'Delhivery', rate, freight_charge: rate, cod: 1, cod_charges: 30, etd: '3 days' }]
            }
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const qSmall = await shiprocketService.checkServiceabilityAndRate({
      storeId: 2, deliveryPincode: '560001', weightGrams: 500,
      dimensionsCm: { length: 10, breadth: 10, height: 10 }, declaredValueRupees: 1000, cod: false
    });
    const qSmallCached = await shiprocketService.checkServiceabilityAndRate({
      storeId: 2, deliveryPincode: '560001', weightGrams: 500,
      dimensionsCm: { length: 10, breadth: 10, height: 10 }, declaredValueRupees: 1000, cod: false
    });
    const qLargeBox = await shiprocketService.checkServiceabilityAndRate({
      storeId: 2, deliveryPincode: '560001', weightGrams: 500,
      dimensionsCm: { length: 30, breadth: 25, height: 25 }, declaredValueRupees: 1000, cod: false
    });
    const qHighValue = await shiprocketService.checkServiceabilityAndRate({
      storeId: 2, deliveryPincode: '560001', weightGrams: 500,
      dimensionsCm: { length: 10, breadth: 10, height: 10 }, declaredValueRupees: 9000, cod: false
    });
    const qAltPickup = await shiprocketService.checkServiceabilityAndRate({
      storeId: 2, deliveryPincode: '560001', weightGrams: 500,
      dimensionsCm: { length: 10, breadth: 10, height: 10 }, declaredValueRupees: 1000, pickupLocation: 'WarehouseB', cod: false
    });

    assert.equal(seenUrls.length, 4, 'Expected 4 distinct upstream serviceability calls across changed params');
    assert.equal(qSmall.shipping_fee_paise, qSmallCached.shipping_fee_paise);
    assert.notEqual(qSmall.shipping_fee_paise, qLargeBox.shipping_fee_paise);
    assert.notEqual(qSmall.shipping_fee_paise, qHighValue.shipping_fee_paise);
    assert.equal(qAltPickup.pickup_location, 'WarehouseB');
  });

  await t.test('2. Combined COD quote freight and surcharge strictly originate from the same eligible COD courier', async () => {
    resetEnv();
    shiprocketService.setShiprocketTransportForTest(async (url) => {
      const u = String(url);
      if (u.includes('/v1/external/auth/login')) {
        return { ok: true, status: 200, json: async () => ({ token: 'tok_cod_same' }) };
      }
      if (u.includes('/v1/external/courier/serviceability/')) {
        const isCodReq = new URL(u).searchParams.get('cod') === '1';
        if (!isCodReq) {
          // Prepaid recommends Courier 10 (prepaid-only ₹60 freight, cod=0)
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                recommended_courier_company_id: 10,
                available_courier_companies: [
                  { courier_company_id: 10, courier_name: 'Xpressbees Prepaid', rate: 60, freight_charge: 60, cod: 0, cod_charges: 0, etd: '2 days' },
                  { courier_company_id: 22, courier_name: 'BlueDart COD', rate: 130, freight_charge: 95, cod: 1, cod_charges: 45, etd: '3 days' }
                ]
              }
            })
          };
        }
        // COD filters strictly to cod=1 -> Courier 22 (₹95 freight + ₹45 COD)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              recommended_courier_company_id: 10,
              available_courier_companies: [
                { courier_company_id: 10, courier_name: 'Xpressbees Prepaid', rate: 60, freight_charge: 60, cod: 0, cod_charges: 0, etd: '2 days' },
                { courier_company_id: 22, courier_name: 'BlueDart COD', rate: 130, freight_charge: 95, cod: 1, cod_charges: 45, etd: '3 days' }
              ]
            }
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const quote = await magicCheckoutService.resolveStore2DeliveryQuote({
      deliveryPincode: '560001',
      subtotalPaise: 200000,
      weightGrams: 1000,
      allowCod: true
    });

    assert.equal(quote.serviceable, true);
    assert.equal(quote.courier_id, 10);
    assert.equal(quote.actual_shipping_cost_paise, 6000);
    assert.equal(quote.cod_available, true);
    assert.equal(quote.cod_courier_id, 22);
    assert.equal(quote.cod_courier_name, 'BlueDart COD');
    assert.equal(quote.actual_cod_shipping_cost_paise, 9500, 'COD freight must come from BlueDart COD (9500p), NOT Prepaid Xpressbees (6000p)');
    assert.equal(quote.actual_cod_cost_paise, 4500);
    // Customer tariff stays capped at ₹80 + ₹40 = ₹120 (12000p); COD subsidy = (9500 + 4500) - 12000 = 2000p (₹20)
    assert.equal(quote.shipping_fee_paise, 8000);
    assert.equal(quote.cod_fee_paise, 4000);
    assert.equal(quote.cod_subsidy_paise, 2000);
  });

  await t.test('3. Order eligibility & pickup location checks reject cancelled/refunded/failed/unverified shipments', async () => {
    resetEnv();
    const stateMap = new Map();
    const seed = (id, patch = {}) => {
      const ord = {
        id,
        store_id: 2,
        order_number: `MRSH-ELIG-${id}`,
        customer_name: 'Meera Nair',
        customer_email: 'meera@example.com',
        customer_phone: '9876543210',
        shipping_address: JSON.stringify({ name: 'Meera Nair', phone: '9876543210', address_line1: '10 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' }),
        payment_method: 'ONLINE',
        payment_status: 'paid',
        fulfillment_status: 'PROCESSING',
        refund_id: null,
        refund_status: null,
        shiprocket_order_id: null,
        shiprocket_status: null,
        subtotal: 129900,
        shipping_charge: 8000,
        cod_fee: 0,
        discount_total: 0,
        ready_to_ship_approved: 1,
        ready_to_ship_approved_by: 'ops@themarshans.shop',
        qc_passed: 1,
        physically_packed: 1,
        measurement_source: 'verified_physical',
        verified_weight_grams: 500,
        verified_dimensions_cm: JSON.stringify({ length: 18, breadth: 15, height: 15 }),
        ...patch
      };
      stateMap.set(id, ord);
      return ord;
    };

    let adhocCalls = 0;
    let pickupVerifiedFlag = 1;
    shiprocketService.setShiprocketTransportForTest(async (url) => {
      const u = String(url);
      if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_elig', company_id: 12694584 }) };
      if (u.includes('/v1/external/settings/company/pickup')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              shipping_address: [
                {
                  id: 178820728,
                  company_id: 12694584,
                  pickup_location: 'Primary',
                  address: 'Villa No. 31 E, Hirise Meadows',
                  address_2: 'Mallampet, Bachupally',
                  city: 'Hyderabad',
                  state: 'Telangana',
                  country: 'India',
                  pin_code: '500090',
                  name: 'Marshans Warehouse',
                  phone: '9876543210',
                  phone_verified: pickupVerifiedFlag,
                  status: 2
                }
              ]
            }
          })
        };
      }
      if (u.includes('/v1/external/channels')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 22202, name: 'THE MARSHANS Custom', type: 'CUSTOM', status: 1, company_id: 12694584 }]
          })
        };
      }
      if (u.includes('/v1/external/orders/create/adhoc')) {
        adhocCalls++;
        return { ok: true, status: 200, json: async () => ({ order_id: 5000 + adhocCalls, shipment_id: 6000 + adhocCalls }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    pool.execute = async (sql, params = []) => {
      const q = String(sql);
      if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
        return [[
          { COLUMN_NAME: 'shiprocket_order_id' }, { COLUMN_NAME: 'shiprocket_shipment_id' },
          { COLUMN_NAME: 'awb_code' }, { COLUMN_NAME: 'courier_name' }, { COLUMN_NAME: 'cod_fee' },
          { COLUMN_NAME: 'refund_id' }, { COLUMN_NAME: 'refund_status' }, { COLUMN_NAME: 'shiprocket_status' }
        ]];
      }
      if (q.includes('FROM orders WHERE id = ? AND store_id = 2')) {
        const o = stateMap.get(Number(params[0]));
        return [o ? [o] : []];
      }
      if (q.includes('FROM order_items')) return [[{ product_name: 'Lumo', sku: 'L1', quantity: 1, unit_price: 129900 }]];
      return [{ affectedRows: 1 }];
    };

    // Premature sync without forceDispatch defers cleanly
    seed(101);
    const rPremature = await magicCheckoutService.syncOrderToShiprocket({ orderId: 101, isCustomForge: false });
    assert.equal(rPremature.deferred, true);
    assert.equal(rPremature.code, 'AWAITING_READY_TO_SHIP_APPROVAL');

    // Missing Ready-to-Ship approval / unverified measurements rejected even with forceDispatch=true or env flag=true
    process.env.MARSHANS_SHIPROCKET_AUTO_CREATE_ON_PAYMENT = 'true';
    seed(106, { ready_to_ship_approved: 0, qc_passed: 0, physically_packed: 0, measurement_source: 'estimated_profile' });
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 106, forceDispatch: true })).code, 'READY_TO_SHIP_APPROVAL_REQUIRED');
    seed(107, { measurement_source: 'estimated_profile' });
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 107, forceDispatch: true })).code, 'VERIFIED_PHYSICAL_MEASUREMENTS_REQUIRED');
    delete process.env.MARSHANS_SHIPROCKET_AUTO_CREATE_ON_PAYMENT;

    // Cancelled, refunded, failed, invalid PIN rejected even with forceDispatch=true
    seed(102, { fulfillment_status: 'CANCELLED', payment_method: 'COD', payment_status: 'pending' });
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 102, forceDispatch: true })).code, 'ORDER_CANCELLED_OR_INELIGIBLE');

    seed(103, { payment_status: 'refunded', refund_id: 'rfnd_123' });
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 103, forceDispatch: true })).code, 'ORDER_REFUNDED');

    seed(104, { payment_status: 'failed', payment_method: 'COD' });
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 104, forceDispatch: true })).code, 'PAYMENT_FAILED');

    seed(105, { shipping_address: JSON.stringify({ name: 'Meera', phone: '9876543210', address_line1: '10 MG Rd', city: 'BLR', pincode: '5600' }) });
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 105, forceDispatch: true })).code, 'INVALID_SHIPPING_ADDRESS');

    // Unverified pickup location (Ticket #10780636) blocks dispatch safely
    pickupVerifiedFlag = 0;
    shiprocketService.clearCaches();
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 101, forceDispatch: true })).code, 'PICKUP_PHONE_UNVERIFIED');

    // Missing pickup location blocks dispatch safely
    pickupVerifiedFlag = 1;
    shiprocketService.clearCaches();
    assert.equal((await magicCheckoutService.syncOrderToShiprocket({ orderId: 101, forceDispatch: true, pickupLocation: 'NonExistentHub' })).code, 'PICKUP_LOCATION_NOT_FOUND');

    assert.equal(adhocCalls, 0, 'No external Shiprocket order should be created when ineligible or pickup unverified');
  });

  await t.test('4. Concurrency claim & ambiguous timeout trigger SYNC_UNCERTAIN + remote reconciliation without duplicates', async () => {
    resetEnv();
    process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED = 'true';
    process.env.MARSHANS_SHIPROCKET_PICKUP_ID = '178820728';
    process.env.MARSHANS_SHIPROCKET_PICKUP_ADDRESS = 'Villa No. 31 E, Hirise Meadows, Mallampet, Bachupally, Hyderabad, Telangana India PIN 500090';
    process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
    process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '22202';
    const ord = {
      id: 201,
      store_id: 2,
      order_number: 'MRSH-RACE-201',
      customer_name: 'Vikram Mehta',
      customer_email: 'vikram@example.com',
      customer_phone: '9876543210',
      shipping_address: JSON.stringify({ name: 'Vikram Mehta', phone: '9876543210', address_line1: '18 Jubilee Hills', city: 'Hyderabad', state: 'Telangana', pincode: '500033' }),
      payment_method: 'ONLINE',
      payment_status: 'paid',
      fulfillment_status: 'PROCESSING',
      refund_id: null,
      refund_status: null,
      shiprocket_order_id: null,
      shiprocket_shipment_id: null,
      awb_code: null,
      courier_name: null,
      shiprocket_status: null,
      subtotal: 129900,
      shipping_charge: 8000,
      cod_fee: 0,
      discount_total: 0,
      ready_to_ship_approved: 1,
      ready_to_ship_approved_by: 'ops@themarshans.shop',
      qc_passed: 1,
      physically_packed: 1,
      measurement_source: 'verified_physical',
      verified_weight_grams: 500,
      verified_dimensions_cm: JSON.stringify({ length: 18, breadth: 15, height: 15 })
    };

    let adhocCalls = 0;
    let searchCalls = 0;
    let adhocMode = 'timeout';
    shiprocketService.setShiprocketTransportForTest(async (url) => {
      const u = String(url);
      if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_race', company_id: 12694584 }) };
      if (u.includes('/v1/external/settings/company/pickup')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              shipping_address: [
                {
                  id: 178820728,
                  company_id: 12694584,
                  pickup_location: 'Primary',
                  address: 'Villa No. 31 E, Hirise Meadows',
                  address_2: 'Mallampet, Bachupally',
                  city: 'Hyderabad',
                  state: 'Telangana',
                  country: 'India',
                  pin_code: '500090',
                  name: 'Marshans Warehouse',
                  phone: '9876543210',
                  phone_verified: 0,
                  status: 2
                }
              ]
            }
          })
        };
      }
      if (u.includes('/v1/external/channels')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 22202, name: 'THE MARSHANS Custom', type: 'CUSTOM', status: 1, company_id: 12694584 }]
          })
        };
      }
      if (u.includes('/v1/external/orders/create/adhoc')) {
        adhocCalls++;
        if (adhocMode === 'timeout') {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'AbortError';
          throw err;
        }
        return { ok: true, status: 200, json: async () => ({ order_id: 99001, shipment_id: 99002 }) };
      }
      if (u.includes('/v1/external/orders?search=')) {
        searchCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 88111,
              channel_id: 22202,
              company_id: 12694584,
              channel_order_id: 'MRSH-RACE-201',
              shipments: [{ id: 88222, awb: 'AWBRECON88', courier: 'Delhivery Air' }]
            }]
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    pool.execute = async (sql, params = []) => {
      const q = String(sql);
      if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
        return [[
          { COLUMN_NAME: 'shiprocket_order_id' }, { COLUMN_NAME: 'shiprocket_shipment_id' },
          { COLUMN_NAME: 'awb_code' }, { COLUMN_NAME: 'courier_name' }, { COLUMN_NAME: 'cod_fee' },
          { COLUMN_NAME: 'refund_id' }, { COLUMN_NAME: 'refund_status' }, { COLUMN_NAME: 'shiprocket_status' }
        ]];
      }
      if (q.includes('FROM orders WHERE id = ? AND store_id = 2')) return [[{ ...ord }]];
      if (q.includes("SET shiprocket_status = 'DISPATCHING'")) {
        if (ord.shiprocket_order_id || ['DISPATCHING', 'SYNC_UNCERTAIN'].includes(ord.shiprocket_status)) {
          return [{ affectedRows: 0 }];
        }
        ord.shiprocket_status = 'DISPATCHING';
        return [{ affectedRows: 1 }];
      }
      if (q.includes('UPDATE orders SET shiprocket_status = ?')) {
        ord.shiprocket_status = params[0];
        return [{ affectedRows: 1 }];
      }
      if (q.includes('SET shiprocket_order_id = ?')) {
        ord.shiprocket_order_id = params[0];
        ord.shiprocket_shipment_id = params[1];
        ord.awb_code = params[2];
        ord.courier_name = params[3];
        ord.shiprocket_status = params[4];
        return [{ affectedRows: 1 }];
      }
      if (q.includes('FROM order_items')) return [[{ product_name: 'Lumo', sku: 'L1', quantity: 1, unit_price: 129900 }]];
      return [{ affectedRows: 1 }];
    };

    // 4a. Concurrent timeout call -> locks as SYNC_UNCERTAIN and blocks parallel caller
    const [r1, r2] = await Promise.all([
      magicCheckoutService.syncOrderToShiprocket({ orderId: 201, forceDispatch: true }),
      magicCheckoutService.syncOrderToShiprocket({ orderId: 201, forceDispatch: true })
    ]);
    assert.equal(adhocCalls, 1, 'Only one remote createAdhocOrder attempt may occur under race');
    assert.equal(ord.shiprocket_status, 'SYNC_UNCERTAIN');
    assert.ok(r1.ambiguous || r2.ambiguous);

    // 4b. Subsequent call reconciles externally via GET /orders?search= instead of blind duplicate retry!
    adhocMode = 'ok';
    const rReconciled = await magicCheckoutService.syncOrderToShiprocket({ orderId: 201, forceDispatch: true });
    assert.equal(searchCalls, 1);
    assert.equal(adhocCalls, 1, 'Remote reconciliation must recover existing order without calling createAdhocOrder again!');
    assert.equal(rReconciled.reconciled, true);
    assert.equal(ord.shiprocket_order_id, 88111);
    assert.equal(ord.awb_code, 'AWBRECON88');
  });

  await t.test('5. Shiprocket webhook deduplicates repeat timeline scans and blocks stale terminal downgrades', async () => {
    resetEnv();
    let histRows = [];
    const ordRow = {
      id: 301,
      order_number: 'MRSH-WH-301',
      store_id: 2,
      customer_email: 'buyer@example.com',
      customer_name: 'Buyer',
      customer_phone: '9876543210',
      shipping_address: JSON.stringify({ name: 'Buyer', phone: '9876543210' }),
      shiprocket_order_id: '77701',
      awb_code: 'AWB301',
      current_fulfillment_status: 'DELIVERED',
      shiprocket_status: 'DELIVERED'
    };

    pool.execute = async (sql, params = []) => {
      const q = String(sql);
      if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'shiprocket_status' }]];
      if (q.includes('FROM orders') && (q.includes('WHERE store_id = 2') || q.includes('WHERE store_id = ?'))) return [[{ ...ordRow }]];
      if (q.includes('SELECT shiprocket_status FROM orders WHERE id = ?')) return [[{ shiprocket_status: ordRow.shiprocket_status }]];
      if (q.includes('SELECT id FROM order_status_history')) {
        const hit = histRows.find((h) => h.order_id === params[0] && h.note === params[1]);
        return [hit ? [{ id: hit.id }] : []];
      }
      if (q.includes('INSERT INTO order_status_history')) {
        histRows.push({ id: histRows.length + 1, order_id: params[0], status: params[1], note: params[3] });
        return [{ insertId: histRows.length }];
      }
      if (q.includes('UPDATE orders')) {
        // Check that terminal status is never downgraded by stale IN TRANSIT
        assert.equal(q.includes('fulfillment_status = ?'), false, 'Terminal DELIVERED order must not be downgraded in SQL');
        return [{ affectedRows: 1 }];
      }
      return [[]];
    };

    const payload = {
      order_id: 77701,
      channel_order_id: 'MRSH-WH-301',
      awb: 'AWB301',
      courier_name: 'Delhivery',
      current_status: 'IN TRANSIT',
      current_timestamp: '2026-12-26 11:00:00'
    };

    const w1 = await magicCheckoutService.handleShiprocketWebhook(payload, process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET);
    const w2 = await magicCheckoutService.handleShiprocketWebhook(payload, process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET);
    assert.equal(w1.updated, false);
    assert.equal(w1.stale_downgrade_blocked, true);
    assert.equal(w2.stale_downgrade_blocked, true);
    assert.equal(histRows.length, 0, 'Stale Shiprocket downgrade must NOT write history milestones');
  });
});
