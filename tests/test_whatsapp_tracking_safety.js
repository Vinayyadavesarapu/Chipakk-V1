/**
 * THE MARSHANS (Store 2) — Production WhatsApp Shipping & Out-for-Delivery Tracking Safety Tests
 *
 * Covers:
 * 1. Missing, empty and invalid AWB (fail closed before claim; TRACKING_NOT_AVAILABLE retryable skip)
 * 2. Order ID / Shiprocket ID substituted as AWB
 * 3. Missing or invalid tracking URL (account-orders URL, storefront URL, insecure/malformed URL)
 * 4. Valid Shiprocket tracking data (derived URL + explicit URL + webhook correlation + confirmation/delivered untouched)
 * 5. Later AWB assignment via Shiprocket AWB assignment & admin shipping update without status toggle
 * 6. Stale fulfillment events (in-memory, live DB stage, notification log progression, out-of-order webhook)
 * 7. Concurrent dispatch and duplicate prevention
 * 8. Customer consent withdrawal before retry
 * 9. CHIPAKK (Store 1) isolation + synthetic QA isolation review
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { pool } = require('../server/config/database');
const whatsappService = require('../server/services/whatsappNotificationService');
const whatsappConsentService = require('../server/services/whatsappConsentService');
const orderService = require('../server/services/orderService');
const customForgeService = require('../server/services/customForgeService');
const magicCheckoutService = require('../server/services/magicCheckoutService');

function createMockDbHarness() {
  const state = {
    orders: new Map(),
    cfOrders: new Map(),
    payments: [],
    cfPayments: [],
    notifLogs: [],
    qaTestLogs: [],
    phonePrefs: new Map(),
    consentEvents: [],
    statusHistory: [],
    cfStatusHistory: [],
    nextNotifId: 1
  };

  function seedConsentOrder(base, { isCf = false } = {}) {
    const row = {
      id: base.id,
      store_id: base.store_id ?? 2,
      order_number: base.order_number,
      customer_name: base.customer_name || 'Aarav Sharma',
      customer_email: base.customer_email || 'aarav@example.com',
      customer_phone: base.customer_phone || '9876543210',
      shipping_address: JSON.stringify({
        name: base.customer_name || 'Aarav Sharma',
        phone: base.customer_phone || '9876543210',
        address_line1: '12 Jubilee Hills',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500033'
      }),
      payment_method: base.payment_method || 'ONLINE',
      payment_status: base.payment_status || 'paid',
      fulfillment_status: base.fulfillment_status || 'SHIPPED',
      production_status: base.production_status || 'shipped',
      shiprocket_order_id: base.shiprocket_order_id || null,
      shiprocket_shipment_id: base.shiprocket_shipment_id || null,
      shiprocket_status: base.shiprocket_status || null,
      ready_to_ship_approved: base.ready_to_ship_approved !== undefined ? base.ready_to_ship_approved : 1,
      ready_to_ship_approved_by: base.ready_to_ship_approved_by || 'ops@themarshans.shop',
      qc_passed: base.qc_passed !== undefined ? base.qc_passed : 1,
      physically_packed: base.physically_packed !== undefined ? base.physically_packed : 1,
      measurement_source: base.measurement_source || 'verified_physical',
      verified_weight_grams: base.verified_weight_grams || 500,
      verified_dimensions_cm: base.verified_dimensions_cm || JSON.stringify({ length: 18, breadth: 15, height: 15 }),
      awb_code: base.awb_code !== undefined ? base.awb_code : null,
      tracking_no: base.tracking_no !== undefined ? base.tracking_no : null,
      courier_name: base.courier_name || null,
      courier: base.courier || null,
      ship_date: base.ship_date || null,
      ship_notes: base.ship_notes || null,
      etd: base.etd !== undefined ? base.etd : null,
      delivered_at: base.delivered_at !== undefined ? base.delivered_at : null,
      subtotal: base.subtotal || 249900,
      discount_total: 0,
      shipping_charge: 0,
      cod_fee: 0,
      total_price: base.total_price || 249900,
      whatsapp_opt_in: base.whatsapp_opt_in !== undefined ? base.whatsapp_opt_in : 1,
      whatsapp_feedback_opt_in: base.whatsapp_feedback_opt_in !== undefined ? base.whatsapp_feedback_opt_in : 0,
      whatsapp_consent_phone: base.whatsapp_consent_phone !== undefined ? base.whatsapp_consent_phone : '919876543210',
      whatsapp_consent_at: base.whatsapp_consent_at || new Date(Date.now() - 60000),
      whatsapp_consent_source: 'store2_direct_prepaid',
      whatsapp_consent_version: 'mrsh_wa_tx_v1_2026_12',
      created_at: new Date(),
      updated_at: new Date()
    };
    if (isCf) state.cfOrders.set(row.id, row);
    else state.orders.set(row.id, row);
    if (row.payment_status === 'paid') {
      const targetPays = isCf ? state.cfPayments : state.payments;
      targetPays.push({ order_id: row.id, status: 'captured', gateway_payment_id: `pay_tr_${row.id}`, amount: row.total_price });
    }
    return row;
  }

  async function execSql(sql, params = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();

    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      return [[
        { TABLE_NAME: 'whatsapp_notification_logs' },
        { TABLE_NAME: 'whatsapp_consent_events' },
        { TABLE_NAME: 'whatsapp_phone_preferences' },
        { TABLE_NAME: 'whatsapp_qa_test_logs' }
      ]];
    }

    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
      const tblParam = String(params[0] || '').toLowerCase();
      if (q.includes("TABLE_NAME = 'whatsapp_notification_logs'") && q.includes('claim_token')) {
        return [[
          { COLUMN_NAME: 'claim_token' },
          { COLUMN_NAME: 'correlation_id' },
          { COLUMN_NAME: 'lease_expires_at' }
        ]];
      }
      if (q.includes("TABLE_NAME = 'whatsapp_qa_test_logs'") && q.includes('claim_token')) {
        return [[
          { COLUMN_NAME: 'claim_token' },
          { COLUMN_NAME: 'correlation_id' },
          { COLUMN_NAME: 'lease_expires_at' }
        ]];
      }
      if (tblParam === 'orders' || q.includes("TABLE_NAME = 'orders'")) {
        return [[
          'cod_fee', 'coupon_code', 'discount_total', 'shiprocket_order_id', 'shiprocket_shipment_id',
          'awb_code', 'courier_name', 'shiprocket_status', 'ready_to_ship_approved', 'ready_to_ship_approved_by',
          'qc_passed', 'physically_packed', 'measurement_source', 'verified_weight_grams', 'verified_dimensions_cm',
          'whatsapp_opt_in', 'whatsapp_feedback_opt_in',
          'whatsapp_consent_phone', 'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
        ].map((COLUMN_NAME) => ({ COLUMN_NAME }))];
      }
      if (tblParam === 'custom_forge_orders' || q.includes("TABLE_NAME = 'custom_forge_orders'")) {
        return [[
          'cod_fee', 'coupon_code', 'discount_total', 'shiprocket_order_id', 'shiprocket_shipment_id',
          'awb_code', 'courier_name', 'courier', 'tracking_no', 'shiprocket_status',
          'ready_to_ship_approved', 'ready_to_ship_approved_by', 'qc_passed', 'physically_packed',
          'measurement_source', 'verified_weight_grams', 'verified_dimensions_cm',
          'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
          'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
        ].map((COLUMN_NAME) => ({ COLUMN_NAME }))];
      }
      return [[]];
    }

    if (q.includes('FROM orders WHERE store_id = ? AND id = ? LIMIT 1')) {
      const [sId, id] = params;
      const row = state.orders.get(Number(id));
      return [row && Number(row.store_id) === Number(sId) ? [row] : []];
    }
    if (q.includes('FROM custom_forge_orders WHERE store_id = ? AND id = ? LIMIT 1')) {
      const [sId, id] = params;
      const row = state.cfOrders.get(Number(id));
      return [row && Number(row.store_id) === Number(sId) ? [row] : []];
    }
    if (q.includes('FROM payments WHERE order_id = ?')) {
      return [state.payments.filter((p) => Number(p.order_id) === Number(params[0]))];
    }
    if (q.includes('FROM custom_forge_payments WHERE order_id = ?')) {
      return [state.cfPayments.filter((p) => Number(p.order_id) === Number(params[0]))];
    }
    if (q.startsWith('SELECT created_at') && q.includes('FROM orders WHERE id = ?')) {
      const row = state.orders.get(Number(params[0]));
      const targetStore = q.includes('store_id = 1') ? 1 : 2;
      return [row && Number(row.store_id) === targetStore ? [{ created_at: row.created_at, created_at_epoch_sec: Math.floor(new Date(row.created_at).getTime() / 1000) }] : []];
    }
    if (q.startsWith('SELECT created_at') && q.includes('FROM custom_forge_orders WHERE id = ?')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [{ created_at: row.created_at, created_at_epoch_sec: Math.floor(new Date(row.created_at).getTime() / 1000) }] : []];
    }

    // Order freshness query inside whatsappNotificationService
    if (q.startsWith('SELECT fulfillment_status') && q.includes('FROM orders WHERE id = ?')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [{ fulfillment_status: row.fulfillment_status, shiprocket_status: row.shiprocket_status, created_at: row.created_at }] : []];
    }
    if (q.startsWith('SELECT production_status') && q.includes('FROM custom_forge_orders WHERE id = ? AND store_id = 2')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [{ production_status: row.production_status, shiprocket_status: row.shiprocket_status, created_at: row.created_at }] : []];
    }

    // Consent order lookups (Store 1 & Store 2)
    if (q.includes('SELECT id, store_id') && q.includes('whatsapp_opt_in') && q.includes('FROM custom_forge_orders')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [row] : []];
    }
    if (q.includes('SELECT id, store_id') && q.includes('whatsapp_opt_in') && q.includes('FROM orders')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [row] : []];
    }
    if (q.includes('SELECT whatsapp_opt_in') && q.includes('FROM custom_forge_orders')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [row] : []];
    }
    if (q.includes('SELECT whatsapp_opt_in') && q.includes('FROM orders')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [row] : []];
    }

    // Phone preference lookups & opt-outs
    if (q.includes('FROM whatsapp_phone_preferences')) {
      const pref = state.phonePrefs.get(params[0]);
      return [pref ? [pref] : []];
    }
    if (q.startsWith('INSERT INTO whatsapp_phone_preferences')) {
      const phone = params[0];
      const ts = params[1] ? new Date(params[1]) : new Date();
      const source = params[2];
      const evId = params[3] || null;
      const existing = state.phonePrefs.get(phone);
      if (existing && existing.last_event_timestamp && ts.getTime() < new Date(existing.last_event_timestamp).getTime()) {
        return [{ affectedRows: 0 }];
      }
      state.phonePrefs.set(phone, {
        store_id: 2,
        phone_normalized: phone,
        opted_out: 1,
        opted_out_at: ts,
        opt_out_source: source,
        last_event_timestamp: ts,
        last_consent_event_id: evId
      });
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('INSERT INTO whatsapp_consent_events')) {
      state.consentEvents.push({ id: state.consentEvents.length + 1, params });
      return [{ insertId: state.consentEvents.length }];
    }
    if (q.includes("UPDATE whatsapp_notification_logs SET status = 'skipped', error_message = 'CUSTOMER_OPTED_OUT'")) {
      return [{ affectedRows: 0 }];
    }

    // Notification log lookups & atomic claim state machine
    if (q.includes('SELECT id, status, meta_message_id, correlation_id, lease_expires_at FROM whatsapp_notification_logs')) {
      const [sId, ev, oId, cf] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      return [row ? [row] : []];
    }
    if (q.includes('SELECT id, status, meta_message_id') && q.includes('FROM whatsapp_notification_logs')) {
      const [sId, ev, oId, cf] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      return [row ? [row] : []];
    }
    if (q.startsWith('INSERT IGNORE INTO whatsapp_notification_logs')) {
      const [sId, oId, oNum, cf, ev, rec, cName, tpl, lang, tplStat, payload, claimTok, corrId, leaseSec] = params;
      const existing = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      if (existing) return [{ affectedRows: 0, insertId: 0 }];
      const row = {
        id: state.nextNotifId++,
        store_id: sId,
        order_id: oId,
        order_number: oNum,
        is_custom_forge: cf,
        event_type: ev,
        recipient_phone: rec,
        customer_name: cName,
        template_name: tpl,
        template_language: lang,
        template_status: tplStat,
        payload,
        meta_message_id: null,
        status: 'sending',
        error_message: null,
        claim_token: claimTok || null,
        correlation_id: corrId || null,
        lease_expires_at: leaseSec ? new Date(Date.now() + Number(leaseSec) * 1000) : null,
        attempts: 1,
        sent_at: null,
        created_at: new Date()
      };
      state.notifLogs.push(row);
      return [{ affectedRows: 1, insertId: row.id }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET recipient_phone = ?, customer_name = ?, payload = ?')) {
      const [rec, cName, payload, sId, ev, oId, cf, claimTok] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf && r.status === 'sending' && (!claimTok || r.claim_token === claimTok));
      if (!row) return [{ affectedRows: 0 }];
      row.recipient_phone = rec; row.customer_name = cName; row.payload = payload;
      return [{ affectedRows: 1 }];
    }
    if (q.includes('SET recipient_phone = ?, customer_name = ?, template_name = ?') && q.includes("status = 'sending'")) {
      const [rec, cName, tpl, lang, tplStat, payload, claimTok, corrId, leaseSec, sId, ev, oId, cf] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      if (!row || !['scheduled', 'gated', 'skipped', 'failed_definite', 'rejected'].includes(row.status) || row.meta_message_id) {
        return [{ affectedRows: 0 }];
      }
      row.recipient_phone = rec;
      row.customer_name = cName;
      row.template_name = tpl;
      row.template_language = lang;
      row.template_status = tplStat;
      row.payload = payload;
      row.status = 'sending';
      row.error_message = null;
      row.claim_token = claimTok;
      row.correlation_id = corrId;
      row.lease_expires_at = new Date(Date.now() + Number(leaseSec) * 1000);
      row.attempts = (row.attempts || 0) + 1;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('INSERT INTO whatsapp_notification_logs')) {
      const [sId, oId, oNum, cf, ev, rec, cName, tpl, lang, tplStat, payload, wamid, status, errMsg, schedAt, sentAt] = params;
      const existing = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      if (existing) {
        if (!['sending', 'acceptance_uncertain', 'queued', 'accepted', 'sent', 'delivered', 'read', 'failed'].includes(existing.status)) {
          existing.status = status;
          existing.error_message = errMsg;
          existing.payload = payload || existing.payload;
          existing.attempts = (existing.attempts || 0) + 1;
        }
        existing.meta_message_id = existing.meta_message_id || wamid;
        return [{ affectedRows: 1 }];
      }
      const row = {
        id: state.nextNotifId++,
        store_id: sId,
        order_id: oId,
        order_number: oNum,
        is_custom_forge: cf,
        event_type: ev,
        recipient_phone: rec,
        customer_name: cName,
        template_name: tpl,
        template_language: lang,
        template_status: tplStat,
        payload,
        meta_message_id: wamid,
        status,
        error_message: errMsg,
        claim_token: null,
        correlation_id: null,
        lease_expires_at: null,
        attempts: 1,
        scheduled_at: schedAt,
        sent_at: sentAt,
        created_at: new Date()
      };
      state.notifLogs.push(row);
      return [{ insertId: row.id }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET meta_message_id = COALESCE')) {
      const [wamid, sId, ev, oId, cf, claimTok] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf && r.claim_token === claimTok);
      if (!row) return [{ affectedRows: 0 }];
      if (['sending', 'acceptance_uncertain'].includes(row.status)) {
        row.status = 'queued';
        row.error_message = null;
      }
      row.meta_message_id = row.meta_message_id || wamid;
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET claim_token = CASE WHEN')) {
      const [newStat, errMsg, , sId, ev, oId, cf, claimTok] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf && r.claim_token === claimTok);
      if (!row) return [{ affectedRows: 0 }];
      if (row.status === 'sending') {
        row.status = newStat;
        row.error_message = errMsg;
        if (newStat === 'skipped') row.claim_token = null;
      }
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.includes('FROM whatsapp_notification_logs WHERE meta_message_id = ? AND store_id = 2')) {
      const row = state.notifLogs.find((r) => r.meta_message_id === params[0] && r.store_id === 2);
      return [row ? [row] : []];
    }
    if (q.includes('FROM whatsapp_notification_logs WHERE correlation_id = ? AND store_id = 2')) {
      const row = state.notifLogs.find((r) => r.correlation_id === params[0] && r.store_id === 2);
      return [row ? [row] : []];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET status = ?,')) {
      const id = params[params.length - 2];
      const expectedStatus = params[params.length - 1];
      const row = state.notifLogs.find((r) => r.id === id && r.status === expectedStatus);
      if (row) {
        row.status = params[0];
        row.error_message = params[1];
        if (q.includes('sent_at = COALESCE')) row.sent_at = row.sent_at || params[2];
        row.lease_expires_at = null;
      }
      return [{ affectedRows: row ? 1 : 0 }];
    }

    // Retail & Custom Forge full hydration queries (orderService / customForgeService / magicCheckoutService)
    if (q.includes('FROM custom_forge_orders o') || q.includes('FROM custom_forge_orders cfo')) {
      const idOrNum = String(params[0]);
      const found = state.cfOrders.get(Number(idOrNum)) || Array.from(state.cfOrders.values()).find((r) => r.order_number === String(params[1] || idOrNum));
      return [found ? [found] : []];
    }
    if (q.includes('FROM custom_forge_orders WHERE') && (q.includes('store_id = 2') || q.includes('store_id = ?'))) {
      const hasStoreParam = q.includes('store_id = ?');
      const targetStore = hasStoreParam ? Number(params[0]) : 2;
      const offset = hasStoreParam ? 1 : 0;
      const numId = Number(params[offset]);
      const strId = String(params[offset + 1] || '');
      const altStrId = String(params[offset + 2] || strId);
      const awbKey = String(params[offset + 3] || strId);
      const srId = Number(params[offset + 4] || params[offset + 2] || 0);
      const found = [state.cfOrders.get(numId), ...Array.from(state.cfOrders.values())].find(
        (r) => r && Number(r.store_id) === targetStore && (
          r.id === numId || r.order_number === strId || r.order_number === altStrId ||
          (awbKey && r.awb_code === awbKey) || (srId && r.shiprocket_order_id === srId)
        )
      );
      return [found ? [{ ...found, current_fulfillment_status: found.production_status }] : []];
    }
    if (q.includes('FROM custom_forge_order_items')) {
      const ordId = Number(params[0]);
      const ord = state.cfOrders.get(ordId);
      return [[{
        id: 1,
        order_id: ordId,
        variant_id: 2,
        variant_sku_snapshot: 'MRSH-CF-LJ-1FT',
        product_name_snapshot: 'Lady Justice',
        size_label_snapshot: '1 foot',
        quantity: 1,
        unit_price: ord?.total_price || 369900,
        total_price: ord?.total_price || 369900,
        hero_image_url: '/assets/products/custom-forge/name plate front.png'
      }]];
    }
    if (q.includes('FROM custom_forge_order_status_history')) {
      return [state.cfStatusHistory.filter((h) => h.order_id === Number(params[0]))];
    }
    if (q.startsWith('INSERT INTO custom_forge_order_status_history')) {
      state.cfStatusHistory.push({ order_id: Number(params[0]), status: params[1], note: params[2], changed_by: params[3] });
      return [{ insertId: state.cfStatusHistory.length }];
    }

    if (q.includes('FROM orders o')) {
      const key = params[0];
      const found = typeof key === 'number'
        ? state.orders.get(key)
        : (state.orders.get(Number(key)) || Array.from(state.orders.values()).find((r) => r.order_number === String(key)));
      if (!found) return [[]];
      if (params.length > 1 && found.store_id !== Number(params[1])) return [[]];
      return [[found]];
    }
    if (q.includes('SELECT shiprocket_status FROM orders WHERE id = ?')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [{ shiprocket_status: row.shiprocket_status }] : []];
    }
    if (q.includes('SELECT shiprocket_status FROM custom_forge_orders WHERE id = ?')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [{ shiprocket_status: row.shiprocket_status }] : []];
    }
    if (q.includes('FROM orders WHERE') && (q.includes('store_id = 2') || q.includes('store_id = ?'))) {
      const hasStoreParam = q.includes('store_id = ?');
      const targetStore = hasStoreParam ? Number(params[0]) : 2;
      const offset = hasStoreParam ? 1 : 0;
      const numId = Number(params[offset]);
      const strKey = String(params[offset + 1] || '');
      const altStrKey = String(params[offset + 2] || strKey);
      const awbKey = String(params[offset + 3] || strKey);
      const srId = Number(params[offset + 4] || params[offset + 2] || 0);
      const found = [state.orders.get(numId), ...Array.from(state.orders.values())].find(
        (r) => r && Number(r.store_id) === targetStore && (
          r.id === numId || r.order_number === strKey || r.order_number === altStrKey ||
          (awbKey && r.awb_code === awbKey) || (srId && r.shiprocket_order_id === srId)
        )
      );
      return [found ? [{ ...found, current_fulfillment_status: found.fulfillment_status }] : []];
    }
    if (q.includes('FROM order_items oi')) {
      const ordId = Number(params[0]);
      const ord = state.orders.get(ordId);
      return [[{
        id: 1,
        order_id: ordId,
        product_id: 20,
        marshans_product_id: 20,
        product_name: 'Lumo Studio Lamp',
        sku: 'MRSH-LUMO-20',
        quantity: 1,
        unit_price: ord?.total_price || 249900,
        total_price: ord?.total_price || 249900,
        product_image: '/uploads/lumo.png'
      }]];
    }
    if (q.includes('FROM order_status_history')) {
      return [state.statusHistory.filter((h) => h.order_id === Number(params[0]))];
    }
    if (q.startsWith('INSERT INTO order_status_history')) {
      state.statusHistory.push({ order_id: Number(params[0]), status: params[1], changed_by: params[2], note: params[3] });
      return [{ insertId: state.statusHistory.length }];
    }

    // Updates to orders / custom_forge_orders
    if (q.startsWith('UPDATE orders SET courier = ?, tracking_no = ?, ship_date = ?, ship_notes = ?')) {
      const [courier, trackingNo, shipDate, shipNotes, id] = params;
      const row = state.orders.get(Number(id));
      if (row) {
        row.courier = courier;
        row.tracking_no = trackingNo;
        row.ship_date = shipDate;
        row.ship_notes = shipNotes;
      }
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if (q.startsWith('UPDATE orders SET fulfillment_status = ? WHERE id = ?')) {
      const row = state.orders.get(Number(params[1]));
      if (row) row.fulfillment_status = params[0];
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if (/^UPDATE\s+(orders|custom_forge_orders)\s+SET\s+/i.test(q) && (q.includes('awb_code = COALESCE') || q.includes('shiprocket_status = ?'))) {
      const isCf = /^UPDATE\s+custom_forge_orders\b/i.test(q);
      const map = isCf ? state.cfOrders : state.orders;
      const hasStoreParam = /AND\s+store_id\s*=\s*\?/i.test(q);
      const id = Number(hasStoreParam ? params[params.length - 2] : params[params.length - 1]);
      const row = map.get(id);
      if (row) {
        const setSegment = (q.split(/\bSET\b/i)[1] || '').split(/\bWHERE\b/i)[0] || '';
        const clauses = [];
        let buf = '';
        let depth = 0;
        for (const ch of setSegment) {
          if (ch === '(') depth++;
          else if (ch === ')') depth = Math.max(0, depth - 1);
          if (ch === ',' && depth === 0) {
            if (buf.trim()) clauses.push(buf.trim());
            buf = '';
          } else {
            buf += ch;
          }
        }
        if (buf.trim()) clauses.push(buf.trim());
        let pIdx = 0;
        for (const clause of clauses) {
          const placeholders = (clause.match(/\?/g) || []).length;
          const val = placeholders > 0 ? params[pIdx] : undefined;
          pIdx += placeholders;
          if (/^awb_code\b/i.test(clause) && val) {
            row.awb_code = val;
            row.tracking_no = row.tracking_no || val;
          } else if (/^tracking_no\b|^tracking_number\b/i.test(clause) && val) {
            row.tracking_no = val;
          } else if (/^courier_name\b/i.test(clause) && val) {
            row.courier_name = val;
            row.courier = row.courier || val;
          } else if (/^courier\b/i.test(clause) && val) {
            row.courier = val;
          } else if (/^shiprocket_status\s*=\s*'([^']+)'/i.test(clause)) {
            row.shiprocket_status = clause.match(/^shiprocket_status\s*=\s*'([^']+)'/i)[1];
          } else if (/^shiprocket_status\s*=/i.test(clause) && val) {
            row.shiprocket_status = val;
          } else if (/^(fulfillment_status|production_status)\s*=/i.test(clause) && val) {
            const col = clause.match(/^(fulfillment_status|production_status)/i)[1];
            row[col] = val;
          }
        }
      }
      return [{ affectedRows: row ? 1 : 0 }];
    }

    if (q.startsWith('INSERT IGNORE INTO whatsapp_qa_test_logs')) {
      state.qaTestLogs.push({ test_reference: params[2], status: 'sending', claim_token: params[9] });
      return [{ affectedRows: 1, insertId: state.qaTestLogs.length }];
    }
    if (q.startsWith('UPDATE whatsapp_qa_test_logs')) {
      return [{ affectedRows: 1 }];
    }
    if (q.includes('FROM whatsapp_qa_test_logs')) {
      return [[]];
    }

    return [[]];
  }

  return { state, execSql, seedConsentOrder };
}

test('Store 2 WhatsApp Tracking Safety & Lifecycle Regression Suite', async (t) => {
  const origEnv = { ...process.env };
  const origExecute = pool.execute.bind(pool);
  const origGetConn = pool.getConnection.bind(pool);
  const origFetch = global.fetch;

  const harness = createMockDbHarness();
  const sentPayloads = [];

  const setupActiveStore2 = () => {
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
    process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '1406196542585589';
    process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'test_token_only';
    process.env.MARSHANS_WHATSAPP_WABA_ID = '2546993972470762';
    process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION = 'v21.0';
    delete process.env.CHIPAKK_WHATSAPP_ENABLED;
    delete process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN;

    whatsappService.clearNotificationSchemaCache();
    whatsappService.clearWebhookEventCache();
    whatsappConsentService.clearConsentSchemaCache();
    whatsappService.setMetaApiTransportForTest(async (payload) => {
      sentPayloads.push(payload);
      return { statusCode: 200, body: { messages: [{ id: `wamid.test_${sentPayloads.length}` }] } };
    });
  };

  pool.execute = harness.execSql;
  pool.getConnection = async () => ({
    beginTransaction: async () => {},
    execute: harness.execSql,
    commit: async () => {},
    rollback: async () => {},
    release: () => {}
  });
  setupActiveStore2();

  t.after(() => {
    pool.execute = origExecute;
    pool.getConnection = origGetConn;
    global.fetch = origFetch;
    whatsappService.setMetaApiTransportForTest(null);
    whatsappService.clearNotificationSchemaCache();
    whatsappService.clearWebhookEventCache();
    whatsappConsentService.clearConsentSchemaCache();
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  });

  await t.test('1. Missing, empty, placeholder, and invalid AWB fail closed before claim with TRACKING_NOT_AVAILABLE', async () => {
    const beforeCount = sentPayloads.length;
    const cases = [
      { id: 1001, order_number: 'MRSH-2026-1001', awb_code: null, tracking_no: null, extra: {} },
      { id: 1002, order_number: 'MRSH-2026-1002', awb_code: '', tracking_no: '   ', extra: { tracking_no: '   ' } },
      { id: 1003, order_number: 'MRSH-2026-1003', awb_code: 'PENDING', tracking_no: null, extra: {} },
      { id: 1004, order_number: 'MRSH-2026-1004', awb_code: 'NA', tracking_no: null, extra: {} },
      { id: 1005, order_number: 'MRSH-2026-1005', awb_code: '0000', tracking_no: null, extra: {} },
      { id: 1006, order_number: 'MRSH-2026-1006', awb_code: 'AB1', tracking_no: null, extra: {} },
      { id: 1007, order_number: 'MRSH-2026-1007', awb_code: 'bad awb/123', tracking_no: null, extra: {} }
    ];

    for (const c of cases) {
      const ord = harness.seedConsentOrder(c);
      const shipRes = await whatsappService.notifyShippingUpdate({
        order: ord,
        orderId: ord.id,
        storeId: 2,
        trackingInfo: c.extra
      });
      assert.equal(shipRes.success, true);
      assert.equal(shipRes.status, 'skipped');
      assert.equal(shipRes.reason, 'TRACKING_NOT_AVAILABLE');
      assert.equal(shipRes.retry_allowed, true);

      const ofdOrd = harness.seedConsentOrder({ ...c, id: c.id + 10000, fulfillment_status: 'OUT_FOR_DELIVERY', etd: '30 Dec 2026' });
      const ofdRes = await whatsappService.notifyOutForDelivery({
        order: ofdOrd,
        orderId: ofdOrd.id,
        storeId: 2,
        extraData: c.extra
      });
      assert.equal(ofdRes.success, true);
      assert.equal(ofdRes.status, 'skipped');
      assert.equal(ofdRes.reason, 'TRACKING_NOT_AVAILABLE');

      for (const [ev, targetId] of [['shipping_update', ord.id], ['out_for_delivery', ofdOrd.id]]) {
        const logRow = harness.state.notifLogs.find((r) => r.order_id === targetId && r.event_type === ev);
        assert.ok(logRow, `Expected skipped log row for ${ev}`);
        assert.equal(logRow.status, 'skipped');
        assert.equal(logRow.meta_message_id, null);
        assert.equal(logRow.claim_token, null);
        assert.match(logRow.error_message, /^TRACKING_NOT_AVAILABLE:/);
      }
    }

    assert.equal(sentPayloads.length, beforeCount, 'Meta API must never be called without a valid AWB');
    assert.throws(
      () => whatsappService.buildTemplateBodyParameters('shipping_update', { order_number: 'MRSH-DIRECT-1' }, false, {}, 2),
      /TRACKING_NOT_AVAILABLE/
    );
  });

  await t.test('2. Order ID, Custom Forge ID, numeric ID, or Shiprocket internal ID substituted as AWB is rejected', async () => {
    const beforeCount = sentPayloads.length;
    const substitutions = [
      { id: 1011, order_number: 'MRSH-2026-1011', tracking_no: 'MRSH-2026-1011' },
      { id: 1012, order_number: 'MRSH-2026-1012', tracking_no: 'mrsh20261012' },
      { id: 1013, order_number: 'CF-MRSH-2026-1013', tracking_no: 'CF-MRSH-2026-1013', isCf: true },
      { id: 1014, order_number: 'MRSH-2026-1014', tracking_no: '1014' },
      { id: 1015, order_number: 'MRSH-2026-1015', shiprocket_order_id: 99887766, tracking_no: '99887766' },
      { id: 1016, order_number: 'MRSH-2026-1016', shiprocket_shipment_id: 55443322, tracking_no: '55443322' },
      { id: 1017, order_number: 'MRSH-2026-1017', tracking_no: 'MRSH-2026-9999' }
    ];

    for (const s of substitutions) {
      const ord = harness.seedConsentOrder(s, { isCf: Boolean(s.isCf) });
      const res = await whatsappService.notifyShippingUpdate({
        order: ord,
        orderId: ord.id,
        storeId: 2,
        isCustomForge: Boolean(s.isCf),
        trackingInfo: { courier: 'Delhivery', tracking_no: s.tracking_no }
      });
      assert.equal(res.status, 'skipped');
      assert.equal(res.reason, 'TRACKING_NOT_AVAILABLE');
      assert.equal(res.retry_allowed, true);
    }

    assert.equal(sentPayloads.length, beforeCount);
  });

  await t.test('3. Missing, untrusted domain, AWB-mismatched, and invalid tracking URLs fail closed', async () => {
    const beforeCount = sentPayloads.length;
    const badUrls = [
      '',
      null,
      'https://themarshans.shop/account/orders',
      'https://themarshans.shop/track?ref=MRSH-2026-1020',
      'https://chipakk.shop/account.html',
      '/account/orders',
      'http://shiprocket.co/tracking/SR777888',
      'javascript:alert(1)',
      'https://shiprocket.co/tracking/',
      'https://shiprocket.co/tracking/MRSH-2026-1020',
      'https://shiprocket.co/tracking/WRONG999999',
      'https://www.bluedart.com/track/WRONG999999',
      'https://evil-tracker.example.com/track/SR777888',
      'not-a-valid-url'
    ];

    for (let i = 0; i < badUrls.length; i++) {
      const ord = harness.seedConsentOrder({
        id: 1020 + i,
        order_number: `MRSH-2026-${1020 + i}`,
        awb_code: 'SR777888'
      });
      const res = await whatsappService.notifyShippingUpdate({
        order: ord,
        orderId: ord.id,
        storeId: 2,
        trackingInfo: { courier: 'Delhivery', tracking_no: 'SR777888', tracking_url: badUrls[i] }
      });
      assert.equal(res.status, 'skipped', `Expected skipped for URL: ${String(badUrls[i])}`);
      assert.equal(res.reason, 'TRACKING_NOT_AVAILABLE');
    }

    assert.equal(sentPayloads.length, beforeCount);
  });

  await t.test('4. Valid Shiprocket tracking data succeeds, correlates webhook updates, and leaves confirmation & delivered unchanged', async () => {
    const beforeCount = sentPayloads.length;
    const ordA = harness.seedConsentOrder({
      id: 1040,
      order_number: 'MRSH-2026-1040',
      awb_code: 'SR123456789',
      courier_name: 'Delhivery Surface',
      fulfillment_status: 'SHIPPED'
    });

    // Confirmation remains independent of AWB
    const preConfOrd = harness.seedConsentOrder({
      id: 1041,
      order_number: 'MRSH-2026-1041',
      awb_code: null,
      fulfillment_status: 'PROCESSING'
    });
    const confRes = await whatsappService.notifyOrderConfirmation({ order: preConfOrd, orderId: preConfOrd.id, storeId: 2 });
    assert.equal(confRes.status, 'queued');

    // Valid AWB derives trusted Shiprocket link automatically when explicit URL omitted
    const shipRes = await whatsappService.notifyShippingUpdate({
      order: ordA,
      orderId: ordA.id,
      storeId: 2
    });
    assert.equal(shipRes.status, 'queued');
    assert.ok(shipRes.correlation_id);
    const shipParams = sentPayloads[sentPayloads.length - 1].template.components[0].parameters;
    assert.equal(shipParams[3].text, 'SR123456789');
    assert.equal(shipParams[4].text, 'https://shiprocket.co/tracking/SR123456789');

    // Explicit valid courier HTTPS tracking URL is preserved on Out For Delivery (persisted carrier ETD)
    const ordB = harness.seedConsentOrder({
      id: 1042,
      order_number: 'MRSH-2026-1042',
      awb_code: 'BD99887766',
      courier_name: 'Blue Dart Air',
      fulfillment_status: 'OUT_FOR_DELIVERY',
      etd: '27 Dec 2026',
      delivered_at: new Date('2026-12-28T10:00:00Z')
    });
    const ofdRes = await whatsappService.notifyOutForDelivery({
      order: ordB,
      orderId: ordB.id,
      storeId: 2,
      trackingInfo: {
        courier: 'Blue Dart Air',
        tracking_no: 'BD99887766',
        tracking_url: 'https://www.bluedart.com/track/BD99887766'
      }
    });
    assert.equal(ofdRes.status, 'queued');
    const ofdParams = sentPayloads[sentPayloads.length - 1].template.components[0].parameters;
    assert.equal(ofdParams.length, 6);
    assert.equal(ofdParams[3].text, 'BD99887766');
    assert.equal(ofdParams[5].text, 'https://www.bluedart.com/track/BD99887766');

    // Webhook correlation updates queued -> sent -> delivered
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
                {
                  id: shipRes.meta_message_id,
                  status: 'delivered',
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  biz_opaque_callback_data: shipRes.correlation_id
                }
              ]
            }
          }]
        }]
      }
    });
    assert.equal(whRes.statuses_updated, 1);
    const updatedRow = harness.state.notifLogs.find((r) => r.order_id === ordA.id && r.event_type === 'shipping_update');
    assert.equal(updatedRow.status, 'delivered');

    // Order delivered notification remains unchanged even without tracking URL
    ordB.fulfillment_status = 'DELIVERED';
    const delivRes = await whatsappService.notifyOrderDelivered({ order: ordB, orderId: ordB.id, storeId: 2 });
    assert.equal(delivRes.status, 'queued');

    assert.equal(sentPayloads.length, beforeCount + 4);
  });

  await t.test('5. Later valid AWB assignment (Custom Forge & Retail) dispatches skipped notification without status change', async () => {
    process.env.MARSHANS_SHIPROCKET_EMAIL = 'ops@themarshans.shop';
    process.env.MARSHANS_SHIPROCKET_PASSWORD = 'secret';
    process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

    // 5a. Custom Forge order marked shipped before AWB exists -> skipped retryably
    const cfOrd = harness.seedConsentOrder({
      id: 1050,
      order_number: 'CF-MRSH-2026-1050',
      production_status: 'shipped',
      shiprocket_shipment_id: 771050,
      awb_code: null,
      tracking_no: null
    }, { isCf: true });

    const initialCfSkip = await whatsappService.notifyShippingUpdate({
      order: cfOrd,
      orderId: cfOrd.id,
      storeId: 2,
      isCustomForge: true
    });
    assert.equal(initialCfSkip.status, 'skipped');
    assert.equal(initialCfSkip.reason, 'TRACKING_NOT_AVAILABLE');

    // Order still at 'shipped' -> Shiprocket assigns AWB without changing production_status
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/v1/external/auth/login')) {
        return { ok: true, status: 200, json: async () => ({ token: 'sr_tok_1' }) };
      }
      if (u.includes('/v1/external/courier/assign/awb')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            awb_assign_status: 1,
            response: { data: { awb_code: 'SRCF105099', courier_name: 'Xpressbees' } }
          })
        };
      }
      throw new Error(`Unexpected fetch ${u}`);
    };

    const awbRes = await magicCheckoutService.assignShiprocketAwbForOrder({
      orderId: cfOrd.id,
      isCustomForge: true
    });
    assert.equal(awbRes.assigned, true);
    assert.equal(awbRes.awb_code, 'SRCF105099');
    await new Promise((r) => setTimeout(r, 25));

    // With strict AWB_ASSIGNED guard, carrier must confirm IN_TRANSIT before shipping_update dispatches
    cfOrd.shiprocket_status = 'IN_TRANSIT';
    const retryCfRes = await whatsappService.notifyShippingUpdate({
      order: cfOrd,
      orderId: cfOrd.id,
      storeId: 2,
      isCustomForge: true
    });
    assert.equal(retryCfRes.status, 'queued');

    const cfLog = harness.state.notifLogs.find((r) => r.order_id === cfOrd.id && r.is_custom_forge === 1 && r.event_type === 'shipping_update');
    assert.ok(cfLog);
    assert.equal(cfLog.status, 'queued');
    assert.ok(cfLog.meta_message_id);
    const cfPayloadParams = sentPayloads[sentPayloads.length - 1].template.components[0].parameters;
    assert.equal(cfPayloadParams[3].text, 'SRCF105099');
    assert.equal(cfPayloadParams[4].text, 'https://shiprocket.co/tracking/SRCF105099');

    // 5b. AWB assignment BEFORE shipped stage (ready_to_ship) must NOT prematurely fire shipping_update
    const prematureCfOrd = harness.seedConsentOrder({
      id: 1051,
      order_number: 'CF-MRSH-2026-1051',
      production_status: 'ready_to_ship',
      shiprocket_shipment_id: 771051,
      awb_code: null
    }, { isCf: true });
    const countBeforePremature = sentPayloads.length;
    await magicCheckoutService.assignShiprocketAwbForOrder({ orderId: prematureCfOrd.id, isCustomForge: true });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentPayloads.length, countBeforePremature);

    // 5c. Retail order marked OUT_FOR_DELIVERY without tracking -> skipped, then manual shipping entry dispatches Out For Delivery (not stale shipping_update)
    const retOrd = harness.seedConsentOrder({
      id: 1052,
      order_number: 'MRSH-2026-1052',
      fulfillment_status: 'OUT_FOR_DELIVERY',
      etd: '30 Dec 2026',
      awb_code: null,
      tracking_no: null
    });
    const skippedOfd = await whatsappService.notifyOutForDelivery({ order: retOrd, orderId: retOrd.id, storeId: 2 });
    assert.equal(skippedOfd.reason, 'TRACKING_NOT_AVAILABLE');

    await orderService.updateOrderShipping(retOrd.id, { courier: 'Blue Dart', tracking_no: 'BD105200' }, 2);
    await new Promise((r) => setTimeout(r, 25));

    const ofdLog = harness.state.notifLogs.find((r) => r.order_id === retOrd.id && r.event_type === 'out_for_delivery');
    assert.ok(ofdLog);
    assert.equal(ofdLog.status, 'queued');
    const shipLog = harness.state.notifLogs.find((r) => r.order_id === retOrd.id && r.event_type === 'shipping_update');
    assert.equal(shipLog, undefined, 'Manual tracking update on OUT_FOR_DELIVERY order must not emit stale shipping_update');
  });

  await t.test('6. Stale fulfillment events & out-of-order Shiprocket webhooks are suppressed before claim', async () => {
    const beforeCount = sentPayloads.length;

    // 6a. In-memory stale fulfillment stages
    const deliveredOrd = harness.seedConsentOrder({
      id: 1060,
      order_number: 'MRSH-2026-1060',
      fulfillment_status: 'DELIVERED',
      awb_code: 'SR106000'
    });
    const staleShip1 = await whatsappService.notifyShippingUpdate({ order: deliveredOrd, orderId: deliveredOrd.id, storeId: 2 });
    const staleOfd1 = await whatsappService.notifyOutForDelivery({ order: deliveredOrd, orderId: deliveredOrd.id, storeId: 2 });
    assert.equal(staleShip1.status, 'skipped');
    assert.equal(staleShip1.reason, 'FULFILLMENT_STAGE_STALE');
    assert.equal(staleOfd1.status, 'skipped');
    assert.equal(staleOfd1.reason, 'FULFILLMENT_STAGE_STALE');

    // 6b. Cancelled Custom Forge order suppresses shipping_update
    const cancelledCf = harness.seedConsentOrder({
      id: 1061,
      order_number: 'CF-MRSH-2026-1061',
      production_status: 'cancelled',
      awb_code: 'SR106100'
    }, { isCf: true });
    const staleCf = await whatsappService.notifyShippingUpdate({ order: cancelledCf, orderId: cancelledCf.id, storeId: 2, isCustomForge: true });
    assert.equal(staleCf.status, 'skipped');
    assert.equal(staleCf.reason, 'FULFILLMENT_STAGE_STALE');

    // 6c. Stale in-memory snapshot ('SHIPPED') rejected because DB order is already OUT_FOR_DELIVERY
    harness.seedConsentOrder({
      id: 1062,
      order_number: 'MRSH-2026-1062',
      fulfillment_status: 'OUT_FOR_DELIVERY',
      awb_code: 'SR106200'
    });
    const staleSnapshotRes = await whatsappService.notifyShippingUpdate({
      order: {
        id: 1062,
        store_id: 2,
        order_number: 'MRSH-2026-1062',
        customer_phone: '9876543210',
        fulfillment_status: 'SHIPPED',
        awb_code: 'SR106200',
        whatsapp_opt_in: 1,
        whatsapp_consent_phone: '919876543210'
      },
      orderId: 1062,
      storeId: 2
    });
    assert.equal(staleSnapshotRes.status, 'skipped');
    assert.equal(staleSnapshotRes.reason, 'FULFILLMENT_STAGE_STALE');

    // 6d. Out-of-order Shiprocket webhook IN TRANSIT after DELIVERED neither regresses status nor fires stale shipping_update
    process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET = 'sr-wh-secret-test';
    const whOut = await magicCheckoutService.handleShiprocketWebhook(
      { order_id: 881060, channel_order_id: 'MRSH-2026-1060', awb: 'SR106000', courier_name: 'Delhivery', current_status: 'IN TRANSIT' },
      'sr-wh-secret-test'
    );
    assert.equal(whOut.updated, false);
    assert.equal(whOut.stale_downgrade_blocked, true);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(harness.state.orders.get(1060).fulfillment_status, 'DELIVERED');
    assert.equal(sentPayloads.length, beforeCount);

    // 6e. Legitimate cancellation, return, and RTO webhooks are NEVER blocked by downgrade guard
    const rtoOrd = harness.seedConsentOrder({
      id: 1063,
      order_number: 'MRSH-2026-1063',
      fulfillment_status: 'SHIPPED',
      shiprocket_status: 'OUT_FOR_DELIVERY',
      awb_code: 'SR106300'
    });
    await magicCheckoutService.handleShiprocketWebhook(
      { order_id: 881063, channel_order_id: 'MRSH-2026-1063', awb: 'SR106300', courier_name: 'Delhivery', current_status: 'RTO INITIATED' },
      'sr-wh-secret-test'
    );
    assert.equal(harness.state.orders.get(rtoOrd.id).shiprocket_status, 'RTO_INITIATED');

    await magicCheckoutService.handleShiprocketWebhook(
      { order_id: 881063, channel_order_id: 'MRSH-2026-1063', awb: 'SR106300', courier_name: 'Delhivery', current_status: 'RTO DELIVERED' },
      'sr-wh-secret-test'
    );
    assert.equal(harness.state.orders.get(rtoOrd.id).fulfillment_status, 'CANCELLED');
    assert.equal(harness.state.orders.get(rtoOrd.id).shiprocket_status, 'RTO_DELIVERED');

    const cancelOrd = harness.seedConsentOrder({
      id: 1064,
      order_number: 'MRSH-2026-1064',
      fulfillment_status: 'SHIPPED',
      shiprocket_status: 'OUT_FOR_DELIVERY',
      awb_code: 'SR106400'
    });
    await magicCheckoutService.handleShiprocketWebhook(
      { order_id: 881064, channel_order_id: 'MRSH-2026-1064', awb: 'SR106400', courier_name: 'Delhivery', current_status: 'CANCELLED' },
      'sr-wh-secret-test'
    );
    assert.equal(harness.state.orders.get(cancelOrd.id).fulfillment_status, 'CANCELLED');
    assert.equal(harness.state.orders.get(cancelOrd.id).shiprocket_status, 'CANCELLED');
  });

  await t.test('7. Concurrent dispatch without AWB and concurrent retry after AWB prevent duplicates atomically', async () => {
    const beforeCount = sentPayloads.length;
    const ord = harness.seedConsentOrder({
      id: 1070,
      order_number: 'MRSH-2026-1070',
      fulfillment_status: 'SHIPPED',
      awb_code: null
    });

    // Two concurrent calls while AWB is still missing -> zero sends, retryable skipped state preserved
    const [rMiss1, rMiss2] = await Promise.all([
      whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2 }),
      whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2 })
    ]);
    assert.equal(rMiss1.status, 'skipped');
    assert.equal(rMiss2.status, 'skipped');
    assert.equal(sentPayloads.length, beforeCount);

    // Valid AWB assigned -> two concurrent calls race with slow Meta transport -> at most 1 send
    whatsappService.setMetaApiTransportForTest(async (payload) => {
      await new Promise((r) => setTimeout(r, 20));
      sentPayloads.push(payload);
      return { statusCode: 200, body: { messages: [{ id: `wamid.conc_${sentPayloads.length}` }] } };
    });
    ord.awb_code = 'SR107099';

    const [rOk1, rOk2] = await Promise.all([
      whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2 }),
      whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2 })
    ]);
    const statuses = [rOk1.status, rOk2.status].sort();
    assert.deepEqual(statuses, ['queued', 'skipped']);
    assert.equal(sentPayloads.length, beforeCount + 1);

    // Third sequential retry after sent -> already_sent
    const rAfter = await whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2 });
    assert.equal(rAfter.status, 'already_sent');
    assert.equal(sentPayloads.length, beforeCount + 1);
  });

  await t.test('8. Customer consent withdrawal (STOP / opt-out) before retry permanently blocks subsequent AWB dispatch', async () => {
    const beforeCount = sentPayloads.length;
    const phone = '9876591080';
    const ord = harness.seedConsentOrder({
      id: 1080,
      order_number: 'MRSH-2026-1080',
      customer_phone: phone,
      whatsapp_consent_phone: `91${phone}`,
      fulfillment_status: 'SHIPPED',
      awb_code: null
    });

    // Step 1: Ship triggered before AWB -> skipped cleanly as TRACKING_NOT_AVAILABLE
    const skipRes = await whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2 });
    assert.equal(skipRes.reason, 'TRACKING_NOT_AVAILABLE');

    // Step 2: Customer withdraws consent via WhatsApp STOP
    const stopRes = await whatsappConsentService.recordOptOut({
      phone,
      source: 'whatsapp_inbound_stop',
      inboundMessageId: 'wamid.stop_before_awb_1080',
      eventTimestamp: new Date(Date.now() + 1000)
    });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.outcome, 'opted_out');

    // Step 3: AWB later arrives and dispatch retries -> blocked fail closed as CUSTOMER_OPTED_OUT
    ord.awb_code = 'SR108099';
    const retryRes = await whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2 });
    assert.equal(retryRes.status, 'skipped');
    assert.equal(retryRes.reason, 'CUSTOMER_OPTED_OUT');
    assert.equal(sentPayloads.length, beforeCount);
  });

  await t.test('9. CHIPAKK (Store 1) stays isolated & QA synthetic path remains unaffected without expanding tracking pages', async () => {
    const beforeCount = sentPayloads.length;

    // 9a. Store 1 remains skipped when disabled
    const chipakkDisabled = await whatsappService.notifyShippingUpdate({
      order: { id: 2001, store_id: 1, order_number: 'CHP-2026-2001', customer_phone: '9876543210' },
      orderId: 2001,
      storeId: 1
    });
    assert.equal(chipakkDisabled.status, 'skipped');
    assert.equal(chipakkDisabled.reason, 'STORE_ISOLATION_EXCLUDED');

    // 9b. When Store 1 is explicitly configured with its own credentials, event flag, cutoff & consent, Store 1 stays isolated
    process.env.CHIPAKK_WHATSAPP_ENABLED = 'true';
    process.env.CHIPAKK_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    process.env.CHIPAKK_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
    process.env.CHIPAKK_WHATSAPP_ACTIVATION_CUTOFF_AT = '2026-01-01T00:00:00Z';
    process.env.CHIPAKK_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
    process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID = '999111222';
    process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN = 'chipakk_tok';
    process.env.CHIPAKK_WHATSAPP_TEMPLATE_SHIPPING_UPDATE = 'chipakk_shipping_update';
    const chipakkConsentedOrder = {
      id: 2002,
      store_id: 1,
      order_number: 'CHP-2026-2002',
      customer_phone: '9876543210',
      fulfillment_status: 'SHIPPED',
      awb_code: 'SR200200',
      created_at: new Date('2026-12-26T00:00:00Z'),
      whatsapp_opt_in: 1,
      whatsapp_feedback_opt_in: 0,
      whatsapp_consent_phone: '919876543210',
      whatsapp_consent_at: new Date('2026-12-26T00:00:00Z')
    };
    harness.state.orders.set(2002, chipakkConsentedOrder);
    const chipakkRes = await whatsappService.notifyShippingUpdate({
      order: chipakkConsentedOrder,
      orderId: 2002,
      storeId: 1
    });
    assert.equal(chipakkRes.status, 'queued');
    assert.equal(sentPayloads[sentPayloads.length - 1].template.name, 'chipakk_shipping_update');
    delete process.env.CHIPAKK_WHATSAPP_ENABLED;
    delete process.env.CHIPAKK_WHATSAPP_ORDER_CONFIRMATION_ENABLED;
    delete process.env.CHIPAKK_WHATSAPP_SHIPPING_UPDATE_ENABLED;
    delete process.env.CHIPAKK_WHATSAPP_ACTIVATION_CUTOFF_AT;
    delete process.env.CHIPAKK_WHATSAPP_TEMPLATE_APPROVAL_STATUS;
    delete process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN;
    delete process.env.CHIPAKK_WHATSAPP_TEMPLATE_SHIPPING_UPDATE;

    // 9c. Spoofed QA properties supplied via customer/admin payloads MUST NEVER bypass validation
    const spoofedOrd = harness.seedConsentOrder({
      id: 2003,
      order_number: 'MRSH-2026-2003',
      awb_code: null,
      tracking_no: null
    });
    spoofedOrd.is_qa_synthetic = true;
    const spoofRes = await whatsappService.notifyShippingUpdate({
      order: spoofedOrd,
      orderId: spoofedOrd.id,
      storeId: 2,
      trackingInfo: { is_qa_synthetic: true }
    });
    assert.equal(spoofRes.status, 'skipped');
    assert.equal(spoofRes.reason, 'TRACKING_NOT_AVAILABLE');
    assert.throws(
      () => whatsappService.buildTemplateBodyParameters(
        'shipping_update',
        { store_id: 2, order_number: 'MRSH-2026-2003', is_qa_synthetic: true },
        false,
        { tracking_no: 'QA-AWB-0001001', tracking_url: 'https://themarshans.shop/track?ref=spoof' },
        2
      ),
      /TRACKING_NOT_AVAILABLE/
    );

    // 9d. Internal QA dispatch via dispatchInternalQaTestMessage works with mocked transport & QA allowlist
    process.env.MARSHANS_WHATSAPP_TEST_MODE = 'true';
    process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST = '9876500999';
    const qaRes = await whatsappService.dispatchInternalQaTestMessage({
      recipientPhone: '9876500999',
      eventType: 'shipping_update',
      actorUid: 'qa_admin',
      actorEmail: 'qa@themarshans.shop',
      idempotencyKey: 'qa_track_check_1'
    });
    assert.equal(qaRes.ok, true);
    assert.equal(qaRes.data.status, 'queued');
    assert.equal(sentPayloads.length, beforeCount + 2);
  });
});
