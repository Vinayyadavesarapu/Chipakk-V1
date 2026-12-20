const settingsService = require('../services/settingsService');
const shippingService = require('../services/shippingService');
const taxProfileService = require('../services/taxProfileService');
const magicCheckoutService = require('../services/magicCheckoutService');
const { pool } = require('../config/database');
const { writeAuditLog } = require('../services/auditService');
const { sendSuccess, sendError } = require('../utils/responseHandler');

/**
 * Get Public Store Settings Handler (Customer Storefront)
 * GET /api/settings
 * Resolves settings strictly for the requesting storefront (chipakk.shop vs themarshans.shop)
 */
const getSettingsHandler = async (req, res, next) => {
  try {
    const storeId = req.storeId || 1;
    const settings = await settingsService.getStoreSettings(storeId);

    const policy = await shippingService.getShippingPolicy(storeId);
    const isStore2 = Number(storeId) === 2;
    const store2Tariff = isStore2 ? magicCheckoutService.getStore2CustomerTariff() : null;
    const activeShippingFee = isStore2 ? store2Tariff.shippingFeePaise : policy.standard_fee;
    const activeShippingThreshold = isStore2 ? 0 : policy.free_shipping_threshold;
    const isFreeShippingEnabled = isStore2 ? false : policy.free_shipping_enabled;
    const shippingFeeRupees = isStore2 ? Math.round(store2Tariff.shippingFeePaise / 100) : policy.standard_fee_rupees;
    const freeShippingThresholdRupees = isStore2 ? 0 : policy.free_shipping_threshold_rupees;

    // GST facts come from the same resolver the order service uses (never a second, drifting copy)
    let tax = null;
    try { tax = await taxProfileService.getTaxProfile(storeId, { settings }); } catch (taxErr) { console.warn('[Settings] tax profile unavailable:', taxErr.message); }

    // Filter to expose storefront-safe settings only
    const publicSettings = {
      store_id: storeId,
      store_code: req.storeCode || (storeId === 2 ? 'marshans' : 'chipakk'),
      store_name: settings.store_name || (storeId === 2 ? 'THE MARSHANS' : 'CHIPAKK'),
      store_status: settings.store_status || 'OPEN',
      order_acceptance: settings.order_acceptance || 'ACCEPTING ORDERS',
      gst_pct: 0,
      gst_rate: 0,
      gst_enabled: false,
      tax_pricing_mode: 'inclusive', // displayed prices already contain GST; it is never added on top
      trade_name: tax ? tax.trade_name : (storeId === 2 ? 'THE MARSHANS' : 'CHIPAKK'),
      // supplier identity is public information (it is printed on every invoice); shown only when it is real
      legal_supplier_name: tax ? tax.legal_supplier_name : null,
      gstin: tax ? tax.gstin : null,
      // false = the legal supplier is not configured yet, so the API will refuse to create GST orders
      checkout_tax_ready: true,
      shipping_fee: activeShippingFee,
      shipping_fee_rupees: shippingFeeRupees,
      ...(isStore2 ? {
        cod_fee: store2Tariff.codFeePaise,
        cod_fee_rupees: Math.round(store2Tariff.codFeePaise / 100)
      } : {}),
      free_shipping_enabled: isFreeShippingEnabled,
      free_shipping_threshold: activeShippingThreshold,
      free_shipping_threshold_rupees: freeShippingThresholdRupees,
      free_shipping_calculation: 'gross_subtotal',
      announcement_text: settings.announcement_text !== undefined && settings.announcement_text !== null ? String(settings.announcement_text) : '',
      announcement_active: settings.announcement_active === true || settings.announcement_active === 'true' || settings.announcement_active === 1,
      maintenance_active: settings.maintenance_active || false,
      maintenance_message: settings.maintenance_message || '',
      support_email: settings.support_email || (storeId === 2 ? 'support@themarshans.shop' : 'support@chipakk.shop'),
      support_phone: settings.support_phone || '+91 98765 00000'
    };

    // Include 3D specific settings if MARSHANS
    if (storeId === 2 && settings.material_settings) {
      publicSettings.material_settings = settings.material_settings;
    }

    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    return sendSuccess(res, {
      settings: publicSettings
    }, 'Store settings retrieved successfully');
  } catch (error) {
    console.warn('[Settings Public Handler Fallback]', error.message);
    const fallbackStoreId = req.storeId || 1;
    const isMarshans = fallbackStoreId === 2;

    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    return sendSuccess(res, {
      settings: {
        store_id: fallbackStoreId,
        store_code: isMarshans ? 'marshans' : 'chipakk',
        store_name: isMarshans ? 'THE MARSHANS' : 'CHIPAKK',
        store_status: 'OPEN',
        gst_pct: 0,
        gst_rate: 0,
        gst_enabled: false,
        checkout_tax_ready: true,
        shipping_fee: isMarshans ? 8000 : 50,
        shipping_fee_rupees: isMarshans ? 80 : 50,
        ...(isMarshans ? { cod_fee: 4000, cod_fee_rupees: 40 } : {}),
        free_shipping_enabled: !isMarshans,
        free_shipping_threshold: isMarshans ? 0 : 300,
        free_shipping_threshold_rupees: isMarshans ? 0 : 300,
        free_shipping_calculation: 'gross_subtotal',
        announcement_text: isMarshans ? 'PRECISION 3D PRINTING & CUSTOM ON-DEMAND MANUFACTURING' : 'WELCOME TO CHIPAKK! FREE SHIPPING ON ORDERS ₹300+',
        announcement_active: true,
        maintenance_active: false,
        maintenance_message: '',
        support_email: isMarshans ? 'support@themarshans.shop' : 'support@chipakk.shop',
        support_phone: '+91 98765 00000'
      }
    }, 'Public store settings fallback');
  }
};

/**
 * Get Admin Store Settings Handler
 * GET /api/admin/settings
 * Scoped to the currently selected store in Admin Panel
 */
const getAdminSettingsHandler = async (req, res, next) => {
  try {
    const storeId = req.storeId || 1;
    const settings = await settingsService.getStoreSettings(storeId);
    const isStore2 = Number(storeId) === 2;
    const shippingFeePaise = isStore2 ? 8000 : (Number(settings.shipping_fee) || 50);

    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    return sendSuccess(res, {
      store_id: storeId,
      store_code: req.storeCode || (isStore2 ? 'marshans' : 'chipakk'),
      settings: {
        ...settings,
        shipping_fee: shippingFeePaise,
        shipping_fee_rupees: isStore2 ? 80 : shippingFeePaise
      }
    }, 'Admin store settings retrieved successfully');
  } catch (error) {
    console.warn('[Settings Admin Handler Fallback]', error.message);
    const fallbackStoreId = req.storeId || 1;
    const isMarshans = fallbackStoreId === 2;

    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    return sendSuccess(res, {
      store_id: fallbackStoreId,
      store_code: isMarshans ? 'marshans' : 'chipakk',
      settings: {
        store_name: isMarshans ? 'THE MARSHANS' : 'CHIPAKK',
        store_status: 'OPEN',
        order_acceptance: 'ACCEPTING ORDERS',
        gst_pct: 0,
        shipping_fee: isMarshans ? 8000 : 50,
        shipping_fee_rupees: isMarshans ? 80 : 50,
        free_shipping_enabled: !isMarshans,
        free_shipping_threshold: isMarshans ? 0 : 300
      }
    }, 'Admin store settings fallback');
  }
};

/**
 * Update Admin Store Settings Handler
 * PUT /api/admin/settings
 * Updates settings strictly for req.storeId
 */
const updateSettingsHandler = async (req, res, next) => {
  try {
    const storeId = req.storeId || 1;
    const settingsMap = req.body;

    if (!settingsMap || typeof settingsMap !== 'object' || Array.isArray(settingsMap)) {
      return sendError(res, 'Settings object payload is required.', 400);
    }

    let updatedSettings;
    try {
      updatedSettings = await settingsService.updateStoreSettings(storeId, settingsMap);
    } catch (valErr) {
      if (valErr.statusCode === 400 || valErr.message.includes('Invalid') || valErr.message.includes('GST')) {
        return sendError(res, valErr.message, 400);
      }
      throw valErr;
    }

    // Write audit log if request is from an authenticated admin
    if (req.user && req.user.uid) {
      await writeAuditLog(
        req.user.uid,
        req.user.email || null,
        'settings.updated',
        'store_settings',
        String(storeId),
        {
          store_id: storeId,
          store_code: req.storeCode || (storeId === 2 ? 'marshans' : 'chipakk'),
          updated_keys: Object.keys(settingsMap)
        }
      ).catch(err => console.error('[Audit Log Error]', err.message));
    }

    return sendSuccess(res, {
      store_id: storeId,
      store_code: req.storeCode || (storeId === 2 ? 'marshans' : 'chipakk'),
      settings: updatedSettings
    }, 'Store settings updated successfully');
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getSettingsHandler,
  getAdminSettingsHandler,
  updateSettingsHandler
};
