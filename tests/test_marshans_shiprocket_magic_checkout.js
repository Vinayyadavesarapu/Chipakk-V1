const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const originalFetch = global.fetch;
const { pool } = require('../server/config/database');
const originalPoolExecute = pool.execute.bind(pool);
const originalGetConnection = pool.getConnection.bind(pool);

const shiprocketService = require('../server/services/shiprocketService');
const addressService = require('../server/services/addressService');
const magicCheckoutService = require('../server/services/magicCheckoutService');
const magicCheckoutController = require('../server/controllers/magicCheckoutController');
const whatsappNotificationService = require('../server/services/whatsappNotificationService');

whatsappNotificationService.setMetaApiTransportForTest(async () => ({
  statusCode: 200,
  body: { messages: [{ id: 'wamid.mock_shiprocket_suite' }] }
}));

const makeMockRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    set() { return this; },
    status(code) { out.statusCode = code; return this; },
    json(payload) { out.body = payload; return out; },
    out
  };
};

test.afterEach(() => {
  global.fetch = originalFetch;
  pool.execute = originalPoolExecute;
  pool.getConnection = originalGetConnection;
  shiprocketService.clearCaches();
  magicCheckoutService.clearSchemaCache();
  delete process.env.MARSHANS_SHIPROCKET_EMAIL;
  delete process.env.MARSHANS_SHIPROCKET_PASSWORD;
  delete process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE;
  delete process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION;
  delete process.env.MARSHANS_SHIPROCKET_PICKUP_ID;
  delete process.env.MARSHANS_SHIPROCKET_PICKUP_ADDRESS;
  delete process.env.MARSHANS_SHIPROCKET_COMPANY_ID;
  delete process.env.MARSHANS_SHIPROCKET_CHANNEL_ID;
  delete process.env.MARSHANS_SHIPROCKET_BRAND_NAME;
  delete process.env.MARSHANS_SHIPROCKET_API_ONLY_PICKUP_ALLOWED;
  delete process.env.MARSHANS_SHIPROCKET_REQUIRE_PICKUP_OTP;
  delete process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET;
  delete process.env.MARSHANS_RAZORPAY_KEY_ID;
  delete process.env.MARSHANS_RAZORPAY_KEY_SECRET;
  delete process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET;
  delete process.env.MARSHANS_RAZORPAY_CHECKOUT_CONFIG_ID;
  delete process.env.MARSHANS_CUSTOMER_SHIPPING_FEE_PAISE;
  delete process.env.MARSHANS_CUSTOMER_COD_FEE_PAISE;
});

test('1. Shiprocket Store 1 fails closed until CHIPAKK_SHIPROCKET_ENABLED=true and never inherits Store 2 creds', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  delete process.env.CHIPAKK_SHIPROCKET_ENABLED;
  delete process.env.CHIPAKK_SHIPROCKET_EMAIL;

  await assert.rejects(
    () => shiprocketService.checkServiceabilityAndRate({ storeId: 1, deliveryPincode: '560001' }),
    (err) => err.statusCode === 403 && /Store ID 2|disabled/i.test(err.message)
  );
  assert.equal(shiprocketService.getShiprocketConfig(1).configured, false);
});

test('2. Shiprocket checkServiceabilityAndRate computes exact freight + COD paise and retries on 401', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  let calls = [];
  let tokenAttempt = 0;
  let svcAttempt = 0;
  global.fetch = async (url, opts) => {
    calls.push({ url, method: opts.method });
    if (url.includes('/v1/external/auth/login')) {
      tokenAttempt += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: `jwt_token_${tokenAttempt}` })
      };
    }
    if (url.includes('/v1/external/courier/serviceability')) {
      svcAttempt += 1;
      if (svcAttempt === 1) {
        return { ok: false, status: 401, json: async () => ({ message: 'Token expired' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            recommended_courier_company_id: 42,
            available_courier_companies: [
              { courier_company_id: 42, courier_name: 'Delhivery Air', freight_charge: 94.5, cod: 1, cod_charges: 45, etd: '4 days' },
              { courier_company_id: 99, courier_name: 'BlueDart', freight_charge: 120, cod: 0, cod_charges: 0, etd: '3 days' }
            ]
          }
        })
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const result = await shiprocketService.checkServiceabilityAndRate({
    storeId: 2,
    deliveryPincode: '560060',
    weightGrams: 1500,
    cod: true
  });

  assert.equal(result.available, true);
  assert.equal(result.serviceable, true);
  assert.equal(result.cod_available, true);
  assert.equal(result.shipping_fee_paise, 9450);
  assert.equal(result.cod_fee_paise, 4500);
  assert.equal(result.courier_name, 'Delhivery Air');
  assert.equal(tokenAttempt, 2, 'Should refresh JWT token once on 401');
});

test('3. Shiprocket non-COD pincode strictly sets cod_available=false and cod_fee_paise=0', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  global.fetch = async (url) => {
    if (url.includes('/auth/login')) {
      return { ok: true, status: 200, json: async () => ({ token: 'tok_1' }) };
    }
    if (url.includes('/courier/serviceability')) {
      const u = new URL(url);
      const isCod = u.searchParams.get('cod') === '1';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            available_courier_companies: isCod
              ? [{ courier_company_id: 1, courier_name: 'PrepaidOnly', freight_charge: 88, cod: 0, cod_charges: 30 }]
              : [{ courier_company_id: 1, courier_name: 'PrepaidOnly', freight_charge: 88, cod: 0, cod_charges: 0, etd: '5 days' }]
          }
        })
      };
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const quote = await shiprocketService.getCombinedDeliveryQuote({
    deliveryPincode: '795001',
    weightGrams: 1000,
    allowCod: true
  });

  assert.equal(quote.available, true);
  assert.equal(quote.serviceable, true);
  assert.equal(quote.shipping_fee_paise, 8800);
  assert.equal(quote.cod_available, false);
  assert.equal(quote.cod_fee_paise, 0, 'cod_fee_paise must be 0 when cod_available=false');
});

test('4. Shiprocket webhook x-api-key verification rejects tampered token timing-safely', () => {
  process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET = 'sr_secret_123456';
  assert.equal(shiprocketService.verifyWebhookToken('sr_secret_123456'), true);
  assert.equal(shiprocketService.verifyWebhookToken('sr_secret_000000'), false);
  assert.equal(shiprocketService.verifyWebhookToken('short'), false);
  assert.equal(shiprocketService.verifyWebhookToken(''), false);
});

test('5. Address fingerprint deduplicates normalized addresses', () => {
  const fp1 = addressService.computeAddressFingerprint({
    full_name: '  Aarav  Sharma ',
    phone: '+91 98765-43210',
    address_line: 'Flat 4B, Prestige Tech Park',
    address_line2: 'Outer Ring Road',
    city: 'Bengaluru',
    state: 'Karnataka',
    pincode: '560103'
  });
  const fp2 = addressService.computeAddressFingerprint({
    full_name: 'aarav sharma',
    phone: '9876543210',
    address_line: 'flat 4b, prestige tech park',
    address_line2: 'outer ring road',
    city: 'bengaluru ',
    state: 'karnataka',
    pincode: '560103'
  });
  assert.equal(fp1, fp2);
  assert.equal(fp1.length, 64);
});

test('6. Guest order HMAC token rejects tampering & enforces Store ID isolation in routes', async () => {
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'rzp_test_secret';
  const token = magicCheckoutService.signGuestOrderToken({
    orderId: 501,
    orderNumber: 'MRSH-123456',
    isCustomForge: false
  });
  assert.ok(token);
  const verified = magicCheckoutService.verifyGuestOrderToken(token);
  assert.equal(verified.oid, 501);
  assert.equal(verified.onum, 'MRSH-123456');

  const [p, s] = token.split('.');
  const tampered = `${p}.${s.slice(0, -1)}${s.slice(-1) === 'a' ? 'b' : 'a'}`;
  assert.equal(magicCheckoutService.verifyGuestOrderToken(tampered), null);

  // Route controller rejects Store 1
  const resStore1 = makeMockRes();
  await magicCheckoutController.quoteDeliveryHandler(
    { storeId: 1, body: { pincode: '560001' } },
    resStore1,
    (err) => { throw err; }
  );
  assert.equal(resStore1.out.statusCode, 403);
});

test('7. Magic Checkout S2S contracts: Promotions List/Apply and Shipping Info prevent double charging', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  const mockSession = {
    id: 7,
    session_token: 'MRSHCHK_TEST_1',
    store_id: 2,
    customer_id: 99,
    razorpay_order_id: 'order_MagicTest123',
    items_subtotal_paise: 369900,
    total_weight_grams: 1000,
    package_dimensions_cm: JSON.stringify({ length: 22, breadth: 20, height: 35 }),
    cod_eligible: 1,
    status: 'initiated'
  };

  pool.execute = async (sql, params = []) => {
    if (sql.includes('FROM magic_checkout_sessions')) {
      return [[mockSession]];
    }
    if (sql.includes('FROM coupons') && sql.toLowerCase().includes('active = 1')) {
      return [[{
        id: 1,
        code: 'MARSH10',
        discount_type: 'percent',
        discount_value: 10,
        min_order_value: 100000,
        max_discount_amount: 50000,
        usage_limit: 0,
        usage_count: 0,
        active: 1
      }]];
    }
    if (sql.includes('FROM coupons')) {
      if (params && params[0] && String(params[0]).toUpperCase() !== 'MARSH10') {
        return [[]];
      }
      return [[{
        id: 1,
        store_id: 2,
        code: 'MARSH10',
        discount_type: 'percent',
        discount_value: 10,
        min_order_value: 100000,
        max_discount_amount: 50000,
        active: 1,
        starts_at: null,
        expires_at: null,
        usage_limit: 0,
        usage_count: 0,
        per_customer_limit: 5
      }]];
    }
    if (sql.includes('coupon_usage')) {
      return [[{ used: 0 }]];
    }
    return [[]];
  };

  global.fetch = async (url) => {
    if (url.includes('/auth/login')) {
      return { ok: true, status: 200, json: async () => ({ token: 'tok_magic' }) };
    }
    if (url.includes('/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            available_courier_companies: [
              { courier_company_id: 5, courier_name: 'Xpressbees', freight_charge: 112, cod: 1, cod_charges: 49, etd: '3-5 days' }
            ]
          }
        })
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // A. Get Promotions returns raw { promotions: [...] }
  const resList = makeMockRes();
  await magicCheckoutController.magicGetPromotionsHandler(
    { body: { order_id: 'order_MagicTest123', email: 'buyer@example.com' } },
    resList,
    (e) => { throw e; }
  );
  assert.equal(resList.out.statusCode, 200);
  assert.equal(resList.out.body.promotions[0].code, 'MARSH10');

  // B. Apply Promotions returns exact { promotion: { code, value } } in paise
  const resApplyOk = makeMockRes();
  await magicCheckoutController.magicApplyPromotionHandler(
    { body: { order_id: 'order_MagicTest123', code: 'MARSH10' } },
    resApplyOk,
    (e) => { throw e; }
  );
  assert.equal(resApplyOk.out.statusCode, 200);
  assert.equal(resApplyOk.out.body.promotion.code, 'MARSH10');
  assert.equal(resApplyOk.out.body.promotion.value, 36990); // 10% of 369900 paise

  // C. Invalid coupon returns 400 with failure_reason
  const resApplyFail = makeMockRes();
  await magicCheckoutController.magicApplyPromotionHandler(
    { body: { order_id: 'order_MagicTest123', code: 'BADCODE' } },
    resApplyFail,
    (e) => { throw e; }
  );
  assert.equal(resApplyFail.out.statusCode, 400);
  assert.ok(typeof resApplyFail.out.body.failure_reason === 'string' && resApplyFail.out.body.failure_reason.length > 0);

  // D. Shipping Info returns approved customer charges (₹80 shipping + ₹40 COD) while tracking Shiprocket freight (₹112 + ₹49) as internal subsidy
  const resShip = makeMockRes();
  await magicCheckoutController.magicShippingInfoHandler(
    {
      body: {
        razorpay_order_id: 'order_MagicTest123',
        addresses: [
          { id: '0', zipcode: '560060', state_code: 'KA', country: 'IN' },
          { id: '1', zipcode: '10001', state_code: 'NY', country: 'US' }
        ]
      }
    },
    resShip,
    (e) => { throw e; }
  );
  assert.equal(resShip.out.statusCode, 200);
  assert.equal(resShip.out.body.addresses.length, 2);
  const inMethod = resShip.out.body.addresses[0].shipping_methods[0];
  assert.equal(inMethod.serviceable, true);
  assert.equal(inMethod.shipping_fee, 8000, 'Customer shipping fee must be approved ₹80 (8000 paise)');
  assert.equal(inMethod.cod, true);
  assert.equal(inMethod.cod_fee, 4000, 'Customer COD fee must be approved ₹40 (4000 paise)');
  assert.equal(inMethod.actual_shipping_cost_paise, undefined, 'Must not expose internal courier cost in Razorpay payload');
  assert.equal(inMethod.shipping_subsidy_paise, undefined, 'Must not expose internal subsidy in Razorpay payload');

  const intlMethod = resShip.out.body.addresses[1].shipping_methods[0];
  assert.equal(intlMethod.serviceable, false);
  assert.equal(intlMethod.cod, false);
  assert.equal(intlMethod.cod_fee, 0);
});

test('8. Webhook order.placed reconciles Magic Checkout COD order + triggers Shiprocket with exact fees', async () => {
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_marshans';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'rzp_test_secret_key';
  process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET = 'wh_test_secret_marshans';
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
  process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '22202';

  const paymentService = require('../server/services/paymentService');
  const insertedParams = [];
  let shiprocketAdhocBody = null;

  const mockSess = {
    id: 19,
    session_token: 'MRSHCHK_COD_1',
    store_id: 2,
    firebase_uid: null,
    customer_id: null,
    guest_session_id: 'guest_sess_abc',
    order_kind: 'retail',
    razorpay_order_id: 'order_MagicCod999',
    items_subtotal_paise: 200000, // ₹2,000
    discount_paise: 20000,        // ₹200
    shipping_fee_paise: 8000,     // ₹80
    cod_fee_paise: 4000,          // ₹40
    total_weight_grams: 800,
    applied_coupon_code: 'SAVE200',
    cod_eligible: 1,
    status: 'initiated',
    items_snapshot: JSON.stringify([{
      order_kind: 'retail',
      marshans_product_id: 11,
      product_id: null,
      product_name: 'LUMO Lamp',
      sku: 'LUMO-01',
      unit_price_paise: 200000,
      quantity: 1,
      total_price_paise: 200000,
      weight_grams: 800
    }])
  };

  const mockConn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params = []) => {
      if (sql.includes('FROM magic_checkout_sessions')) return [[mockSess]];
      if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'store_id' }, { COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'checkout_session_id' }, { COLUMN_NAME: 'marshans_product_id' }]];
      if (sql.includes('FROM users')) return [[]];
      if (sql.includes('INSERT INTO users')) return [{ insertId: 777 }];
      if (sql.includes('FROM coupons')) return [[{ id: 3 }]];
      if (sql.includes('INSERT INTO orders')) {
        insertedParams.push({ sql, params });
        return [{ insertId: 888 }];
      }
      return [{ insertId: 1 }];
    }
  };

  pool.getConnection = async () => mockConn;
  pool.execute = async (sql) => {
    if (sql.includes('FROM payments WHERE raw_event_reference')) return [[]];
    if (sql.includes('FROM magic_checkout_sessions')) return [[mockSess]];
    if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'shiprocket_order_id' }, { COLUMN_NAME: 'shiprocket_shipment_id' }, { COLUMN_NAME: 'awb_code' }, { COLUMN_NAME: 'courier_name' }, { COLUMN_NAME: 'cod_fee' }]];
    if (sql.includes('FROM orders WHERE id')) {
      return [[{
        id: 888,
        order_number: 'MRSH-COD888',
        store_id: 2,
        customer_name: 'Guest Buyer',
        customer_email: 'guest@example.com',
        customer_phone: '9876543210',
        shipping_address: JSON.stringify({ name: 'Guest Buyer', phone: '9876543210', address_line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560001', country: 'India' }),
        subtotal: 200000,
        discount_total: 20000,
        shipping_charge: 8000,
        cod_fee: 4000,
        total_price: 192000,
        payment_method: 'COD',
        payment_status: 'pending',
        ready_to_ship_approved: 1,
        ready_to_ship_approved_by: 'ops@themarshans.shop',
        qc_passed: 1,
        physically_packed: 1,
        measurement_source: 'verified_physical',
        verified_weight_grams: 500,
        verified_dimensions_cm: JSON.stringify({ length: 18, breadth: 15, height: 15 })
      }]];
    }
    if (sql.includes('FROM order_items')) {
      return [[{ product_name: 'LUMO Lamp', sku: 'LUMO-01', quantity: 1, unit_price: 200000 }]];
    }
    return [[]];
  };

  global.fetch = async (url, opts = {}) => {
    if (url.includes('/v1/orders/order_MagicCod999')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'order_MagicCod999',
          status: 'attempted',
          amount: 192000,
          amount_paid: 0,
          shipping_fee: 8000,
          cod_fee: 4000,
          promotions: [{ code: 'SAVE200', value: 20000 }],
          customer_details: {
            name: 'Guest Buyer',
            email: 'guest@example.com',
            contact: '+919876543210',
            shipping_address: {
              name: 'Guest Buyer',
              contact: '9876543210',
              line1: '12 MG Road',
              line2: 'Indiranagar',
              city: 'Bengaluru',
              state: 'Karnataka',
              zipcode: '560001',
              country: 'IN'
            }
          }
        })
      };
    }
    if (url.includes('/v1/external/auth/login')) {
      return { ok: true, status: 200, json: async () => ({ token: 'sr_tok', company_id: 12694584 }) };
    }
    if (url.includes('/v1/external/settings/company/pickup')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            shipping_address: [
              { id: 101, company_id: 12694584, pickup_location: 'Primary', address: '12 Road 12 Banjara Hills', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Marshans Dispatch', phone: '9876543210', phone_verified: 1, status: 2 }
            ]
          }
        })
      };
    }
    if (url.includes('/v1/external/channels')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 22202, name: 'THE MARSHANS Custom', type: 'CUSTOM', status: 1, company_id: 12694584 }]
        })
      };
    }
    if (url.includes('/v1/external/orders/create/adhoc')) {
      shiprocketAdhocBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ order_id: 445566, shipment_id: 778899, awb_code: 'AWB12345', courier_name: 'Delhivery' })
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const payloadStr = JSON.stringify({
    event_id: 'evt_cod_placed_1',
    event: 'order.placed',
    payload: { order: { entity: { id: 'order_MagicCod999' } } }
  });
  const sig = crypto.createHmac('sha256', process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET).update(payloadStr).digest('hex');

  const res = await paymentService.handleWebhook(payloadStr, sig);
  assert.equal(res.status, 'reconciled_cod');
  assert.equal(res.payment_status, 'pending');
  assert.ok(insertedParams.length === 1);
  // Check authoritative total_price stored in orders = 200000 - 20000 + 8000 + 4000 = 192000 paise (no double charge!)
  assert.ok(insertedParams[0].params.includes(192000), 'Order total must equal 192000 paise without double charges');
  // Placement webhook must NEVER prematurely create a Shiprocket shipment before Ready to Ship approval
  assert.equal(shiprocketAdhocBody, null, 'Order placement must not prematurely create Shiprocket shipment');

  const dispatchRes = await magicCheckoutService.syncOrderToShiprocket({ orderId: 888, isCustomForge: false, forceDispatch: true });
  assert.equal(dispatchRes.created, true);
  assert.ok(shiprocketAdhocBody, 'Shiprocket adhoc order should be created upon Ready to Ship dispatch');
  assert.equal(shiprocketAdhocBody.payment_method, 'COD');
  assert.equal(shiprocketAdhocBody.sub_total, 2000);
  assert.equal(shiprocketAdhocBody.shipping_charges, 80);
  assert.equal(shiprocketAdhocBody.transaction_charges, 40);
  assert.equal(shiprocketAdhocBody.total_discount, 200);
});

test('9. Velocity is retired across both stores and Store 1 uses isolated Shiprocket config only', async () => {
  const fs = require('fs');
  const path = require('path');
  assert.equal(fs.existsSync(path.join(__dirname, '../server/services/velocityService.js')), false, 'velocityService.js must be deleted');

  // Even when Store 2 Shiprocket creds exist, Store 1 stays unconfigured & disabled until explicit Store 1 setup
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  delete process.env.CHIPAKK_SHIPROCKET_ENABLED;
  delete process.env.CHIPAKK_SHIPROCKET_EMAIL;
  delete process.env.CHIPAKK_SHIPROCKET_PASSWORD;
  delete process.env.CHIPAKK_SHIPROCKET_PICKUP_PINCODE;

  assert.equal(shiprocketService.getShiprocketConfig(2).configured, true);
  assert.equal(shiprocketService.getShiprocketConfig(1).enabled, false);
  assert.equal(shiprocketService.getShiprocketConfig(1).configured, false);

  const reqOut = await shiprocketService.createAdhocOrder({ order_number: 'CHP-1' }, { storeId: 1 });
  assert.equal(reqOut.created, false);
  assert.equal(reqOut.reason, 'shiprocket_disabled');
});

test('10. Store 2 serviceability & live tracking routes exclusively use Shiprocket (fail safely when unconfigured)', async () => {
  const orderController = require('../server/controllers/orderController');
  const requestedUrls = [];

  global.fetch = async (url) => {
    requestedUrls.push(String(url));
    if (String(url).includes('/v1/external/auth/login')) {
      return { ok: true, status: 200, json: async () => ({ token: 'sr_tok_track' }) };
    }
    if (String(url).includes('/v1/external/courier/track/awb/SR-AWB-999')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tracking_data: {
            track_url: 'https://shiprocket.co/tracking/SR-AWB-999',
            shipment_track: [{ courier_name: 'Delhivery Air', current_status: 'In Transit', pickup_date: '2026-12-20' }],
            shipment_track_activities: [{ activity: 'Departed Hyderabad Hub', location: 'Hyderabad' }]
          }
        })
      };
    }
    if (String(url).includes('/v1/external/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            available_courier_companies: [
              { courier_company_id: 77, courier_name: 'Delhivery Surface', freight_charge: 96, cod: 1, cod_charges: 42, etd: '4 days' }
            ]
          }
        })
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  // Case A: Shiprocket unconfigured -> Store 2 resolveStore2DeliveryQuote & serviceability fail safely, zero Velocity calls
  const unconfQuote = await magicCheckoutService.resolveStore2DeliveryQuote({ deliveryPincode: '560001', subtotalPaise: 199900 });
  assert.equal(unconfQuote.available, false);
  assert.equal(unconfQuote.serviceable, false);
  assert.equal(unconfQuote.shipping_fee_paise, 0);
  assert.equal(unconfQuote.cod_available, false);
  assert.equal(unconfQuote.rate_source, 'shiprocket_unconfigured');
  assert.equal(requestedUrls.length, 0);

  // Case B: Shiprocket configured -> Store 2 checkOrderServiceabilityHandler calls Shiprocket exclusively
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  const svcRes = makeMockRes();
  await orderController.checkOrderServiceabilityHandler(
    { storeId: 2, body: { pincode: '560001', payment_mode: 'cod' } },
    svcRes,
    (e) => { throw e; }
  );
  assert.equal(svcRes.out.statusCode, 200);
  assert.equal(svcRes.out.body.data.serviceable, true);
  assert.equal(svcRes.out.body.data.rate_source, 'shiprocket');
  assert.equal(svcRes.out.body.data.shipping_fee_paise, 8000, 'Approved customer prepaid/base shipping is ₹80');
  assert.equal(svcRes.out.body.data.cod_fee_paise, 4000, 'Approved customer COD fee is ₹40');
  assert.ok(requestedUrls.every((u) => !u.includes('velocity')), 'Store 2 must never call Velocity URLs');

  // Case C: Store 2 order tracking uses Shiprocket AWB endpoint exclusively
  pool.execute = async (sql) => {
    if (sql.includes('FROM users')) return [[{ id: 10, email: 'c@example.com' }]];
    if (sql.includes('FROM orders')) {
      return [[{
        id: 321,
        order_number: 'MRSH-321',
        store_id: 2,
        customer_id: 10,
        fulfillment_status: 'shipped',
        payment_status: 'paid',
        courier_name: 'Delhivery Air',
        awb_code: 'SR-AWB-999'
      }]];
    }
    return [[]];
  };

  const trkRes = makeMockRes();
  await orderController.getCustomerOrderTrackingHandler(
    { storeId: 2, params: { id: '321' }, user: { uid: 'fb_uid_10', email: 'c@example.com', emailVerified: true } },
    trkRes,
    (e) => { throw e; }
  );
  assert.equal(trkRes.out.statusCode, 200);
  assert.equal(trkRes.out.body.data.tracking_no, 'SR-AWB-999');
  assert.equal(trkRes.out.body.data.current_status, 'In Transit');
  assert.equal(trkRes.out.body.data.courier, 'Delhivery Air');
  assert.equal(trkRes.out.body.data.activities.length, 1);
  assert.ok(requestedUrls.some((u) => u.includes('/v1/external/courier/track/awb/SR-AWB-999')));
  assert.ok(requestedUrls.every((u) => !u.includes('velocity')), 'Tracking for Store 2 must never call Velocity');
});

test('11. Paid-only gate: Shiprocket order sync strictly refuses unpaid non-COD orders', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  let shiprocketCalled = false;
  global.fetch = async () => { shiprocketCalled = true; return { ok: true, status: 200, json: async () => ({}) }; };

  pool.execute = async (sql) => {
    if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'shiprocket_order_id' }]];
    if (sql.includes('FROM orders')) {
      return [[{ id: 55, order_number: 'MRSH-UNPAID', store_id: 2, payment_method: 'ONLINE', payment_status: 'pending' }]];
    }
    if (sql.includes('FROM custom_forge_orders')) {
      return [[{ id: 56, order_number: 'CF-MRSH-2026-PRINT', store_id: 2, payment_method: 'ONLINE', payment_status: 'paid', production_status: 'printing' }]];
    }
    return [[]];
  };

  const unpaidSync = await magicCheckoutService.syncOrderToShiprocket({ orderId: 55, isCustomForge: false });
  assert.equal(unpaidSync.synced, false);
  assert.equal(shiprocketCalled, false, 'Unpaid non-COD orders must NEVER be sent to Shiprocket');

  // Custom Forge paid order still in printing must NEVER dispatch even if forceDispatch=true
  const cfPreQcSync = await magicCheckoutService.syncOrderToShiprocket({ orderId: 56, isCustomForge: true, forceDispatch: true });
  assert.equal(cfPreQcSync.synced, false);
  assert.equal(cfPreQcSync.deferred, true);
  assert.equal(shiprocketCalled, false, 'Pre-QC Custom Forge orders must NEVER be dispatched to Shiprocket');
});

test('12. Approved Customer Tariff (₹80 + ₹40) vs Actual Shiprocket Costs (₹112 + ₹49) => ₹41 Total Subsidy', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
  process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '22202';
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_marshans';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'rzp_test_secret_key';
  process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET = 'wh_test_secret_marshans';

  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) {
      return { ok: true, status: 200, json: async () => ({ token: 'sr_tok_subsidy', company_id: 12694584 }) };
    }
    if (u.includes('/v1/external/settings/company/pickup')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            shipping_address: [
              { id: 101, company_id: 12694584, pickup_location: 'Primary', address: '12 Road 12 Banjara Hills', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Marshans Dispatch', phone: '9876543210', phone_verified: 1, status: 2 }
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
    if (u.includes('/v1/external/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            available_courier_companies: [
              { courier_company_id: 88, courier_name: 'BlueDart Air', freight_charge: 112, cod: 1, cod_charges: 49, etd: '3-4 days' }
            ]
          }
        })
      };
    }
    if (u.includes('/v1/orders/order_MagicSubsidyCod')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'order_MagicSubsidyCod',
          status: 'attempted',
          amount: 211900, // 199900 subtotal + 8000 shipping + 4000 COD
          amount_paid: 0,
          shipping_fee: 8000,
          cod_fee: 4000,
          promotions: [],
          customer_details: {
            name: 'Ananya Rao',
            email: 'ananya@example.com',
            contact: '+919876543210',
            shipping_address: {
              name: 'Ananya Rao',
              contact: '9876543210',
              line1: '24 Jubilee Hills',
              city: 'Hyderabad',
              state: 'Telangana',
              zipcode: '500033',
              country: 'IN'
            }
          }
        })
      };
    }
    if (u.includes('/v1/external/orders/create/adhoc')) {
      return { ok: true, status: 200, json: async () => ({ order_id: 9123, shipment_id: 4567, awb_code: 'BD11249', courier_name: 'BlueDart Air' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  // A. Quote breakdown verifies ₹80 prepaid (subsidy ₹32) and ₹80+₹40 COD (subsidy ₹41)
  const quote = await magicCheckoutService.resolveStore2DeliveryQuote({
    deliveryPincode: '500033',
    subtotalPaise: 199900,
    weightGrams: 1000,
    allowCod: true
  });
  assert.equal(quote.available, true);
  assert.equal(quote.serviceable, true);
  assert.equal(quote.shipping_fee_paise, 8000);
  assert.equal(quote.cod_fee_paise, 4000);
  assert.equal(quote.actual_shipping_cost_paise, 11200);
  assert.equal(quote.actual_cod_cost_paise, 4900);
  assert.equal(quote.prepaid_subsidy_paise, 3200, 'Prepaid subsidy = 11200 - 8000 = 3200 paise (₹32)');
  assert.equal(quote.cod_subsidy_paise, 4100, 'COD total subsidy = (11200 + 4900) - (8000 + 4000) = 4100 paise (₹41)');

  // B. Verify COD Magic Checkout reconciliation persists separate customer vs actual vs subsidy amounts and sends customer tariff to Shiprocket
  const paymentService = require('../server/services/paymentService');
  let persistedOrderInsert = null;
  let shiprocketOrderPayload = null;

  const mockSession = {
    id: 51,
    session_token: 'MRSHCHK_SUB_51',
    store_id: 2,
    firebase_uid: null,
    customer_id: null,
    guest_session_id: 'guest_sub_1',
    order_kind: 'retail',
    razorpay_order_id: 'order_MagicSubsidyCod',
    items_subtotal_paise: 199900,
    discount_paise: 0,
    shipping_fee_paise: 8000,
    cod_fee_paise: 4000,
    actual_shipping_cost_paise: 0,
    actual_cod_cost_paise: 0,
    total_weight_grams: 1000,
    cod_eligible: 1,
    status: 'initiated',
    items_snapshot: JSON.stringify([{
      order_kind: 'retail',
      marshans_product_id: 14,
      product_id: null,
      product_name: 'Darshanam Sanctuary',
      sku: 'DAR-01',
      unit_price_paise: 199900,
      quantity: 1,
      total_price_paise: 199900,
      weight_grams: 1000
    }])
  };

  const mockConn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params = []) => {
      if (sql.includes('FROM magic_checkout_sessions')) return [[mockSession]];
      if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
        return [[
          { COLUMN_NAME: 'store_id' },
          { COLUMN_NAME: 'cod_fee' },
          { COLUMN_NAME: 'actual_shipping_cost' },
          { COLUMN_NAME: 'actual_cod_cost' },
          { COLUMN_NAME: 'shipping_subsidy' },
          { COLUMN_NAME: 'actual_shipping_cost_paise' },
          { COLUMN_NAME: 'actual_cod_cost_paise' },
          { COLUMN_NAME: 'shipping_subsidy_paise' },
          { COLUMN_NAME: 'checkout_session_id' },
          { COLUMN_NAME: 'marshans_product_id' }
        ]];
      }
      if (sql.includes('FROM users')) return [[]];
      if (sql.includes('INSERT INTO users')) return [{ insertId: 901 }];
      if (sql.includes('INSERT INTO orders')) {
        persistedOrderInsert = { sql, params };
        return [{ insertId: 902 }];
      }
      return [{ insertId: 1 }];
    }
  };
  pool.getConnection = async () => mockConn;
  pool.execute = async (sql) => {
    if (sql.includes('FROM payments WHERE raw_event_reference')) return [[]];
    if (sql.includes('FROM magic_checkout_sessions')) return [[mockSession]];
    if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
      return [[
        { COLUMN_NAME: 'shiprocket_order_id' },
        { COLUMN_NAME: 'shiprocket_shipment_id' },
        { COLUMN_NAME: 'awb_code' },
        { COLUMN_NAME: 'courier_name' },
        { COLUMN_NAME: 'cod_fee' }
      ]];
    }
    if (sql.includes('FROM orders WHERE id')) {
      return [[{
        id: 902,
        order_number: 'MRSH-SUB902',
        store_id: 2,
        customer_name: 'Ananya Rao',
        customer_email: 'ananya@example.com',
        customer_phone: '9876543210',
        shipping_address: JSON.stringify({ name: 'Ananya Rao', phone: '9876543210', address_line1: '24 Jubilee Hills', city: 'Hyderabad', state: 'Telangana', pincode: '500033', country: 'India' }),
        subtotal: 199900,
        discount_total: 0,
        shipping_charge: 8000,
        cod_fee: 4000,
        actual_shipping_cost: 11200,
        actual_cod_cost: 4900,
        shipping_subsidy: 4100,
        total_price: 211900,
        payment_method: 'COD',
        payment_status: 'pending',
        ready_to_ship_approved: 1,
        ready_to_ship_approved_by: 'ops@themarshans.shop',
        qc_passed: 1,
        physically_packed: 1,
        measurement_source: 'verified_physical',
        verified_weight_grams: 500,
        verified_dimensions_cm: JSON.stringify({ length: 18, breadth: 15, height: 15 })
      }]];
    }
    if (sql.includes('FROM order_items')) {
      return [[{ product_name: 'Darshanam Sanctuary', sku: 'DAR-01', quantity: 1, unit_price: 199900 }]];
    }
    return [[]];
  };

  // Wrap fetch to also capture Shiprocket adhoc order body cleanly
  const prevFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('/v1/external/orders/create/adhoc')) {
      shiprocketOrderPayload = JSON.parse(opts.body);
    }
    return prevFetch(url, opts);
  };

  const evtBody = JSON.stringify({
    event_id: 'evt_subsidy_cod_1',
    event: 'order.placed',
    payload: { order: { entity: { id: 'order_MagicSubsidyCod' } } }
  });
  const sig = crypto.createHmac('sha256', process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET).update(evtBody).digest('hex');

  const hookRes = await paymentService.handleWebhook(evtBody, sig);
  assert.equal(hookRes.status, 'reconciled_cod');
  assert.ok(persistedOrderInsert, 'Order must be inserted');
  // Customer payable total = 199900 + 8000 + 4000 = 211900 paise (₹2,119)
  assert.ok(persistedOrderInsert.params.includes(211900), 'Customer total must equal ₹1999 + ₹80 + ₹40 = 211900 paise');
  assert.ok(persistedOrderInsert.params.includes(11200), 'Actual Shiprocket freight ₹112 (11200 paise) must be persisted');
  assert.ok(persistedOrderInsert.params.includes(4900), 'Actual Shiprocket COD ₹49 (4900 paise) must be persisted');
  assert.ok(persistedOrderInsert.params.includes(4100), 'Total Marshans subsidy ₹41 (4100 paise) must be persisted');

  // Verify placement webhook does NOT prematurely dispatch before Ready to Ship approval
  assert.equal(shiprocketOrderPayload, null);

  // Verify Shiprocket COD collect amount upon Ready to Ship dispatch matches exact customer charges (1999 + 80 + 40 = ₹2,119), NEVER ₹112/₹49
  const dispatchSubsidyRes = await magicCheckoutService.syncOrderToShiprocket({ orderId: 902, isCustomForge: false, forceDispatch: true });
  assert.equal(dispatchSubsidyRes.created, true);
  assert.ok(shiprocketOrderPayload);
  assert.equal(shiprocketOrderPayload.payment_method, 'COD');
  assert.equal(shiprocketOrderPayload.sub_total, 1999);
  assert.equal(shiprocketOrderPayload.shipping_charges, 80);
  assert.equal(shiprocketOrderPayload.transaction_charges, 40);
});

test('13. Customer shipping & COD tariff caps prevent exceeding ₹80 shipping + ₹40 COD even if misconfigured or stacked', () => {
  process.env.MARSHANS_CUSTOMER_SHIPPING_FEE_PAISE = '18000';
  process.env.MARSHANS_CUSTOMER_COD_FEE_PAISE = '9500';
  const tariff = magicCheckoutService.getStore2CustomerTariff();
  assert.equal(tariff.shippingFeePaise, 8000, 'Customer shipping must never exceed ₹80 (8000 paise)');
  assert.equal(tariff.codFeePaise, 4000, 'Customer COD fee must never exceed ₹40 (4000 paise)');

  // Subsidy calculation clamps safely at 0 when actual cost < customer charge
  assert.equal(
    magicCheckoutService.computeShippingSubsidy({
      actualShippingCostPaise: 6000,
      actualCodCostPaise: 2500,
      customerShippingChargePaise: 8000,
      customerCodFeePaise: 4000,
      isCod: true
    }),
    0
  );
});

test('14. GET /api/settings returns ₹80 shipping + ₹40 COD for Store 2 even if legacy ₹50 shipping_rules exists, while Store 1 stays untouched', async () => {
  const settingsController = require('../server/controllers/settingsController');
  pool.execute = async (sql) => {
    const q = String(sql);
    if (q.includes('FROM store_settings')) return [[]];
    if (q.includes('SHOW COLUMNS FROM shipping_rules')) return [[{ Field: 'store_id' }]];
    if (q.includes('FROM shipping_rules')) {
      if (q.includes('store_id = 2')) {
        // Legacy ₹50 row in DB must NOT cause Store 2 settings to emit ₹50
        return [[{ id: 9, store_id: 2, standard_fee: 5000, free_shipping_threshold: 0, is_enabled: 1, regional_overrides: null }]];
      }
      // Store 1 CHIPAKK rule
      return [[{ id: 1, store_id: 1, standard_fee: 60, free_shipping_threshold: 499, is_enabled: 1, regional_overrides: null }]];
    }
    if (q.includes('FROM legal_suppliers') || q.includes('FROM stores')) return [[]];
    return [[]];
  };

  const res2 = makeMockRes();
  await settingsController.getSettingsHandler({ storeId: 2, storeCode: 'marshans' }, res2, () => {});
  assert.equal(res2.out.statusCode, 200);
  const s2 = res2.out.body.data.settings;
  assert.equal(s2.shipping_fee, 8000);
  assert.equal(s2.shipping_fee_rupees, 80);
  assert.equal(s2.cod_fee, 4000);
  assert.equal(s2.cod_fee_rupees, 40);
  assert.equal(s2.free_shipping_enabled, false);

  const res1 = makeMockRes();
  await settingsController.getSettingsHandler({ storeId: 1, storeCode: 'chipakk' }, res1, () => {});
  assert.equal(res1.out.statusCode, 200);
  const s1 = res1.out.body.data.settings;
  assert.equal(s1.shipping_fee, 60);
  assert.equal(s1.shipping_fee_rupees, 60);
  assert.equal(s1.free_shipping_enabled, true);
  assert.equal(s1.free_shipping_threshold_rupees, 499);
  assert.equal(s1.cod_fee, undefined);
});

test('15. Custom Forge COD defaults to disabled (prepaid-only) & rejects direct COD above limit or on non-COD PIN', async () => {
  delete process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED;
  const pol = magicCheckoutService.getStore2CodPolicy();
  assert.equal(pol.customForgeAllowed, false, 'Custom Forge COD must default to disabled to protect bespoke/made-to-order prints');

  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  process.env.MARSHANS_COD_MAX_AMOUNT_PAISE = '1000000'; // ₹10,000 cap

  // High-value retail order exceeds ₹10,000 COD cap
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok' }) };
    if (u.includes('/v1/external/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Delhivery', freight_charge: 95, cod: 1, cod_charges: 45 }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const overCapQuote = await magicCheckoutService.resolveStore2DeliveryQuote({
    deliveryPincode: '560001',
    subtotalPaise: 1200000, // ₹12,000 > ₹10,000 cap
    allowCod: true
  });
  assert.equal(overCapQuote.serviceable, true);
  assert.equal(overCapQuote.cod_available, false);
  assert.equal(overCapQuote.cod_fee_paise, 0);
  assert.equal(overCapQuote.cod_unavailable_reason, 'cod_limit_exceeded');

  // Direct COD request on non-COD PIN (cod=0) is rejected with 400 (never silently converts to prepaid)
  pool.execute = async (sql) => {
    if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'weight_grams' }, { COLUMN_NAME: 'dimensions_mm' }]];
    if (sql.includes('FROM marshans_products')) return [[{ id: 14, name: 'LUMO', sku: 'LUMO-1', price: 200000, weight_grams: 500, active: 1, store_id: 2 }]];
    return [[]];
  };
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok' }) };
    if (u.includes('/v1/external/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Delhivery', freight_charge: 95, cod: 0 }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  await assert.rejects(
    () => magicCheckoutService.createStore2DirectOrder({
      payload: {
        payment_method: 'COD',
        customer_email: 'rahul@gmail.com',
        shipping_address: { name: 'Rahul', phone: '9876543210', address_line1: 'Flat 101 Example St', city: 'Agartala', state: 'Tripura', pincode: '799001' },
        items: [{ product_id: 14, quantity: 1 }]
      }
    }),
    (err) => err.statusCode === 400 && /Cash on Delivery is unavailable/i.test(err.message)
  );
  delete process.env.MARSHANS_COD_MAX_AMOUNT_PAISE;
});

test('16. Invoice reconciliation cleanly supports COD fee (₹80 shipping + ₹40 COD + coupon)', () => {
  const invoiceService = require('../server/services/invoiceService');
  const doc = invoiceService.buildInvoiceDocument({
    invoice: {
      invoice_number: 'MRS/26-27/000001',
      invoice_date: '2026-12-20',
      financial_year: '2026-27',
      status: 'ISSUED',
      store_id: 2,
      money_unit: 'paise',
      supplier_legal_name: 'The Marshans Co.',
      supplier_trade_name: 'THE MARSHANS',
      supplier_gstin: '36ABCDE1234F1Z5',
      supplier_address: 'Hyderabad',
      supplier_state: 'Telangana',
      supplier_state_code: '36',
      recipient_name: 'Rahul',
      recipient_address: 'Flat 101 Example St, Hyderabad',
      place_of_supply: 'Telangana',
      place_of_supply_code: '36',
      discount_total: 20000,
      shipping_charge: 8000,
      total_value: 192000
    },
    order: {
      order_number: 'MRSH-COD-INV',
      cod_fee: 4000,
      shipping_address: JSON.stringify({ pincode: '500001' })
    },
    items: [{
      product_name: 'LUMO Lamp',
      sku: 'LUMO-1',
      quantity: 1,
      unit_price: 200000,
      total_price: 200000,
      discount_allocated: 20000
    }]
  });

  assert.doesNotThrow(() => invoiceService.assertReconciles(doc));
  assert.equal(doc.totals.shipping, 8000);
  assert.equal(doc.totals.cod_fee, 4000);
  assert.equal(doc.totals.discount, 20000);
  assert.equal(doc.totals.total_value, 192000);
  assert.equal(doc.totals_rupees.total_value, 1920);
});

test('17. Duplicate order.placed webhook is idempotent, payment.failed marks failed, and Store 2 cancel calls Shiprocket cancel', async () => {
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_marshans';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'rzp_test_secret_key';
  process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET = 'wh_dup_secret';
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  const paymentService = require('../server/services/paymentService');
  const orderService = require('../server/services/orderService');

  // A. Duplicate order.placed on already completed magic_checkout_sessions returns already_finalized without creating order or calling Shiprocket
  let shiprocketCalls = 0;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/external/')) shiprocketCalls++;
    if (u.includes('/v1/orders/')) {
      return { ok: true, status: 200, json: async () => ({ id: 'order_Done999', status: 'attempted', shipping_fee: 8000, cod_fee: 4000 }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  pool.getConnection = async () => ({
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql) => {
      if (sql.includes('FROM magic_checkout_sessions')) {
        return [[{
          id: 77,
          status: 'completed',
          finalized_order_id: 999,
          finalized_order_number: 'MRSH-DONE999',
          finalized_is_custom_forge: 0,
          payment_mode: 'COD'
        }]];
      }
      return [[]];
    }
  });
  pool.execute = async (sql) => {
    if (sql.includes('FROM payments WHERE raw_event_reference')) return [[]];
    if (sql.includes('FROM magic_checkout_sessions')) return [[{ id: 77, store_id: 2, cod_eligible: 1 }]];
    return [[]];
  };

  const dupPayload = JSON.stringify({ event_id: 'evt_dup_placed', event: 'order.placed', payload: { order: { entity: { id: 'order_Done999' } } } });
  const dupSig = crypto.createHmac('sha256', process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET).update(dupPayload).digest('hex');
  const dupRes = await paymentService.handleWebhook(dupPayload, dupSig);
  assert.equal(dupRes.status, 'reconciled_cod');
  assert.equal(dupRes.order_number, 'MRSH-DONE999');
  assert.equal(shiprocketCalls, 0, 'Duplicate webhook must never create duplicate Shiprocket orders');

  // B. payment.failed webhook records failure & marks pending non-COD order failed
  let markedOrderFailed = false;
  pool.execute = async (sql) => {
    const q = String(sql);
    if (q.includes('FROM payments WHERE raw_event_reference')) return [[]];
    if (q.includes('SELECT id, order_number, store_id FROM orders')) return [[{ id: 88, order_number: 'MRSH-FAIL88', store_id: 2 }]];
    if (q.includes("UPDATE orders SET payment_status = 'failed'")) { markedOrderFailed = true; return [{ affectedRows: 1 }]; }
    return [[]];
  };
  const failPayload = JSON.stringify({
    event_id: 'evt_fail_1',
    event: 'payment.failed',
    payload: { payment: { entity: { id: 'pay_fail_1', order_id: 'order_Fail88', amount: 208000, error_code: 'BAD_REQUEST_ERROR', error_description: 'Payment declined' } } }
  });
  const failSig = crypto.createHmac('sha256', process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET).update(failPayload).digest('hex');
  const failRes = await paymentService.handleWebhook(failPayload, failSig);
  assert.equal(failRes.status, 'recorded_failure');
  assert.equal(markedOrderFailed, true);

  // C. Cancelling a Store 2 order with shiprocket_order_id calls Shiprocket cancel API
  let cancelledSrOrderId = null;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'sr_tok' }) };
    if (u.includes('/v1/external/orders/cancel')) {
      cancelledSrOrderId = JSON.parse(opts.body).ids[0];
      return { ok: true, status: 200, json: async () => ({ message: 'Cancelled' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  pool.execute = async (sql) => {
    const q = String(sql);
    if (q.includes('FROM orders o')) {
      return [[{ id: 301, order_number: 'MRSH-CAN301', store_id: 2, customer_id: 1, payment_method: 'COD', payment_status: 'pending', fulfillment_status: 'processing', shiprocket_order_id: 556677, subtotal: 200000, discount_total: 0, shipping_charge: 8000, total_price: 212000, shipping_address: '{}' }]];
    }
    if (q.includes('FROM order_items')) return [[]];
    if (q.includes('FROM order_status_history')) return [[]];
    return [{ affectedRows: 1 }];
  };
  await orderService.updateOrderStatus(301, 'CANCELLED', { store_id: 2, changed_by: 'Admin' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cancelledSrOrderId, 556677, 'Cancelling Store 2 order must trigger Shiprocket cancellation');
});

test('18. Default ₹10,000 COD cap, quote DB-fallback resilience, and 503 Shiprocket outage handling', async () => {
  delete process.env.MARSHANS_COD_MAX_AMOUNT_PAISE;
  const pol = magicCheckoutService.getStore2CodPolicy();
  assert.equal(pol.maxAmountPaise, 1000000, 'Default COD order cap MUST be ₹10,000 (1000000 paise)');

  const magicController = require('../server/controllers/magicCheckoutController');
  const shiprocketService = require('../server/services/shiprocketService');

  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  // Simulate MySQL unreachable during /api/marshans/shipping/quote while Shiprocket is online
  pool.execute = async () => {
    const e = new Error('connect ECONNREFUSED 127.0.0.1:3306');
    e.code = 'ECONNREFUSED';
    throw e;
  };
  shiprocketService.clearCaches();
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_3999' }) };
    if (u.includes('/v1/external/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Delhivery Air', freight_charge: 92, cod: 1, cod_charges: 45, etd: '3 days' }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  // A. ₹3,999 Retail item -> ₹80 shipping + ₹40 COD (never 500 ECONNREFUSED)
  const r3999 = makeMockRes();
  await magicController.quoteDeliveryHandler(
    { storeId: 2, headers: {}, body: { pincode: '500001', state: 'Telangana', items: [{ product_id: 11, quantity: 1, price: 3999 }], subtotal_paise: 399900, allow_cod: true } },
    r3999,
    (e) => { throw e; }
  );
  assert.equal(r3999.out.statusCode, 200);
  assert.equal(r3999.out.body.data.available, true);
  assert.equal(r3999.out.body.data.serviceable, true);
  assert.equal(r3999.out.body.data.shipping_fee_rupees, 80);
  assert.equal(r3999.out.body.data.cod_available, true);
  assert.equal(r3999.out.body.data.cod_fee_rupees, 40);

  // B. ₹3,999 Custom Forge item -> ₹80 shipping, COD disabled (custom_forge_prepaid_only)
  const rCf = makeMockRes();
  await magicController.quoteDeliveryHandler(
    { storeId: 2, headers: {}, body: { pincode: '500001', state: 'Telangana', custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }], subtotal_paise: 399900, allow_cod: true } },
    rCf,
    (e) => { throw e; }
  );
  assert.equal(rCf.out.statusCode, 200);
  assert.equal(rCf.out.body.data.serviceable, true);
  assert.equal(rCf.out.body.data.shipping_fee_rupees, 80);
  assert.equal(rCf.out.body.data.cod_available, false);
  assert.equal(rCf.out.body.data.cod_unavailable_reason, 'custom_forge_prepaid_only');

  // C. Shiprocket auth failure -> HTTP 503 with safe message (NEVER 200 "PIN not serviceable" or 500)
  shiprocketService.clearCaches();
  global.fetch = async (url) => {
    if (String(url).includes('/v1/external/auth/login')) {
      return { ok: false, status: 401, json: async () => ({ message: 'Invalid credentials' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const rAuthFail = makeMockRes();
  await magicController.quoteDeliveryHandler(
    { storeId: 2, headers: {}, body: { pincode: '500001', state: 'Telangana', subtotal_paise: 399900, allow_cod: true } },
    rAuthFail,
    (e) => { throw e; }
  );
  assert.equal(rAuthFail.out.statusCode, 503);
  assert.equal(rAuthFail.out.body.success, false);
  assert.equal(rAuthFail.out.body.data.available, false);
  assert.equal(rAuthFail.out.body.data.serviceable, false);
  assert.ok(!/Invalid credentials|apiv2\.shiprocket|secret/i.test(rAuthFail.out.body.error.message));
});

test('19. Admin Shiprocket E2E ops (Ready-to-Ship gate, idempotent dispatch/AWB, pickup/label/manifest/track/cancel, audit logs, Store 1 forbidden)', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
  process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '22202';

  const orderController = require('../server/controllers/orderController');
  const orderService = require('../server/services/orderService');
  const auditLogs = [];
  const srApiCalls = [];
  let cfOrderState = {
    id: 701,
    store_id: 2,
    order_number: 'CF-MRSH-2026-OPS1',
    customer_id: 42,
    customer_name: 'Rahul',
    customer_email: 'rahul@gmail.com',
    customer_phone: '9876543210',
    shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', address_line1: 'Flat 101 Example Street', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
    subtotal: 369900,
    shipping_charge: 8000,
    cod_fee: 0,
    total_price: 377900,
    payment_method: 'ONLINE',
    payment_status: 'paid',
    production_status: '3d_printing',
    shiprocket_order_id: null,
    shiprocket_shipment_id: null,
    awb_code: null,
    courier_name: null,
    shiprocket_status: null,
    pickup_status: null,
    ready_to_ship_approved: 0,
    ready_to_ship_approved_by: null,
    qc_passed: 0,
    physically_packed: 0,
    measurement_source: null,
    verified_weight_grams: null,
    verified_dimensions_cm: null
  };

  pool.execute = async (sql, params = []) => {
    const q = String(sql);
    if (q.includes('INSERT INTO audit_logs')) {
      auditLogs.push({ action: params[2], entityType: params[3], entityId: params[4], details: params[5] });
      return [{ insertId: auditLogs.length }];
    }
    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      return [[{ TABLE_NAME: 'custom_forge_orders' }, { TABLE_NAME: 'order_status_history' }, { TABLE_NAME: 'custom_forge_order_status_history' }]];
    }
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
      return [[
        { COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'coupon_code' }, { COLUMN_NAME: 'discount_total' },
        { COLUMN_NAME: 'shiprocket_order_id' }, { COLUMN_NAME: 'shiprocket_shipment_id' },
        { COLUMN_NAME: 'awb_code' }, { COLUMN_NAME: 'courier_name' }, { COLUMN_NAME: 'shiprocket_status' },
        { COLUMN_NAME: 'pickup_status' }, { COLUMN_NAME: 'pickup_scheduled_date' }, { COLUMN_NAME: 'pickup_token_number' },
        { COLUMN_NAME: 'label_url' }, { COLUMN_NAME: 'manifest_url' },
        { COLUMN_NAME: 'refund_id' }, { COLUMN_NAME: 'refund_amount' }, { COLUMN_NAME: 'refund_status' }, { COLUMN_NAME: 'refunded_at' }
      ]];
    }
    if (q.includes('FROM custom_forge_orders o') || q.includes('FROM custom_forge_orders WHERE')) {
      return [[{ ...cfOrderState }]];
    }
    if (q.includes('FROM custom_forge_order_items')) {
      return [[{ id: 1, order_id: 701, product_id: 1, variant_id: 2, product_name_snapshot: 'Lady Justice', variant_sku_snapshot: 'MRSH-CF-LJ-1FT', size_label_snapshot: '1 FT', height_mm_snapshot: 305, unit_price: 369900, quantity: 1, total_price: 369900 }]];
    }
    if (q.includes('FROM custom_forge_order_status_history') || q.includes('FROM coupon_usage')) return [[]];
    if (q.includes('UPDATE custom_forge_orders') && q.includes('shiprocket_order_id = ?')) {
      cfOrderState.shiprocket_order_id = params[0];
      cfOrderState.shiprocket_shipment_id = params[1];
      cfOrderState.shiprocket_status = 'NEW';
      return [{ affectedRows: 1 }];
    }
    if (q.includes('UPDATE custom_forge_orders') && !q.includes('shiprocket_order_id = ?') && q.includes('awb_code = COALESCE')) {
      cfOrderState.awb_code = params[0];
      cfOrderState.courier_name = params[2];
      cfOrderState.shiprocket_status = 'AWB_ASSIGNED';
      return [{ affectedRows: 1 }];
    }
    if (q.includes("shiprocket_status = 'CANCELLED'")) { cfOrderState.shiprocket_status = 'CANCELLED'; cfOrderState.pickup_status = 'cancelled'; return [{ affectedRows: 1 }]; }
    if (q.includes('UPDATE custom_forge_orders') && q.includes('pickup_status = ?')) {
      cfOrderState.pickup_status = params[0];
      if (params[1]) cfOrderState.pickup_scheduled_date = params[1];
      if (params[2]) cfOrderState.pickup_token_number = params[2];
      if (q.includes("shiprocket_status = 'PICKUP_SCHEDULED'")) cfOrderState.shiprocket_status = 'PICKUP_SCHEDULED';
      return [{ affectedRows: 1 }];
    }
    if (q.includes('SET label_url =')) { cfOrderState.label_url = params[0]; return [{ affectedRows: 1 }]; }
    if (q.includes('SET manifest_url =')) { cfOrderState.manifest_url = params[0]; return [{ affectedRows: 1 }]; }
    return [{ affectedRows: 1 }];
  };

  let failPickup = false;
  let createOrderCalls = 0;
  let awbCalls = 0;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    srApiCalls.push(u);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_ops', company_id: 12694584 }) };
    if (u.includes('/v1/external/settings/company/pickup')) return { ok: true, status: 200, json: async () => ({ data: { shipping_address: [{ id: 101, company_id: 12694584, pickup_location: 'Primary', address: 'Villa No. 31 E, Hirise Meadows', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Ops', phone: '9876543210', phone_verified: 1, status: 2 }] } }) };
    if (u.includes('/v1/external/channels')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 22202, name: 'THE MARSHANS Custom', type: 'CUSTOM', status: 1, company_id: 12694584 }] }) };
    if (u.includes('/v1/external/orders/create/adhoc')) {
      createOrderCalls += 1;
      return { ok: true, status: 200, json: async () => ({ order_id: 901122, shipment_id: 801122 }) };
    }
    if (u.includes('/v1/external/courier/assign/awb')) {
      awbCalls += 1;
      return { ok: true, status: 200, json: async () => ({ awb_assign_status: 1, response: { data: { awb_code: 'SR-AWB-701', courier_name: 'Delhivery Air' } } }) };
    }
    if (u.includes('/v1/external/courier/generate/pickup')) {
      if (failPickup) return { ok: false, status: 400, json: async () => ({ message: 'Pickup slot unavailable for today' }) };
      return { ok: true, status: 200, json: async () => ({ pickup_status: 1, response: { pickup_scheduled_date: '2026-12-21', pickup_token_number: 'PKP-701' } }) };
    }
    if (u.includes('/v1/external/courier/generate/label')) return { ok: true, status: 200, json: async () => ({ label_created: 1, label_url: 'https://shiprocket.co/labels/701.pdf' }) };
    if (u.includes('/v1/external/manifests/generate')) return { ok: true, status: 200, json: async () => ({ status: 1, manifest_url: 'https://shiprocket.co/manifests/701.pdf' }) };
    if (u.includes('/v1/external/courier/track/awb/SR-AWB-701')) return { ok: true, status: 200, json: async () => ({ tracking_data: { track_url: 'https://shiprocket.co/tracking/SR-AWB-701', shipment_track: [{ current_status: 'Out For Delivery', courier_name: 'Delhivery Air' }], shipment_track_activities: [{ activity: 'Out for delivery', location: 'Hyderabad' }] } }) };
    if (u.includes('/v1/external/orders/cancel')) return { ok: true, status: 200, json: async () => ({ message: 'Cancelled' }) };
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const adminUser = { uid: 'admin_1', email: 'ops@themarshans.shop' };

  // Store 1 pickup-locations must 403
  const st1Loc = makeMockRes();
  await orderController.adminShiprocketPickupLocationsHandler({ storeId: 1, user: adminUser }, st1Loc, (e) => { throw e; });
  assert.equal(st1Loc.out.statusCode, 403);

  // Pre-QC Custom Forge dispatch MUST be rejected (400)
  const blockedRes = makeMockRes();
  await orderController.adminShiprocketDispatchHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, blockedRes, (e) => { throw e; });
  assert.equal(blockedRes.out.statusCode, 400);
  assert.equal(createOrderCalls, 0);

  // Advance Custom Forge to ready_to_ship (with verified Ready-to-Ship staff approval), then dispatch
  cfOrderState.production_status = 'ready_to_ship';
  cfOrderState.ready_to_ship_approved = 1;
  cfOrderState.ready_to_ship_approved_by = 'ops@themarshans.shop';
  cfOrderState.qc_passed = 1;
  cfOrderState.physically_packed = 1;
  cfOrderState.measurement_source = 'verified_physical';
  cfOrderState.verified_weight_grams = 1000;
  cfOrderState.verified_dimensions_cm = JSON.stringify({ length: 22, breadth: 20, height: 22 });
  const disp1 = makeMockRes();
  await orderController.adminShiprocketDispatchHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, disp1, (e) => { throw e; });
  assert.equal(disp1.out.statusCode, 200);
  assert.equal(disp1.out.body.data.shiprocket_order_id, 901122);
  assert.equal(cfOrderState.shiprocket_status, 'NEW', 'Dispatch creates shipment NEW without assuming pickup booked');

  // Duplicate dispatch click MUST NOT create a second Shiprocket shipment
  const disp2 = makeMockRes();
  await orderController.adminShiprocketDispatchHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, disp2, (e) => { throw e; });
  assert.equal(disp2.out.statusCode, 200);
  assert.equal(disp2.out.body.data.already_synced, true);
  assert.equal(createOrderCalls, 1);

  // Assign AWB + duplicate AWB idempotency
  const awb1 = makeMockRes();
  await orderController.adminShiprocketAssignAwbHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, awb1, (e) => { throw e; });
  assert.equal(awb1.out.statusCode, 200);
  assert.equal(cfOrderState.awb_code, 'SR-AWB-701');
  const awb2 = makeMockRes();
  await orderController.adminShiprocketAssignAwbHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, awb2, (e) => { throw e; });
  assert.equal(awb2.out.body.data.already_assigned, true);
  assert.equal(awbCalls, 1);

  // Failed pickup reports honest error and does NOT set PICKUP_SCHEDULED
  failPickup = true;
  const pkpFail = makeMockRes();
  await orderController.adminShiprocketSchedulePickupHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, pkpFail, (e) => { throw e; });
  assert.equal(pkpFail.out.statusCode, 400);
  assert.notEqual(cfOrderState.shiprocket_status, 'PICKUP_SCHEDULED');

  // Successful pickup booking
  failPickup = false;
  const pkpOk = makeMockRes();
  await orderController.adminShiprocketSchedulePickupHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, pkpOk, (e) => { throw e; });
  assert.equal(pkpOk.out.statusCode, 200);
  assert.equal(cfOrderState.shiprocket_status, 'PICKUP_SCHEDULED');

  // Label + Manifest + Track + Cancel + PickupLocations
  const lbl = makeMockRes();
  await orderController.adminShiprocketLabelHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, lbl, (e) => { throw e; });
  assert.equal(lbl.out.statusCode, 200);
  assert.equal(cfOrderState.label_url, 'https://shiprocket.co/labels/701.pdf');

  const man = makeMockRes();
  await orderController.adminShiprocketManifestHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, man, (e) => { throw e; });
  assert.equal(man.out.statusCode, 200);
  assert.equal(cfOrderState.manifest_url, 'https://shiprocket.co/manifests/701.pdf');

  const trk = makeMockRes();
  await orderController.adminShiprocketTrackHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, trk, (e) => { throw e; });
  assert.equal(trk.out.statusCode, 200);
  assert.equal(trk.out.body.data.current_status, 'Out For Delivery');

  const locRes = makeMockRes();
  await orderController.adminShiprocketPickupLocationsHandler({ storeId: 2, user: adminUser }, locRes, (e) => { throw e; });
  assert.equal(locRes.out.statusCode, 200);
  assert.equal(locRes.out.body.data.locations[0].pickup_location, 'Primary');

  const canRes = makeMockRes();
  await orderController.adminShiprocketCancelHandler({ storeId: 2, params: { id: 'CF-MRSH-2026-OPS1' }, body: { is_custom_forge: true }, user: adminUser }, canRes, (e) => { throw e; });
  assert.equal(canRes.out.statusCode, 200);
  assert.equal(cfOrderState.shiprocket_status, 'CANCELLED');

  assert.ok(auditLogs.some((l) => l.action === 'order.shiprocket_dispatched'));
  assert.ok(auditLogs.some((l) => l.action === 'order.shiprocket_awb_assigned'));
  assert.ok(auditLogs.some((l) => l.action === 'order.shiprocket_pickup_scheduled'));
  assert.ok(auditLogs.some((l) => l.action === 'order.shiprocket_label_generated'));
  assert.ok(auditLogs.some((l) => l.action === 'order.shiprocket_cancelled'));
});

test('20. Shiprocket tracking webhook updates In Transit, Out for Delivery, Delivered, Failed, RTO & rejects invalid token', async () => {
  process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET = 'sr-wh-secret-999';
  const updates = [];
  pool.execute = async (sql, params = []) => {
    const q = String(sql);
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'shiprocket_status' }]];
    if (q.includes('FROM orders')) {
      return [[{ id: 88, order_number: 'MRSH-WH-88', store_id: 2, shiprocket_order_id: '5500', awb_code: 'AWB88', customer_email: 'rahul@gmail.com', customer_name: 'Rahul', customer_phone: '9876543210', shipping_address: '{}' }]];
    }
    if (q.startsWith('UPDATE orders')) { updates.push({ q, params }); return [{ affectedRows: 1 }]; }
    return [{ affectedRows: 1 }];
  };

  await assert.rejects(
    () => magicCheckoutService.handleShiprocketWebhook({ awb: 'AWB88', current_status: 'IN TRANSIT' }, 'wrong-secret'),
    (e) => e.statusCode === 401
  );

  for (const [rawStatus, expectedState] of [
    ['IN TRANSIT', 'in_transit'],
    ['OUT FOR DELIVERY', 'out_for_delivery'],
    ['DELIVERED', 'delivered'],
    ['UNDELIVERED / NDR', 'delivery_failed'],
    ['RTO INITIATED', 'rto_initiated'],
    ['RTO DELIVERED', 'rto_delivered']
  ]) {
    const out = await magicCheckoutService.handleShiprocketWebhook(
      { order_id: 5500, channel_order_id: 'MRSH-WH-88', awb: 'AWB88', courier_name: 'BlueDart', current_status: rawStatus },
      'sr-wh-secret-999'
    );
    assert.equal(out.updated, true);
    assert.equal(out.shipping_state, expectedState);
  }
  assert.equal(updates.length, 6);
});

test('21. Razorpay refund lifecycle (admin refund, COD block, duplicate block, refund.* webhooks)', async () => {
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_marshans_2';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'marshans_rzp_secret_2';
  process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET = 'marshans_wh_secret_2';

  const paymentService = require('../server/services/paymentService');
  const orderController = require('../server/controllers/orderController');

  let ordState = {
    id: 902,
    store_id: 2,
    order_number: 'MRSH-REF-902',
    payment_method: 'ONLINE',
    payment_status: 'paid',
    fulfillment_status: 'PROCESSING',
    total_price: 407900,
    shiprocket_order_id: 44551,
    shiprocket_status: 'NEW',
    refund_id: null,
    refund_amount: 0,
    refund_status: null
  };

  const refundRequests = [];
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/v1/payments/pay_live902/refund')) {
      refundRequests.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ id: 'rfnd_902', amount: 407900, status: 'processed' }) };
    }
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'sr_tok' }) };
    if (u.includes('/v1/external/orders/cancel')) return { ok: true, status: 200, json: async () => ({ message: 'Cancelled' }) };
    throw new Error(`Unexpected fetch: ${u}`);
  };

  pool.execute = async (sql, params = []) => {
    const q = String(sql);
    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      return [[{ TABLE_NAME: 'custom_forge_orders' }, { TABLE_NAME: 'order_status_history' }, { TABLE_NAME: 'custom_forge_order_status_history' }]];
    }
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
      return [[{ COLUMN_NAME: 'refund_id' }, { COLUMN_NAME: 'refund_amount' }, { COLUMN_NAME: 'refund_status' }, { COLUMN_NAME: 'refunded_at' }]];
    }
    if (q.includes('FROM orders WHERE')) return [[{ ...ordState }]];
    if (q.includes('FROM payments') && q.includes('WHERE order_id =')) return [[{ id: 1, gateway_payment_id: 'pay_live902', status: 'captured' }]];
    if (q.includes('FROM payments') && q.includes('WHERE gateway_payment_id =')) return [[{ id: 1, order_id: 902, gateway_payment_id: 'pay_live902', status: 'captured' }]];
    if (q.includes('UPDATE orders') && q.includes('SET payment_status = ?')) {
      ordState.payment_status = params[0];
      const idxOffset = q.includes('fulfillment_status = ?') ? 2 : 1;
      ordState.refund_id = params[idxOffset];
      ordState.refund_amount = params[idxOffset + 1];
      ordState.refund_status = params[idxOffset + 2];
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 1 }];
  };

  const r1 = makeMockRes();
  await orderController.adminOrderRefundHandler(
    { storeId: 2, params: { id: 'MRSH-REF-902' }, body: { reason: 'Customer cancelled' }, user: { uid: 'admin_1', email: 'ops@themarshans.shop' } },
    r1,
    (e) => { throw e; }
  );
  assert.equal(r1.out.statusCode, 200);
  assert.equal(r1.out.body.data.refund_id, 'rfnd_902');
  assert.equal(ordState.payment_status, 'refunded');
  assert.equal(refundRequests.length, 1);

  // Duplicate admin refund blocked (400)
  const rDup = makeMockRes();
  await orderController.adminOrderRefundHandler(
    { storeId: 2, params: { id: 'MRSH-REF-902' }, body: {}, user: { uid: 'admin_1' } },
    rDup,
    (e) => { throw e; }
  );
  assert.equal(rDup.out.statusCode, 400);

  // COD order cannot be Razorpay-refunded
  ordState = { ...ordState, payment_method: 'COD', payment_status: 'pending', refund_status: null, refund_id: null };
  const rCod = makeMockRes();
  await orderController.adminOrderRefundHandler(
    { storeId: 2, params: { id: 'MRSH-REF-902' }, body: {}, user: { uid: 'admin_1' } },
    rCod,
    (e) => { throw e; }
  );
  assert.equal(rCod.out.statusCode, 400);

  // Refund webhook verification & reconciliation
  const whPayload = JSON.stringify({
    event: 'refund.processed',
    payload: { refund: { entity: { id: 'rfnd_wh_902', payment_id: 'pay_live902', amount: 407900, status: 'processed' } } }
  });
  const whSig = crypto.createHmac('sha256', 'marshans_wh_secret_2').update(whPayload).digest('hex');
  ordState.payment_method = 'ONLINE';
  ordState.payment_status = 'paid';
  const whRes = await paymentService.handleWebhook(Buffer.from(whPayload), whSig);
  assert.equal(whRes.status, 'reconciled_refund');
  assert.equal(whRes.refund_id, 'rfnd_wh_902');
});

test('22. Guest order tracking verification enforces ownership and hides internal cost/subsidy/admin notes', async () => {
  const token = magicCheckoutService.signGuestOrderToken({ orderId: 990, orderNumber: 'MRSH-2026-GUEST', isCustomForge: false });
  pool.execute = async (sql) => {
    const q = String(sql);
    if (q.includes('FROM orders WHERE UPPER(order_number)')) {
      return [[{
        id: 990,
        order_number: 'MRSH-2026-GUEST',
        store_id: 2,
        customer_email: 'rahul@gmail.com',
        customer_phone: '9876543210',
        shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
        payment_method: 'COD',
        payment_status: 'pending',
        fulfillment_status: 'SHIPPED',
        shiprocket_status: 'IN_TRANSIT',
        subtotal: 399900,
        discount_total: 0,
        shipping_charge: 8000,
        cod_fee: 4000,
        actual_shipping_cost_paise: 11200,
        actual_cod_cost_paise: 4900,
        shipping_subsidy_paise: 4100,
        total_price: 411900,
        awb_code: 'AWB-GUEST-990',
        courier_name: 'Delhivery Air',
        admin_notes: 'INTERNAL CONFIDENTIAL NOTE'
      }]];
    }
    if (q.includes('FROM order_status_history')) {
      return [[{ status: 'ORDER_PLACED', note: 'COD confirmed', created_at: '2026-12-20T10:00:00Z' }]];
    }
    return [[]];
  };

  // Mismatched phone/email -> 403
  const badRes = makeMockRes();
  await magicCheckoutController.trackGuestOrderHandler(
    { storeId: 2, headers: {}, body: { order_number: 'MRSH-2026-GUEST', contact: 'intruder@gmail.com' } },
    badRes,
    (e) => { throw e; }
  );
  assert.equal(badRes.out.statusCode, 403);

  // Verified guest token -> 200 with clean public fields only
  const okRes = makeMockRes();
  await magicCheckoutController.trackGuestOrderHandler(
    { storeId: 2, headers: { 'x-guest-order-token': token }, body: { order_number: 'MRSH-2026-GUEST' } },
    okRes,
    (e) => { throw e; }
  );
  assert.equal(okRes.out.statusCode, 200);
  const d = okRes.out.body.data;
  assert.equal(d.order_number, 'MRSH-2026-GUEST');
  assert.equal(d.shipping_charge_rupees, 80);
  assert.equal(d.cod_fee_rupees, 40);
  assert.equal(d.total_price_rupees, 4119);
  assert.equal(d.admin_notes, undefined);
  assert.equal(d.actual_shipping_cost_paise, undefined);
  assert.equal(d.shipping_subsidy_paise, undefined);
});

test('23. Store 2 settings fallbacks strictly return ₹80 shipping (never ₹50 or ₹100)', async () => {
  const settingsController = require('../server/controllers/settingsController');
  pool.execute = async () => { throw new Error('DB temporarily unavailable'); };

  const pubRes = makeMockRes();
  await settingsController.getSettingsHandler({ storeId: 2 }, pubRes, () => {});
  assert.equal(pubRes.out.body.data.settings.shipping_fee, 8000);
  assert.equal(pubRes.out.body.data.settings.shipping_fee_rupees, 80);

  const admRes = makeMockRes();
  await settingsController.getAdminSettingsHandler({ storeId: 2, storeCode: 'marshans' }, admRes, () => {});
  assert.equal(admRes.out.body.data.settings.shipping_fee, 8000);
  assert.equal(admRes.out.body.data.settings.shipping_fee_rupees, 80);
});

test('24. Regression: custom_forge_order_status_history uses real column "note" (never "notes") and surfaces SQL errors', async () => {
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET = 'sr-wh-cf-note-test';
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_cf_note';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'rzp_secret_cf_note';

  const paymentService = require('../server/services/paymentService');
  const recordedHistorySql = [];
  let failNextHistoryQuery = false;

  const assertRealNoteSchema = (sql) => {
    const q = String(sql);
    if (q.includes('custom_forge_order_status_history')) {
      assert.ok(!/\bnotes\b/i.test(q), `Must never reference non-existent column "notes": ${q}`);
      assert.ok(/\bnote\b/i.test(q), `Must reference schema column "note": ${q}`);
      recordedHistorySql.push(q);
      if (failNextHistoryQuery) {
        failNextHistoryQuery = false;
        throw new Error('ER_BAD_FIELD_ERROR: Simulated history SQL failure');
      }
    }
  };

  // A. Dispatch history (syncOrderToShiprocket for Custom Forge)
  process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
  process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '22202';
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_cf', company_id: 12694584 }) };
    if (u.includes('/v1/external/settings/company/pickup')) return { ok: true, status: 200, json: async () => ({ data: { shipping_address: [{ id: 101, company_id: 12694584, pickup_location: 'Primary', address: 'Villa No. 31 E, Hirise Meadows', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Ops', phone: '9876543210', phone_verified: 1, status: 2 }] } }) };
    if (u.includes('/v1/external/channels')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 22202, name: 'THE MARSHANS Custom', type: 'CUSTOM', status: 1, company_id: 12694584 }] }) };
    if (u.includes('/v1/external/orders/create/adhoc')) return { ok: true, status: 200, json: async () => ({ order_id: 778899, shipment_id: 668899 }) };
    if (u.includes('/v1/payments/pay_cf_909/refund')) return { ok: true, status: 200, json: async () => ({ id: 'rfnd_cf_909', amount: 377900, status: 'processed' }) };
    if (u.includes('/v1/external/orders/cancel')) return { ok: true, status: 200, json: async () => ({ message: 'Cancelled' }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };

  let cfLinkedOrderId = null;
  let cfLinkedAwb = null;
  pool.execute = async (sql, params = []) => {
    const q = String(sql);
    assertRealNoteSchema(q);
    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      return [[{ TABLE_NAME: 'custom_forge_orders' }, { TABLE_NAME: 'custom_forge_order_status_history' }]];
    }
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
      return [[
        { COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'coupon_code' }, { COLUMN_NAME: 'discount_total' },
        { COLUMN_NAME: 'shiprocket_order_id' }, { COLUMN_NAME: 'shiprocket_shipment_id' },
        { COLUMN_NAME: 'awb_code' }, { COLUMN_NAME: 'courier_name' }, { COLUMN_NAME: 'shiprocket_status' },
        { COLUMN_NAME: 'refund_id' }, { COLUMN_NAME: 'refund_amount' }, { COLUMN_NAME: 'refund_status' }, { COLUMN_NAME: 'refunded_at' }
      ]];
    }
    if (q.includes('FROM custom_forge_orders')) {
      return [[{
        id: 808,
        store_id: 2,
        order_number: 'CF-MRSH-2026-NOTE',
        customer_name: 'Rahul',
        customer_email: 'rahul@gmail.com',
        customer_phone: '9876543210',
        shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', address_line1: 'Flat 101 Example St', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
        subtotal: 369900,
        shipping_charge: 8000,
        cod_fee: 0,
        total_price: 377900,
        payment_method: 'ONLINE',
        payment_status: 'paid',
        production_status: 'ready_to_ship',
        shiprocket_order_id: cfLinkedOrderId,
        awb_code: cfLinkedAwb,
        ready_to_ship_approved: 1,
        ready_to_ship_approved_by: 'ops@themarshans.shop',
        qc_passed: 1,
        physically_packed: 1,
        measurement_source: 'verified_physical',
        verified_weight_grams: 1000,
        verified_dimensions_cm: JSON.stringify({ length: 22, breadth: 20, height: 22 })
      }]];
    }
    if (q.startsWith('UPDATE custom_forge_orders') && q.includes('shiprocket_order_id = ?')) {
      cfLinkedOrderId = params[0] || cfLinkedOrderId;
      cfLinkedAwb = 'AWB-CF-808';
      return [{ affectedRows: 1 }];
    }
    if (q.includes('FROM custom_forge_order_items')) {
      return [[{ product_name_snapshot: 'Lady Justice', variant_sku_snapshot: 'MRSH-CF-LJ-1FT', unit_price: 369900, quantity: 1 }]];
    }
    if (q.includes('FROM custom_forge_payments')) {
      return [[{ id: 1, gateway_payment_id: 'pay_cf_909', status: 'captured' }]];
    }
    if (q.includes('SELECT new_status AS status, note, created_at FROM custom_forge_order_status_history')) {
      return [[{ status: 'ready_to_ship', note: 'Shiprocket shipment created', created_at: '2026-12-20T12:00:00Z' }]];
    }
    return [{ affectedRows: 1 }];
  };

  await magicCheckoutService.syncOrderToShiprocket({ orderId: 808, isCustomForge: true, forceDispatch: true });

  // B. Webhook milestone for Custom Forge
  await magicCheckoutService.handleShiprocketWebhook(
    { order_id: 778899, channel_order_id: 'CF-MRSH-2026-NOTE', awb: 'AWB-CF-808', courier_name: 'Delhivery', current_status: 'IN TRANSIT' },
    'sr-wh-cf-note-test'
  );

  // C. Guest tracking timeline SELECT for Custom Forge
  const cfToken = magicCheckoutService.signGuestOrderToken({ orderId: 808, orderNumber: 'CF-MRSH-2026-NOTE', isCustomForge: true });
  const trackOut = await magicCheckoutService.trackStore2GuestOrder({ orderNumber: 'CF-MRSH-2026-NOTE', guestOrderToken: cfToken });
  assert.equal(trackOut.timeline.length, 1);
  assert.equal(trackOut.timeline[0].note, 'Shiprocket shipment created');

  // Verify trackStore2GuestOrder does NOT swallow SQL errors on history query
  failNextHistoryQuery = true;
  await assert.rejects(
    () => magicCheckoutService.trackStore2GuestOrder({ orderNumber: 'CF-MRSH-2026-NOTE', guestOrderToken: cfToken }),
    /Simulated history SQL failure/
  );

  // D. Refund history INSERT for Custom Forge
  await paymentService.processOrderRefund(
    { orderId: 808, storeId: 2, isCustomForge: true, reason: 'Customer request', adminUser: { uid: 'admin_1', email: 'ops@themarshans.shop' } }
  );

  // Verify processOrderRefund does NOT swallow SQL errors on history query
  failNextHistoryQuery = true;
  await assert.rejects(
    () => paymentService.processOrderRefund(
      { orderId: 808, storeId: 2, isCustomForge: true, reason: 'Retry audit error check', adminUser: { uid: 'admin_1', email: 'ops@themarshans.shop' } }
    ),
    /Simulated history SQL failure/
  );

  // Verify handleShiprocketWebhook does NOT swallow SQL errors on history query
  failNextHistoryQuery = true;
  await assert.rejects(
    () => magicCheckoutService.handleShiprocketWebhook(
      { order_id: 778899, channel_order_id: 'CF-MRSH-2026-NOTE', awb: 'AWB-CF-808', courier_name: 'Delhivery', current_status: 'DELIVERED' },
      'sr-wh-cf-note-test'
    ),
    /Simulated history SQL failure/
  );

  assert.equal(recordedHistorySql.length >= 6, true, 'All Custom Forge history paths must be exercised with schema column "note"');
});

test('25. MARSHANS_COD_CUSTOM_FORGE_ALLOWED=true enables Lady Justice COD within ₹10,000 while keeping QC/ready_to_ship dispatch safeguards & Store 1 isolation', async () => {
  process.env.MARSHANS_COD_ENABLED = 'true';
  process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED = 'true';
  process.env.MARSHANS_COD_MAX_AMOUNT_PAISE = '1000000';
  process.env.MARSHANS_CUSTOMER_SHIPPING_FEE_PAISE = '8000';
  process.env.MARSHANS_CUSTOMER_COD_FEE_PAISE = '4000';
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  shiprocketService.clearCaches();

  const pol = magicCheckoutService.getStore2CodPolicy();
  assert.equal(pol.customForgeAllowed, true);

  let srCodFlag = 1;
  let srCreateCalls = 0;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok-cf-cod' }) };
    if (u.includes('/v1/external/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            available_courier_companies: [
              { courier_company_id: 24, courier_name: 'Delhivery Surface 5kg', freight_charge: 95, cod: srCodFlag, cod_charges: 45, etd: 'Dec 24, 2026' }
            ]
          }
        })
      };
    }
    if (u.includes('/v1/external/orders/create/adhoc')) {
      srCreateCalls += 1;
      return { ok: true, status: 200, json: async () => ({ order_id: 991122, shipment_id: 882211, courier_name: 'Delhivery Surface 5kg' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  let insertedCfOrderParams = null;
  let updatedProdStatus = null;
  const mockConn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params) {
      const q = String(sql);
      if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'actual_shipping_cost' }, { COLUMN_NAME: 'actual_cod_cost' }, { COLUMN_NAME: 'shipping_subsidy' }, { COLUMN_NAME: 'checkout_session_id' }, { COLUMN_NAME: 'coupon_code' }, { COLUMN_NAME: 'discount_total' }, { COLUMN_NAME: 'second_customer_name' }]];
      if (q.includes('FROM custom_forge_products WHERE slug =')) return [[{ id: 1, name: 'Lady Justice' }]];
      if (q.includes('FROM custom_forge_product_variants')) return [[{ id: 2, product_id: 1, product_name: 'Lady Justice', variant_sku: 'MRSH-CF-LJ-1FT', size_label: '1 FT', height_mm: 305, price: 369900, custom_mode_allowed: 1, active: 1 }]];
      if (q.includes('SELECT id, email, name, phone FROM users')) return [[{ id: 55, email: 'guest@example.com', name: 'Rahul', phone: '9876543210' }]];
      if (q.includes('INSERT INTO custom_forge_orders')) {
        insertedCfOrderParams = params;
        return [{ insertId: 909 }];
      }
      if (q.includes('INSERT INTO custom_forge_order_items')) return [{ insertId: 1201 }];
      if (q.includes('FROM custom_forge_orders WHERE (id = ? OR order_number = ?)')) {
        return [[{ id: 909, order_number: 'CF-MRSH-2026-COD1', production_status: 'order_placed', payment_status: 'pending', payment_method: 'COD' }]];
      }
      if (q.includes('UPDATE custom_forge_orders SET production_status = ?')) {
        updatedProdStatus = params[0];
        return [{ affectedRows: 1 }];
      }
      return [[]];
    }
  };
  pool.getConnection = async () => mockConn;
  pool.execute = async (sql, params) => {
    const q = String(sql);
    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'shiprocket_order_id' }, { COLUMN_NAME: 'shiprocket_shipment_id' }, { COLUMN_NAME: 'awb_code' }, { COLUMN_NAME: 'courier_name' }, { COLUMN_NAME: 'shiprocket_status' }]];
    if (q.includes('FROM custom_forge_products WHERE slug =')) return [[{ id: 1, name: 'Lady Justice' }]];
    if (q.includes('FROM custom_forge_product_variants')) return [[{ id: 2, product_id: 1, product_name: 'Lady Justice', variant_sku: 'MRSH-CF-LJ-1FT', size_label: '1 FT', height_mm: 305, price: 369900, custom_mode_allowed: 1, active: 1 }]];
    if (q.includes('SELECT * FROM custom_forge_orders WHERE id = ? AND store_id = 2')) {
      return [[{
        id: 909,
        store_id: 2,
        order_number: 'CF-MRSH-2026-COD1',
        customer_name: 'Rahul',
        customer_email: 'rahul@example.com',
        customer_phone: '9876543210',
        shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', address_line1: 'Flat 101', city: 'Hyderabad', state: 'Telangana', pincode: '500001', country: 'India' }),
        subtotal: 369900,
        shipping_charge: 8000,
        cod_fee: 4000,
        discount_total: 0,
        total_price: 381900,
        payment_method: 'COD',
        payment_status: 'pending',
        production_status: updatedProdStatus || 'order_placed'
      }]];
    }
    if (q.includes('FROM custom_forge_order_items')) {
      return [[{ product_name_snapshot: 'Lady Justice', size_label_snapshot: '1 FT', variant_sku_snapshot: 'MRSH-CF-LJ-1FT', unit_price: 369900, quantity: 1 }]];
    }
    return [{ affectedRows: 1 }];
  };

  // A. Eligible 1 FT Lady Justice quote returns cod_available: true, ₹80 + ₹40
  const rCfOk = makeMockRes();
  await magicCheckoutController.quoteDeliveryHandler(
    { storeId: 2, headers: {}, body: { pincode: '500001', state: 'Telangana', custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }], subtotal_paise: 369900, allow_cod: true } },
    rCfOk,
    (e) => { throw e; }
  );
  assert.equal(rCfOk.out.statusCode, 200);
  assert.equal(rCfOk.out.body.data.serviceable, true);
  assert.equal(rCfOk.out.body.data.cod_available, true);
  assert.equal(rCfOk.out.body.data.shipping_fee_rupees, 80);
  assert.equal(rCfOk.out.body.data.cod_fee_rupees, 40);

  // B. Over ₹10,000 Custom Forge quote still enforces COD cap (cod_limit_exceeded)
  const rCfCap = makeMockRes();
  await magicCheckoutController.quoteDeliveryHandler(
    { storeId: 2, headers: {}, body: { pincode: '500001', state: 'Telangana', custom_forge_items: [{ variant_id: 2, quantity: 3, custom_mode: 0 }], subtotal_paise: 1109700, allow_cod: true } },
    rCfCap,
    (e) => { throw e; }
  );
  assert.equal(rCfCap.out.statusCode, 200);
  assert.equal(rCfCap.out.body.data.cod_available, false);
  assert.equal(rCfCap.out.body.data.cod_unavailable_reason, 'cod_limit_exceeded');

  // C. Shiprocket PIN with cod=0 still hides COD even when MARSHANS_COD_CUSTOM_FORGE_ALLOWED=true
  srCodFlag = 0;
  const rPinNoCod = makeMockRes();
  await magicCheckoutController.quoteDeliveryHandler(
    { storeId: 2, headers: {}, body: { pincode: '799001', state: 'Tripura', custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }], subtotal_paise: 369900, allow_cod: true } },
    rPinNoCod,
    (e) => { throw e; }
  );
  assert.equal(rPinNoCod.out.body.data.serviceable, true);
  assert.equal(rPinNoCod.out.body.data.cod_available, false);
  srCodFlag = 1;

  // D. Direct Custom Forge COD order creation: payable = ₹3,699 + ₹80 + ₹40 = ₹3,819 & Shiprocket dispatch deferred while order_placed
  const created = await magicCheckoutService.createStore2DirectOrder({
    payload: {
      customer_email: 'rahul@example.com',
      customer_name: 'Rahul',
      customer_phone: '9876543210',
      payment_method: 'COD',
      custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
      shipping_address: {
        name: 'Rahul',
        phone: '9876543210',
        address_line1: 'Flat 101, Example Street',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      }
    }
  });
  assert.equal(created.is_custom_forge, true);
  assert.equal(created.payment_method, 'COD');
  assert.equal(created.payment_status, 'pending');
  assert.equal(created.shipping_charge_paise, 8000);
  assert.equal(created.cod_fee_paise, 4000);
  assert.equal(created.total_price_paise, 381900);
  assert.equal(created.shiprocket_synced, false, 'Custom Forge COD must NOT dispatch Shiprocket before ready_to_ship');
  assert.equal(srCreateCalls, 0);
  assert.ok(insertedCfOrderParams && insertedCfOrderParams.includes('COD'));

  // E. Advancing Custom Forge status alone without QC/physical packing/RTS approval MUST NOT auto-create Shiprocket shipments
  const customForgeService = require('../server/services/customForgeService');
  await customForgeService.updateCustomForgeOrderStatus(909, { status: 'ready_to_ship', note: 'QC passed' }, { role: 'admin', email: 'ops@themarshans.shop' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(updatedProdStatus, 'ready_to_ship');
  assert.equal(srCreateCalls, 0, 'Status update alone must NEVER bypass Ready to Ship physical approval to create a Shiprocket order');

  // Restore defaults
  delete process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED;
});

test('26. Complete address transfer audit (Rahul synthetic data): Magic Checkout Prepaid/COD, Shiprocket Prepaid/COD ("The Marshans"), edit preservation & malformed rejection', async () => {
  process.env.MARSHANS_COD_ENABLED = 'true';
  process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED = 'true';
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
  process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION = 'The Marshans';
  process.env.MARSHANS_SHIPROCKET_COMPANY_ID = '12694584';
  process.env.MARSHANS_SHIPROCKET_CHANNEL_ID = '22202';
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_marshans';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'secret_marshans_key';
  shiprocketService.clearCaches();

  const syntheticRahul = {
    name: 'Rahul',
    email: 'rahul@gmail.com',
    badPhone: '12345678',
    validPhone: '9876543210',
    addressLine1: 'Flat 101, Example Street',
    addressLine2: 'Near Example Park',
    city: 'Hyderabad',
    state: 'Telangana',
    pincode: '500001'
  };

  // A. Block malformed/missing address fields BEFORE touching DB or Shiprocket
  await assert.rejects(
    () => magicCheckoutService.createStore2DirectOrder({
      payload: {
        customer_email: syntheticRahul.email,
        customer_name: syntheticRahul.name,
        customer_phone: syntheticRahul.badPhone,
        payment_method: 'COD',
        custom_forge_items: [{ variant_id: 2, quantity: 1 }],
        shipping_address: {
          name: syntheticRahul.name,
          phone: syntheticRahul.badPhone,
          address_line1: syntheticRahul.addressLine1,
          address_line2: syntheticRahul.addressLine2,
          city: syntheticRahul.city,
          state: syntheticRahul.state,
          pincode: syntheticRahul.pincode
        }
      }
    }),
    (err) => err.statusCode === 400 && /10-digit mobile phone/i.test(err.message)
  );

  for (const [badField, override] of [
    ['short address', { address_line1: '123' }],
    ['missing city', { city: '' }],
    ['missing state', { state: '' }],
    ['invalid pincode', { pincode: '50001' }]
  ]) {
    await assert.rejects(
      () => magicCheckoutService.createStore2DirectOrder({
        payload: {
          customer_email: syntheticRahul.email,
          customer_name: syntheticRahul.name,
          payment_method: 'COD',
          custom_forge_items: [{ variant_id: 2, quantity: 1 }],
          shipping_address: {
            name: syntheticRahul.name,
            phone: syntheticRahul.validPhone,
            address_line1: syntheticRahul.addressLine1,
            address_line2: syntheticRahul.addressLine2,
            city: syntheticRahul.city,
            state: syntheticRahul.state,
            pincode: syntheticRahul.pincode,
            ...override
          }
        }
      }),
      (err) => err.statusCode === 400,
      `Malformed field (${badField}) must reject safely with HTTP 400`
    );
  }

  // B. Capture Magic Checkout Razorpay Prepaid + COD finalization & Shiprocket adhoc payloads
  const shiprocketAdhocPayloads = [];
  let persistedShippingJson = null;
  let magicMode = 'PREPAID';

  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok-sr-audit', company_id: 12694584 }) };
    if (u.includes('/v1/external/settings/company/pickup')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            shipping_address: [
              { id: 102, company_id: 12694584, pickup_location: 'The Marshans', address: 'Villa No. 31 E, Hirise Meadows', city: 'Hyderabad', state: 'Telangana', country: 'India', pin_code: '500090', name: 'Ops', phone: '9876543210', phone_verified: 1, status: 2 }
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
    if (u.includes('/v1/external/courier/serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            available_courier_companies: [
              { courier_company_id: 41, courier_name: 'Delhivery Air', freight_charge: 112, cod: 1, cod_charges: 49, etd: '2 days' }
            ]
          }
        })
      };
    }
    if (u.includes('/v1/external/orders/create/adhoc')) {
      shiprocketAdhocPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ order_id: 88001 + shiprocketAdhocPayloads.length, shipment_id: 77001 + shiprocketAdhocPayloads.length, courier_name: 'Delhivery Air' }) };
    }
    if (u.includes('api.razorpay.com/v1/orders/order_')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: magicMode === 'COD' ? 'order_MagicCod88' : 'order_MagicPrepaid88',
          status: magicMode === 'COD' ? 'attempted' : 'paid',
          amount_paid: magicMode === 'COD' ? 0 : 377900,
          shipping_fee: 8000,
          cod_fee: magicMode === 'COD' ? 4000 : 0,
          customer_details: {
            name: syntheticRahul.name,
            email: syntheticRahul.email,
            contact: `+91${syntheticRahul.validPhone}`,
            shipping_address: {
              name: syntheticRahul.name,
              contact: `+91${syntheticRahul.validPhone}`,
              line1: syntheticRahul.addressLine1,
              line2: syntheticRahul.addressLine2,
              city: syntheticRahul.city,
              state: syntheticRahul.state,
              zipcode: syntheticRahul.pincode,
              country: 'India'
            }
          }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  let lastOrderKind = 'custom_forge';
  const makeSessionRow = () => ({
    id: magicMode === 'COD' ? 92 : 91,
    session_token: magicMode === 'COD' ? 'sess_cod_92' : 'sess_pre_91',
    store_id: 2,
    firebase_uid: 'fb_rahul_1',
    customer_id: 501,
    guest_session_id: null,
    order_kind: lastOrderKind,
    razorpay_order_id: magicMode === 'COD' ? 'order_MagicCod88' : 'order_MagicPrepaid88',
    items_subtotal_paise: 369900,
    discount_paise: 0,
    shipping_fee_paise: 8000,
    cod_fee_paise: magicMode === 'COD' ? 4000 : 0,
    actual_shipping_cost_paise: 11200,
    actual_cod_cost_paise: magicMode === 'COD' ? 4900 : 0,
    total_weight_grams: 1000,
    package_dimensions_cm: JSON.stringify({ length: 22, breadth: 20, height: 22 }),
    cod_eligible: 1,
    status: 'pending',
    items_snapshot: JSON.stringify([
      { product_id: 1, variant_id: 2, variant_sku: 'MRSH-CF-LJ-1FT', product_name: 'Lady Justice', size_label: '1 FT', height_mm: 305, unit_price_paise: 369900, quantity: 1, total_price_paise: 369900, customization: { custom_mode_enabled: false } }
    ])
  });

  const mockConn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params) {
      const q = String(sql);
      if (q.includes('FROM magic_checkout_sessions WHERE razorpay_order_id = ?')) return [[makeSessionRow()]];
      if (q.includes('FROM users WHERE')) return [[{ id: 501, email: syntheticRahul.email, name: syntheticRahul.name, phone: syntheticRahul.validPhone }]];
      if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'actual_shipping_cost' }, { COLUMN_NAME: 'actual_cod_cost' }, { COLUMN_NAME: 'shipping_subsidy' }, { COLUMN_NAME: 'checkout_session_id' }, { COLUMN_NAME: 'coupon_code' }, { COLUMN_NAME: 'discount_total' }, { COLUMN_NAME: 'second_customer_name' }]];
      if (q.includes('INSERT INTO custom_forge_orders')) {
        persistedShippingJson = JSON.parse(params[5]);
        return [{ insertId: magicMode === 'COD' ? 702 : 701 }];
      }
      return [{ insertId: 1 }];
    }
  };
  pool.getConnection = async () => mockConn;
  pool.execute = async (sql) => {
    const q = String(sql);
    if (q.includes('FROM magic_checkout_sessions WHERE (razorpay_order_id = ?')) return [[makeSessionRow()]];
    if (q.includes('SELECT total_weight_grams, package_dimensions_cm FROM magic_checkout_sessions')) return [[{ total_weight_grams: 1000, package_dimensions_cm: JSON.stringify({ length: 22, breadth: 20, height: 22 }) }]];
    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'shiprocket_order_id' }, { COLUMN_NAME: 'shiprocket_shipment_id' }, { COLUMN_NAME: 'awb_code' }, { COLUMN_NAME: 'courier_name' }, { COLUMN_NAME: 'shiprocket_status' }]];
    if (q.includes('SELECT * FROM custom_forge_orders WHERE id = ?')) {
      return [[{
        id: magicMode === 'COD' ? 702 : 701,
        store_id: 2,
        order_number: magicMode === 'COD' ? 'CF-MRSH-COD702' : 'CF-MRSH-PRE701',
        customer_name: syntheticRahul.name,
        customer_email: syntheticRahul.email,
        customer_phone: syntheticRahul.validPhone,
        shipping_address: JSON.stringify(persistedShippingJson),
        checkout_session_id: makeSessionRow().session_token,
        subtotal: 369900,
        discount_total: 0,
        shipping_charge: 8000,
        cod_fee: magicMode === 'COD' ? 4000 : 0,
        total_price: magicMode === 'COD' ? 381900 : 377900,
        payment_method: magicMode === 'COD' ? 'COD' : 'ONLINE',
        payment_status: magicMode === 'COD' ? 'pending' : 'paid',
        production_status: 'ready_to_ship',
        ready_to_ship_approved: 1,
        ready_to_ship_approved_by: 'ops@themarshans.shop',
        qc_passed: 1,
        physically_packed: 1,
        measurement_source: 'verified_physical',
        verified_weight_grams: 1000,
        verified_dimensions_cm: JSON.stringify({ length: 22, breadth: 20, height: 22 })
      }]];
    }
    if (q.includes('FROM custom_forge_order_items')) {
      return [[{ product_name_snapshot: 'Lady Justice', size_label_snapshot: '1 FT', variant_sku_snapshot: 'MRSH-CF-LJ-1FT', unit_price: 369900, quantity: 1 }]];
    }
    return [{ affectedRows: 1 }];
  };

  // B1. Magic shipping-info returns exact ₹80 shipping + ₹40 COD without fee stacking
  const sInfo = await magicCheckoutService.getMagicShippingInfo({
    order_id: 'order_MagicPrepaid88',
    addresses: [{ id: 'addr_rahul', zipcode: syntheticRahul.pincode, state_code: 'TG', country: 'IN' }]
  });
  assert.equal(sInfo.addresses[0].shipping_methods[0].serviceable, true);
  assert.equal(sInfo.addresses[0].shipping_methods[0].shipping_fee, 8000);
  assert.equal(sInfo.addresses[0].shipping_methods[0].cod, true);
  assert.equal(sInfo.addresses[0].shipping_methods[0].cod_fee, 4000);

  // B2. Finalize Magic Checkout Prepaid -> Shiprocket Prepaid payload
  const preSig = crypto.createHmac('sha256', 'secret_marshans_key').update('order_MagicPrepaid88|pay_MagicPre88').digest('hex');
  await magicCheckoutService.finalizeMagicCheckoutOrder({
    razorpayOrderId: 'order_MagicPrepaid88',
    razorpayPaymentId: 'pay_MagicPre88',
    razorpaySignature: preSig,
    source: 'verify'
  });
  assert.equal(persistedShippingJson.address_line1, syntheticRahul.addressLine1);
  assert.equal(persistedShippingJson.address_line2, syntheticRahul.addressLine2);
  assert.equal(persistedShippingJson.pincode, syntheticRahul.pincode);

  await magicCheckoutService.syncOrderToShiprocket({ orderId: 701, isCustomForge: true, forceDispatch: true });
  const srPre = shiprocketAdhocPayloads[0];
  assert.equal(srPre.pickup_location, 'The Marshans');
  assert.equal(srPre.payment_method, 'Prepaid');
  assert.equal(srPre.billing_customer_name, 'Rahul');
  assert.equal(srPre.billing_email, 'rahul@gmail.com');
  assert.equal(srPre.billing_phone, '9876543210');
  assert.equal(srPre.billing_address, 'Flat 101, Example Street');
  assert.equal(srPre.billing_address_2, 'Near Example Park');
  assert.equal(srPre.shipping_address, 'Flat 101, Example Street');
  assert.equal(srPre.shipping_address_2, 'Near Example Park');
  assert.equal(srPre.shipping_city, 'Hyderabad');
  assert.equal(srPre.shipping_state, 'Telangana');
  assert.equal(srPre.shipping_pincode, '500001');
  assert.equal(srPre.shipping_charges, 80);
  assert.equal(srPre.transaction_charges, undefined);
  assert.equal(srPre.sub_total, 3699);
  assert.equal(srPre.weight, 1);
  assert.deepEqual([srPre.length, srPre.breadth, srPre.height], [22, 20, 22]);

  // B3. Finalize Magic Checkout COD -> Shiprocket COD payload (₹80 + ₹40 only, no ₹112/₹49 leak)
  magicMode = 'COD';
  await magicCheckoutService.finalizeMagicCheckoutOrder({
    razorpayOrderId: 'order_MagicCod88',
    paymentMode: 'COD',
    source: 'order.placed',
    eventId: 'evt_magic_cod_addr_1'
  });
  await magicCheckoutService.syncOrderToShiprocket({ orderId: 702, isCustomForge: true, forceDispatch: true });
  const srCod = shiprocketAdhocPayloads[1];
  assert.equal(srCod.pickup_location, 'The Marshans');
  assert.equal(srCod.payment_method, 'COD');
  assert.equal(srCod.shipping_address_2, 'Near Example Park');
  assert.equal(srCod.sub_total, 3699);
  assert.equal(srCod.shipping_charges, 80);
  assert.equal(srCod.transaction_charges, 40);
  assert.equal(srCod.sub_total + srCod.shipping_charges + srCod.transaction_charges - srCod.total_discount, 3819);

  // C. Direct Checkout with address_id respects edited addressLine1/addressLine2 instead of reverting to old DB address
  let directPersistedAddr = null;
  pool.execute = async (sql, params) => {
    const q = String(sql);
    if (q.includes('FROM customer_addresses') && q.includes('WHERE id = ?')) {
      return [[{
        id: 77, user_id: 501, firebase_uid: 'fb_rahul_1', label: 'Home',
        full_name: 'Old Name', phone: '9000000000',
        address_line: 'Old Street 99', address_line2: 'Old Landmark',
        city: 'Hyderabad', state: 'Telangana', pincode: '500001', country: 'India', is_default: 1
      }]];
    }
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'label' }, { COLUMN_NAME: 'address_line2' }, { COLUMN_NAME: 'address_fingerprint' }]];
    if (q.includes('FROM custom_forge_products WHERE slug =')) return [[{ id: 1, name: 'Lady Justice' }]];
    if (q.includes('FROM custom_forge_product_variants')) return [[{ id: 2, product_id: 1, product_name: 'Lady Justice', variant_sku: 'MRSH-CF-LJ-1FT', size_label: '1 FT', height_mm: 305, price: 369900, custom_mode_allowed: 1, active: 1 }]];
    if (q.includes('FROM coupons')) return [[]];
    return [[]];
  };
  mockConn.execute = async (sql, params) => {
    const q = String(sql);
    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return [[{ COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'second_customer_name' }]];
    if (q.includes('FROM custom_forge_products WHERE slug =')) return [[{ id: 1, name: 'Lady Justice' }]];
    if (q.includes('FROM custom_forge_product_variants')) return [[{ id: 2, product_id: 1, product_name: 'Lady Justice', variant_sku: 'MRSH-CF-LJ-1FT', size_label: '1 FT', height_mm: 305, price: 369900, custom_mode_allowed: 1, active: 1 }]];
    if (q.includes('SELECT id, email, name, phone FROM users')) return [[{ id: 501, email: syntheticRahul.email, name: syntheticRahul.name, phone: syntheticRahul.validPhone }]];
    if (q.includes('INSERT INTO custom_forge_orders')) {
      directPersistedAddr = JSON.parse(params[5]);
      return [{ insertId: 703 }];
    }
    return [{ insertId: 1 }];
  };

  await magicCheckoutService.createStore2DirectOrder({
    firebaseUser: { uid: 'fb_rahul_1', email: syntheticRahul.email, name: syntheticRahul.name },
    payload: {
      address_id: 77,
      save_address: false,
      payment_method: 'COD',
      custom_forge_items: [{ variant_id: 2, quantity: 1 }],
      shipping_address: {
        name: syntheticRahul.name,
        phone: syntheticRahul.validPhone,
        addressLine1: syntheticRahul.addressLine1,
        addressLine2: syntheticRahul.addressLine2,
        city: syntheticRahul.city,
        state: syntheticRahul.state,
        pincode: syntheticRahul.pincode
      }
    }
  });
  assert.equal(directPersistedAddr.address_line1, 'Flat 101, Example Street');
  assert.equal(directPersistedAddr.address_line2, 'Near Example Park');

  delete process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED;
  delete process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION;
});
