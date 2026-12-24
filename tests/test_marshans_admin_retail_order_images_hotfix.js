/**
 * Regression Tests — Store 2 Marshans Admin Retail Order Image Attachment Hotfix
 * Ensures attachRetailLineItems never queries non-existent mp.image_url, resolves
 * Store 2 retail product images cleanly across multiple/missing images & legacy fallback,
 * preserves Custom Forge orders, and keeps Store 1 (CHIPAKK) isolated.
 */
const assert = require('assert');
const { describe, test, beforeEach, afterEach } = require('node:test');

const dbPath = require.resolve('../server/config/database');
const orderServicePath = require.resolve('../server/services/orderService');
const cfServicePath = require.resolve('../server/services/customForgeService');
const pushServicePath = require.resolve('../server/services/adminPushService');
const controllerPath = require.resolve('../server/controllers/marshansAdminController');

function loadControllerWithMocks({ poolExecute, getOrders, getOrderById, getCfOrders, getCfOrderById }) {
  delete require.cache[controllerPath];

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      pool: { execute: poolExecute }
    }
  };

  require.cache[orderServicePath] = {
    id: orderServicePath,
    filename: orderServicePath,
    loaded: true,
    exports: {
      getOrders: getOrders || (async () => ({ orders: [] })),
      getOrderById: getOrderById || (async () => null)
    }
  };

  require.cache[cfServicePath] = {
    id: cfServicePath,
    filename: cfServicePath,
    loaded: true,
    exports: {
      getAdminCustomForgeOrders: getCfOrders || (async () => ({ orders: [] })),
      getAdminCustomForgeOrderById: getCfOrderById || (async () => null),
      resolveCustomForgeProductImage: (item) => {
        const sku = String(item?.variant_sku_snapshot || item?.sku || '').toUpperCase();
        if (sku.includes('MRSH-CF-LJ')) return '/assets/products/lady-justice-front.webp';
        return '/assets/products/lady-justice-front.webp';
      }
    }
  };

  require.cache[pushServicePath] = {
    id: pushServicePath,
    filename: pushServicePath,
    loaded: true,
    exports: {}
  };

  return require(controllerPath);
}

describe('THE MARSHANS Admin Retail Order Line-Item Hotfix', () => {
  const originalCache = {};

  beforeEach(() => {
    for (const p of [dbPath, orderServicePath, cfServicePath, pushServicePath, controllerPath]) {
      originalCache[p] = require.cache[p];
    }
  });

  afterEach(() => {
    delete require.cache[controllerPath];
    for (const [p, entry] of Object.entries(originalCache)) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  test('1. Batch orders query uses marshans_product_images / lumo fallback and NEVER selects mp.image_url', async () => {
    const queries = [];
    const sampleStore2Orders = [
      {
        id: 501,
        order_number: 'MRSH-2026-0501',
        store_id: 2,
        payment_method: 'ONLINE',
        payment_status: 'paid',
        fulfillment_status: 'processing',
        customer_name: 'Aarav',
        shipping_address: { name: 'Aarav', city: 'Bengaluru' },
        total_price: 149900,
        created_at: '2026-12-24T04:00:00.000Z'
      }
    ];

    // Simulated multi-image + missing-image catalog behind SQL evaluation
    const marshansImages = [
      { id: 1, product_id: 41, image_url: '/uploads/gallery-secondary.webp', sort_order: 1, is_primary: 0 },
      { id: 2, product_id: 41, image_url: '/uploads/gallery-primary.webp', sort_order: 2, is_primary: 1 },
      { id: 3, product_id: 41, image_url: '/uploads/gallery-third.webp', sort_order: 0, is_primary: 0 }
    ];

    const controller = loadControllerWithMocks({
      getOrders: async ({ store_id }) => {
        assert.strictEqual(store_id, 2, 'Store 2 retail list must pin store_id=2');
        return { orders: sampleStore2Orders };
      },
      getCfOrders: async () => ({
        orders: [
          {
            id: 901,
            order_number: 'CF-MRSH-2026-0901',
            store_id: 2,
            payment_method: 'ONLINE',
            payment_status: 'paid',
            production_status: 'printing',
            customer_name: 'Meera',
            total_price: 499900,
            created_at: '2026-12-24T05:00:00.000Z',
            items: [
              {
                id: 88,
                product_id: 1,
                product_name_snapshot: 'Lady Justice Statue',
                variant_sku_snapshot: 'MRSH-CF-LJ-1.5FT',
                size_label_snapshot: '1.5 FT',
                height_mm_snapshot: 450,
                quantity: 1,
                unit_price: 499900,
                total_price: 499900,
                customization: {
                  custom_mode_enabled: true,
                  customer_name: 'Adv. Meera',
                  customer_designation: 'High Court'
                }
              }
            ]
          }
        ]
      }),
      poolExecute: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
          return [[{ COLUMN_NAME: 'marshans_product_id' }]];
        }
        if (sql.includes('FROM order_items oi')) {
          assert(!sql.includes('mp.image_url'), 'Must NEVER reference non-existent mp.image_url column');
          assert(sql.includes('INNER JOIN orders o ON o.id = oi.order_id AND o.store_id = 2'), 'Must enforce Store 2 isolation on join');
          assert(sql.includes('marshans_product_images'), 'Must resolve images via marshans_product_images');
          assert(sql.includes('ORDER BY mpi.is_primary DESC, mpi.sort_order ASC, mpi.id ASC'), 'Must select single deterministic primary image');
          assert(sql.includes('mp.lumo_light_image'), 'Must fallback to mp.lumo_light_image');
          assert(sql.includes('product_images'), 'Must preserve legacy product_images fallback');

          const primaryImg = marshansImages
            .filter(i => i.product_id === 41)
            .sort((a, b) => (b.is_primary - a.is_primary) || (a.sort_order - b.sort_order) || (a.id - b.id))[0]?.image_url || null;

          return [[
            {
              id: 1001,
              order_id: 501,
              product_id: null,
              marshans_product_id: 41,
              product_name: 'Minimal Desk Lamp',
              sku: 'MRSH-LAMP-01',
              variant_options: '{"Color":"Obsidian"}',
              unit_price: 99900,
              quantity: 1,
              total_price: 99900,
              marshans_image: primaryImg
            },
            {
              id: 1002,
              order_id: 501,
              product_id: null,
              marshans_product_id: 42,
              product_name: 'Lumo Cube',
              sku: 'MRSH-LUMO-02',
              variant_options: null,
              unit_price: 50000,
              quantity: 1,
              total_price: 50000,
              marshans_image: '/uploads/lumo-day.webp'
            },
            {
              id: 1003,
              order_id: 501,
              product_id: null,
              marshans_product_id: 43,
              product_name: 'Unphotographed Prototype',
              sku: 'MRSH-PROTO-03',
              variant_options: null,
              unit_price: 0,
              quantity: 1,
              total_price: 0,
              marshans_image: null
            }
          ]];
        }
        return [[]];
      }
    });

    let payload = null;
    const res = {
      status() { return this; },
      json(body) { payload = body; return body; }
    };

    await controller.getMarshansOrdersHandler({ query: {} }, res, (err) => { throw err; });

    assert.strictEqual(payload.success, true);
    assert.strictEqual(payload.data.orders.length, 2, 'Combined list must include Custom Forge and Retail order');

    const cfOrder = payload.data.orders.find(o => o.order_kind === 'custom_forge');
    const retailOrder = payload.data.orders.find(o => o.order_kind === 'retail');

    assert.ok(cfOrder && cfOrder.items.length === 1);
    assert.strictEqual(cfOrder.items[0].customization.name, 'Adv. Meera');
    assert.ok(cfOrder.items[0].image_url.includes('lady-justice-front.webp'));

    assert.ok(retailOrder && retailOrder.items.length === 3, 'All 3 retail line items must be attached without SQL error or duplicate rows');
    assert.strictEqual(retailOrder.items[0].product_id, 41, 'Hybrid marshans_product_id must resolve to product_id');
    assert.strictEqual(retailOrder.items[0].marshans_product_id, 41);
    assert.strictEqual(retailOrder.items[0].image_url, 'https://api.chipakk.shop/uploads/gallery-primary.webp');
    assert.strictEqual(retailOrder.items[1].image_url, 'https://api.chipakk.shop/uploads/lumo-day.webp');
    assert.strictEqual(retailOrder.items[2].image_url, null, 'Missing image must safely resolve to null');
  });

  test('2. Fallback when INFORMATION_SCHEMA has no marshans_product_id still avoids mp.image_url and skips Store 1', async () => {
    let executedSql = '';
    const controller = loadControllerWithMocks({
      poolExecute: async (sql, params) => {
        if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) return [[]];
        executedSql = sql;
        assert.deepStrictEqual(params, [777]);
        return [[
          {
            id: 2001,
            order_id: 777,
            product_id: 19,
            marshans_product_id: null,
            product_name: 'Legacy Shelf Stand',
            sku: 'MRSH-STAND-19',
            variant_options: null,
            unit_price: 25000,
            quantity: 2,
            total_price: 50000,
            marshans_image: '/uploads/legacy-stand.jpg'
          }
        ]];
      }
    });

    const retailOrders = [{ order_id: 777, items: [] }];
    await controller.attachRetailLineItems(retailOrders);

    assert(!executedSql.includes('mp.image_url'));
    assert(executedSql.includes('oi.product_id'));
    assert.strictEqual(retailOrders[0].items.length, 1);
    assert.strictEqual(retailOrders[0].items[0].image_url, 'https://api.chipakk.shop/uploads/legacy-stand.jpg');
  });

  test('3. Store 1 (CHIPAKK) orders never returned by getMarshansOrdersHandler and Store 2 detail route preserves items', async () => {
    let getOrdersStoreArg = null;
    const controller = loadControllerWithMocks({
      getOrders: async ({ store_id }) => {
        getOrdersStoreArg = store_id;
        return { orders: [] };
      },
      getOrderById: async (id, storeId) => {
        assert.strictEqual(storeId, 2);
        return {
          id: 501,
          order_number: 'MRSH-2026-0501',
          store_id: 2,
          payment_method: 'ONLINE',
          payment_status: 'paid',
          fulfillment_status: 'processing',
          total_price: 99900,
          items: [{ id: 1, product_id: 41, product_name: 'Lamp', sku: 'SKU', quantity: 1, unit_price: 99900, total_price: 99900, img: '/uploads/lamp.webp' }]
        };
      },
      poolExecute: async () => [[]]
    });

    let listBody = null;
    await controller.getMarshansOrdersHandler({ query: { category: 'MARSHANS_RETAIL' } }, { status() { return this; }, json(b) { listBody = b; } }, (e) => { throw e; });
    assert.strictEqual(getOrdersStoreArg, 2);
    assert.strictEqual(listBody.data.store_id, 2);

    let detailBody = null;
    await controller.getMarshansOrderByIdHandler({ params: { feedId: 'retail_501' } }, { status() { return this; }, json(b) { detailBody = b; } }, (e) => { throw e; });
    assert.strictEqual(detailBody.data.items.length, 1);
    assert.strictEqual(detailBody.data.items[0].image_url, 'https://api.chipakk.shop/uploads/lamp.webp');
  });
});
