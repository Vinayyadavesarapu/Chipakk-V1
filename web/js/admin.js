import { db, auth, storage } from './firebase-config.js';
import { signInWithEmailAndPassword, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { collection, query, orderBy, onSnapshot, doc, getDoc } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { ref, uploadBytesResumable, getDownloadURL, deleteObject } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import { apiClient } from './api.js?v=3.5.0';

// DOM Elements
const loginSection = document.getElementById('login-section');
const adminWorkspace = document.getElementById('admin-workspace');
const loginBtn = document.getElementById('login-btn');
const emailInput = document.getElementById('admin-email');
const passwordInput = document.getElementById('admin-password');
const loginError = document.getElementById('login-error');

// API Base URL
const API_BASE_URL = apiClient.getBaseUrl();

const ADMIN_IMAGE_PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect x='10' y='10' width='44' height='44' rx='9' fill='%23fff' stroke='%23111' stroke-width='3'/%3E%3Cpath d='M54 36 44 54 36 44z' fill='%23ffd400' stroke='%23111' stroke-width='3' stroke-linejoin='round'/%3E%3Cpath d='M33 20 25 34h7l-2 10 9-15h-7z' fill='%23111'/%3E%3C/svg%3E";

function resolveAdminImageUrl(url) {
    if (!url) return '';
    let target = url;
    if (typeof target === 'object' && target !== null) {
        target = target.image_url || target.external_url || target.url || '';
    }
    const cleanUrl = String(target).trim();
    if (!cleanUrl || cleanUrl === '[object Object]') return '';
    if (cleanUrl.startsWith('data:') || cleanUrl.startsWith('blob:')) {
        return cleanUrl;
    }
    const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api\/?$/, '') : 'https://api.chipakk.shop';
    if (cleanUrl.startsWith('http://') || cleanUrl.startsWith('https://')) {
        try {
            const u = new URL(cleanUrl);
            if (/^\/uploads\//i.test(u.pathname) && /^(www\.)?(chipakk\.shop|themarshans\.shop|localhost|127\.0\.0\.1)$/i.test(u.hostname)) {
                return `${apiHost}${u.pathname}${u.search || ''}`;
            }
        } catch (_) {}
        return cleanUrl;
    }
    return cleanUrl.startsWith('/') ? `${apiHost}${cleanUrl}` : `${apiHost}/${cleanUrl}`;
}

// =============================================================================
// CANONICAL STATUS MAPPING ENUMS & HELPERS
// =============================================================================

const CANONICAL_ORDER_STATUSES = [
  "New",
  "Confirmed",
  "Processing",
  "Ready to Ship",
  "Shipped",
  "Out for Delivery",
  "Delivered",
  "Cancelled",
  "Returned",
  "Refunded"
];

const UI_TO_BACKEND_ORDER_STATUS = {
  "New": "NEW",
  "Confirmed": "CONFIRMED",
  "Processing": "PROCESSING",
  "Ready to Ship": "READY_TO_SHIP",
  "Shipped": "SHIPPED",
  "Out for Delivery": "OUT_FOR_DELIVERY",
  "Delivered": "DELIVERED",
  "Cancelled": "CANCELLED",
  "Returned": "RETURNED",
  "Refunded": "REFUNDED"
};

const BACKEND_TO_UI_ORDER_STATUS = {
  "NEW": "New",
  "CONFIRMED": "Confirmed",
  "PROCESSING": "Processing",
  "READY_TO_SHIP": "Ready to Ship",
  "SHIPPED": "Shipped",
  "OUT_FOR_DELIVERY": "Out for Delivery",
  "DELIVERED": "Delivered",
  "CANCELLED": "Cancelled",
  "RETURNED": "Returned",
  "REFUNDED": "Refunded"
};

const PRODUCTION_STAGES = [
  "Not Started",
  "Ready to Print",
  "Printing",
  "Printed",
  "Cutting",
  "Cut",
  "Ready to Pack",
  "Packed"
];

const UI_TO_BACKEND_PROD_STATUS = {
  "Not Started": "NOT_STARTED",
  "Ready to Print": "READY_TO_PRINT",
  "Printing": "PRINTING",
  "Printed": "PRINTED",
  "Cutting": "CUTTING",
  "Cut": "CUT",
  "Ready to Pack": "READY_TO_PACK",
  "Packed": "PACKED"
};

const BACKEND_TO_UI_PROD_STATUS = {
  "NOT_STARTED": "Not Started",
  "READY_TO_PRINT": "Ready to Print",
  "PRINTING": "Printing",
  "PRINTED": "Printed",
  "CUTTING": "Cutting",
  "CUT": "Cut",
  "READY_TO_PACK": "Ready to Pack",
  "PACKED": "Packed"
};

// =============================================================================
// PRESENTATIONAL RATING TIER LOGIC
// =============================================================================

function getRatingTier(rating) {
    const r = Number(rating) || 4.7;
    if (r >= 4.9) return "LEGENDARY";
    if (r >= 4.7) return "RARE";
    if (r >= 4.4) return "EPIC";
    if (r >= 4.0) return "UNCOMMON";
    if (r >= 3.0) return "COMMON";
    return "BASIC";
}
const getRatingTierLabel = getRatingTier;

function formatRatingDisplay(rating) {
    const r = Number(rating) || (typeof siteSettings !== 'undefined' ? siteSettings.default_rating : 4.7) || 4.7;
    const tier = getRatingTier(r);
    return `<span style="color:#f59e0b; font-weight:bold;">★ ${r.toFixed(1)}</span> <span class="status-badge" style="background:#eee; color:#000; font-size:0.65rem; padding:1px 5px; border:1px solid #000;">(${tier})</span>`;
}

// =============================================================================
// SYSTEM STATE VARIABLES (POPULATED VIA HOSTINGER API)
// =============================================================================

let products = [];
let categories = [];
let orders = [];
let productionQueueItems = [];
let customers = [];
let reviews = [];
let teamMembers = [];
let activeSessions = [];
let shippingRules = [];
let events = [];
let coupons = [];
let heroGroups = [];
let promoBanners = [];
let storeSections = [];
let auditLogs = [];
let materials = [];
let editingMaterialId = null;
let chipakkMaterials = [];
let chipakkMovements = [];
let editingChipakkMaterialId = null;
let finishingOptions = [];
let editingFinishingId = null;
let productionJobs = [];
let activeProdJobStage = '';
let customRequests = [];
let activeCustomReqStatus = '';
let customForgeOrders = [];
let activeCfStatus = '';
let activeCfOrderViewing = null;
let dashboardMetrics = null;
let monthlyStats = [];
let heroConfig = null;
let announcementBarConfig = null;
let currentChartFilter = 'all';
let siteSettings = {
    store_name: "CHIPAKK Stickers",
    business_email: "support@chipakk.shop",
    support_phone: "+91 98765 00000",
    business_address: "Cyber City, DLF Phase 2, Gurgaon, Haryana - 122002",
    gst_enabled: true,
    gst_pct: 18,
    currency_symbol: "₹ (INR)",
    order_prefix: "CHP-",
    default_rating: 4.7,
    announcement_text: "⚡ FREE SHIPPING ON ORDERS ABOVE ₹300 | CODE: START10 ⚡",
    announcement_active: true,
    announcement_rolling: true,
    store_status: "OPEN",
    maintenance_active: false,
    maintenance_msg: "CHIPAKK is currently undergoing scheduled maintenance. We will be back shortly.",
    orders_accepting: true,
    orders_paused_msg: "Orders are temporarily paused. Please check back shortly."
};

// Active Trackers & State Variables
let activeOrderTab = "All";
let activeProductionTab = "All";
let editingProductId = null;
let currentEditingProduct = null;
let editingCategoryId = null;
let editingEventId = null;
let editingCouponId = null;
let editingShippingId = null;
let editingHeroSlideId = null;
let editingBannerId = null;
let activeOrderViewing = null;
let activeOrderDetailRequestSeq = 0;
let activeCfDetailRequestSeq = 0;
let activeStoreSwitchSeq = 0;
let tempProdImages = [];
let tempProdOptions = [];
let tempProdVariants = [];
let selectedEvtProductIds = [];
let selectedProductionItemIds = [];

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeAttr(str) {
    return escapeHtml(str);
}

// =============================================================================
// NORMALIZATION HELPERS (API PAYLOAD -> FRONTEND STATE)
// =============================================================================

function normalizeProduct(p) {
    const rawPrice = parseInt(p.price, 10) || 0;
    const priceRupees = p.price_rupees !== undefined ? p.price_rupees : rawPrice;
    const rawComp = p.compare_at_price !== null && p.compare_at_price !== undefined ? (parseInt(p.compare_at_price, 10) || 0) : null;
    const compPriceRupees = p.compare_at_price_rupees !== undefined ? p.compare_at_price_rupees : rawComp;

    const matchedCat = categories.find(c => c && (
        (p.category_id && String(c.id) === String(p.category_id)) ||
        (p.category_slug && (c.slug || '').toLowerCase() === p.category_slug.toLowerCase()) ||
        (p.category_name && (c.name || '').toLowerCase() === p.category_name.toLowerCase())
    ));

    const resolvedCategoryName = p.category_name || (matchedCat?.name) || (typeof p.category === 'string' && p.category !== 'Uncategorized' ? p.category : null) || (categories.find(c => c.id === p.category_id)?.name) || 'Uncategorized';
    const resolvedCategorySlug = p.category_slug || (matchedCat?.slug) || (categories.find(c => c.id === p.category_id)?.slug) || '';

    const explicitGalleryImages = Array.isArray(p.images)
        ? p.images.map(img => typeof img === 'string' ? img : (img.image_url || img.external_url || img.url || '')).filter(Boolean)
        : [];

    let imagesList = [...explicitGalleryImages];
    if (imagesList.length === 0) {
        if (p.lumo_light_image || p.lumo_dark_image) {
            imagesList = [p.lumo_light_image, p.lumo_dark_image].filter(Boolean);
        } else if (p.primary_image_url) {
            imagesList = [p.primary_image_url];
        }
    }

    return {
        ...p,
        id: p.id,
        admin_id: p.admin_product_id || p.sku || `CK-${p.id}`,
        title: p.name || p.title || '',
        name: p.name || p.title || '',
        sku: p.sku || '',
        description: p.description || '',
        short_description: p.short_description || '',
        variant: 'Standard 3x3"',
        price: priceRupees,
        compare_at_price: compPriceRupees,
        category: resolvedCategoryName,
        category_name: resolvedCategoryName,
        category_slug: resolvedCategorySlug,
        category_id: p.category_id || (matchedCat?.id) || null,
        stock: p.stock !== undefined ? p.stock : 0,
        rating: p.average_rating || 4.7,
        review_count: p.review_count || 0,
        rating_tier: p.rating_tier || 'RARE',
        images: imagesList.length > 0 ? imagesList : [ADMIN_IMAGE_PLACEHOLDER],
        gallery_images: explicitGalleryImages,
        tags: Array.isArray(p.tags) ? p.tags : [],
        scheduled_drop_time: p.scheduled_drop_time ? new Date(p.scheduled_drop_time).toISOString().slice(0, 16) : '',
        is_active: p.active === 1 || p.active === true || p.is_active === true,
        is_best_seller: p.is_best_seller === 1 || p.is_best_seller === true,
        featured: p.featured === 1 || p.featured === true,
        view_360_url: p.view_360_url || null,
        lumo_light_image: p.lumo_light_image || null,
        lumo_dark_image: p.lumo_dark_image || null,
        lumo_light_360_url: p.lumo_light_360_url || null,
        lumo_dark_360_url: p.lumo_dark_360_url || null,
        hsn_code: p.hsn_code || '',
        gst_rate: p.gst_rate === null || p.gst_rate === undefined ? '' : p.gst_rate,
        category_hsn_code: p.category_hsn_code || '',
        category_gst_rate: p.category_gst_rate === null || p.category_gst_rate === undefined ? '' : p.category_gst_rate,
        options: Array.isArray(p.options) ? p.options : [],
        variants: Array.isArray(p.variants) ? p.variants : []
    };
}

function normalizeCategory(c) {
    return {
        ...c,
        id: c.id,
        name: c.name,
        slug: c.slug || c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        description: c.description || '',
        image_url: c.image_url || '',
        display_order: c.display_order || c.id,
        product_count: parseInt(c.product_count, 10) || 0,
        active: c.active === 1 || c.active === true
    };
}

function normalizeOrder(o) {
    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const isStore2 = (o.store_id !== undefined && o.store_id !== null) ? (parseInt(o.store_id, 10) === 2) : (activeStoreId === 2);
    const rawTotalPrice = parseInt(o.total_price || o.total || o.total_amount, 10) || 0;
    const totalPriceRupees = o.total_price_rupees !== undefined ? o.total_price_rupees : (isStore2 ? Math.round(rawTotalPrice / 100) : rawTotalPrice);

    const rawAddress = o.shipping_address;
    let parsedAddress = rawAddress;
    if (typeof parsedAddress === 'string') {
        try { parsedAddress = JSON.parse(parsedAddress); } catch (_) {}
    }
    if (typeof parsedAddress === 'string') {
        try { parsedAddress = JSON.parse(parsedAddress); } catch (_) {}
    }

    const recipientName = (parsedAddress && typeof parsedAddress === 'object')
        ? (parsedAddress.name || parsedAddress.recipient_name || '')
        : '';
    const recipientPhone = (parsedAddress && typeof parsedAddress === 'object')
        ? (parsedAddress.phone || parsedAddress.recipient_phone || parsedAddress.mobile || '')
        : '';

    let formattedAddress = '';
    if (parsedAddress && typeof parsedAddress === 'object') {
        const line1 = parsedAddress.address_line1 || parsedAddress.address || '';
        const line2 = parsedAddress.address_line2 || '';
        const street = [line1, line2].filter(Boolean).join(', ');
        const cityStateZip = [
            parsedAddress.city,
            [parsedAddress.state, parsedAddress.pincode || parsedAddress.postal_code || parsedAddress.zip].filter(Boolean).join(' - ')
        ].filter(Boolean).join(', ');
        const country = parsedAddress.country || 'India';
        formattedAddress = [street, cityStateZip, country].filter(Boolean).join(', ');
    } else {
        formattedAddress = o.address || (typeof rawAddress === 'string' ? rawAddress : 'Address not provided');
    }

    const normalizedItems = (o.items || []).map((item, idx) => {
        const rawUnit = parseInt(item.unit_price, 10) || 0;
        const rawItemTotal = parseInt(item.total_price || item.total, 10) || 0;
        const unitRupees = item.unit_price_rupees !== undefined ? item.unit_price_rupees : (isStore2 ? Math.round(rawUnit / 100) : rawUnit);
        const itemTotalRupees = item.total_price_rupees !== undefined ? item.total_price_rupees : (isStore2 ? Math.round(rawItemTotal / 100) : rawItemTotal);
        return {
            item_id: item.id || item.item_id || `item-${o.id}-${idx + 1}`,
            order_item_id: item.id || item.order_item_id,
            admin_id: item.admin_product_id_snapshot || item.admin_id || item.sku || 'CK-001',
            title: item.product_name || item.title || 'Custom Product',
            variant: typeof item.variant_options === 'object' && item.variant_options ? Object.values(item.variant_options).join(' / ') : (item.variant || 'Standard 3x3"'),
            qty: item.quantity || item.qty || 1,
            unit_price: unitRupees,
            unit_price_rupees: unitRupees,
            total: itemTotalRupees,
            total_price_rupees: itemTotalRupees,
            img: item.img || ADMIN_IMAGE_PLACEHOLDER,
            production_status: BACKEND_TO_UI_PROD_STATUS[item.production_status] || item.production_status || 'Ready to Print'
        };
    });

    const statusStr = String(o.fulfillment_status || o.status || 'NEW').toUpperCase();
    const uiStatus = BACKEND_TO_UI_ORDER_STATUS[statusStr] || 'New';

    return {
        ...o,
        id: o.id,
        order_id: o.order_number || o.order_id || `CHP-${o.id}`,
        customer_name: o.customer_name || recipientName || 'Anonymous Customer',
        email: o.customer_email || o.email || (parsedAddress && parsedAddress.email) || '',
        phone: o.customer_phone || o.phone || recipientPhone || '',
        recipient_name: recipientName,
        recipient_phone: recipientPhone,
        shipping_address: parsedAddress,
        address: formattedAddress,
        items: normalizedItems,
        total_price: totalPriceRupees,
        total_price_rupees: totalPriceRupees,
        total_price_paise: totalPriceRupees * 100,
        cod_fee_rupees: o.cod_fee_rupees !== undefined ? o.cod_fee_rupees : (isStore2 ? Math.round((parseInt(o.cod_fee, 10) || 0) / 100) : 0),
        shiprocket_order_id: o.shiprocket_order_id || null,
        shiprocket_shipment_id: o.shiprocket_shipment_id || null,
        awb_code: o.awb_code || o.tracking_no || '',
        courier_name: o.courier_name || o.courier || '',
        shiprocket_status: o.shiprocket_status || null,
        pickup_status: o.pickup_status || null,
        pickup_scheduled_date: o.pickup_scheduled_date || null,
        pickup_token_number: o.pickup_token_number || null,
        label_url: o.label_url || null,
        manifest_url: o.manifest_url || null,
        refund_id: o.refund_id || null,
        refund_amount_rupees: o.refund_amount_rupees !== undefined ? o.refund_amount_rupees : (isStore2 ? Math.round((parseInt(o.refund_amount, 10) || 0) / 100) : (parseInt(o.refund_amount, 10) || 0)),
        refund_status: o.refund_status || null,
        refunded_at: o.refunded_at || null,
        payment_status: String(o.payment_status || 'paid').toLowerCase() === 'paid' ? 'Paid' : (String(o.payment_status).charAt(0).toUpperCase() + String(o.payment_status).slice(1)),
        payment_method: o.payment_method || '',
        gateway_order_id: o.gateway_order_id || '',
        status: uiStatus,
        raw_fulfillment_status: statusStr,
        shipping_status: (statusStr === 'SHIPPED' || statusStr === 'OUT_FOR_DELIVERY' || statusStr === 'DELIVERED') ? 'Shipped' : 'Unshipped',
        courier: o.courier || '',
        tracking_no: o.tracking_no || '',
        ship_date: o.ship_date ? new Date(o.ship_date).toISOString().slice(0, 10) : '',
        ship_notes: o.ship_notes || '',
        created_at: o.created_at || new Date().toISOString(),
        status_history: o.status_history || [{ status: uiStatus, timestamp: o.created_at || new Date().toISOString(), actor: "System" }]
    };
}

function normalizeCustomer(c) {
    const rawSpend = parseInt(c.total_spend !== undefined ? c.total_spend : c.total_spent, 10) || 0;
    const spendRupees = c.total_spend_rupees !== undefined ? c.total_spend_rupees : rawSpend;
    const deliveredCount = parseInt(c.completed_orders !== undefined ? c.completed_orders : c.delivered_orders, 10) || 0;
    return {
        ...c,
        id: c.id,
        name: c.name || (c.email ? c.email.split('@')[0] : 'Customer'),
        email: c.email || '',
        phone: c.phone || '',
        total_orders: c.total_orders || 0,
        completed_orders: deliveredCount,
        delivered_orders: deliveredCount,
        total_spent: spendRupees,
        total_spent_rupees: spendRupees,
        total_spent_paise: spendRupees * 100,
        status: c.loyalty_tier || c.status || calculateCustomerTier(deliveredCount),
        loyalty_tier: c.loyalty_tier || c.status || calculateCustomerTier(deliveredCount),
        last_order: c.last_order || 'N/A',
        address: c.address || ''
    };
}

// =============================================================================
// DERIVED CUSTOMER LOYALTY TIERS & STATS CALCULATOR
// =============================================================================

function calculateCustomerTier(deliveredOrdersCount) {
    const count = Number(deliveredOrdersCount) || 0;
    if (count >= 30) return "ELITE";
    if (count >= 15) return "VIP";
    if (count >= 5) return "REGULAR";
    if (count >= 1) return "CUSTOMER";
    return "NEW";
}

function updateCustomerStatsAndTiers() {
    customers.forEach(c => {
        if (!c.loyalty_tier) {
            c.loyalty_tier = calculateCustomerTier(c.delivered_orders || 0);
            c.status = c.loyalty_tier;
        }
    });
}

function copyToClipboard(text, label) {
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(() => {
            showToast(`${label} copied to clipboard!`);
        }).catch(() => {
            fallbackCopyTextToClipboard(text, label);
        });
    } else {
        fallbackCopyTextToClipboard(text, label);
    }
}

function fallbackCopyTextToClipboard(text, label) {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.left = "-999999px";
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    try {
        document.execCommand('copy');
        showToast(`${label} copied to clipboard!`);
    } catch (err) {
        showToast(`Failed to copy ${label}`, "error");
    }
    document.body.removeChild(textArea);
}

// =============================================================================
// ASYNC API STATE LOADER
// =============================================================================

async function fetchAllAdminProducts(expectedStoreId = null) {
    const storeId = expectedStoreId !== null ? expectedStoreId : (apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1);
    let offset = 0;
    const limit = 500;
    let all = [];
    while (true) {
        const currentStore = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        if (currentStore !== storeId) {
            return []; // Store switched during pagination, abort early
        }
        const res = await apiClient.get('/admin/products', { limit, offset });
        const rawProds = res?.data?.products || res?.products || (Array.isArray(res?.data) ? res.data : []);
        const total = typeof res?.data?.total === 'number' ? res.data.total : (Array.isArray(rawProds) ? rawProds.length : 0);
        if (Array.isArray(rawProds)) {
            all = all.concat(rawProds);
        }
        if (!rawProds || rawProds.length === 0 || all.length >= total || rawProds.length < limit) {
            break;
        }
        offset += rawProds.length;
    }
    return all;
}

let isLocalDevPreviewActive = false;

function isLocalDevHost() {
    if (typeof window === 'undefined' || !window.location) return false;
    const host = String(window.location.hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1';
}

function seedLocalDevPreviewData(storeId) {
    const isMarshans = parseInt(storeId, 10) === 2;
    dashboardMetrics = isMarshans
        ? {
            totalOrders: 148,
            cancelledOrders: 3,
            totalRevenue: 486900,
            monthRevenue: 94350,
            ordersToday: 7,
            awaitingConfirmation: 4,
            readyToPrint: 6,
            inProduction: 5,
            readyToPack: 3
        }
        : {
            totalOrders: 812,
            cancelledOrders: 11,
            totalRevenue: 241500,
            monthRevenue: 38200,
            ordersToday: 24,
            awaitingConfirmation: 9,
            readyToPrint: 18,
            inProduction: 12,
            readyToPack: 8
        };

    monthlyStats = isMarshans
        ? [
            { monthKey: '2026-07', month: 'Jul', year: 2026, label: "Jul '26", revenue: 42000, orders: 14 },
            { monthKey: '2026-08', month: 'Aug', year: 2026, label: "Aug '26", revenue: 58000, orders: 19 },
            { monthKey: '2026-09', month: 'Sep', year: 2026, label: "Sep '26", revenue: 67000, orders: 22 },
            { monthKey: '2026-10', month: 'Oct', year: 2026, label: "Oct '26", revenue: 74000, orders: 24 },
            { monthKey: '2026-11', month: 'Nov', year: 2026, label: "Nov '26", revenue: 81500, orders: 28 },
            { monthKey: '2026-12', month: 'Dec', year: 2026, label: "Dec '26", revenue: 94350, orders: 34 }
        ]
        : [
            { monthKey: '2026-07', month: 'Jul', year: 2026, label: "Jul '26", revenue: 28400, orders: 96 },
            { monthKey: '2026-08', month: 'Aug', year: 2026, label: "Aug '26", revenue: 31200, orders: 110 },
            { monthKey: '2026-09', month: 'Sep', year: 2026, label: "Sep '26", revenue: 34900, orders: 124 },
            { monthKey: '2026-10', month: 'Oct', year: 2026, label: "Oct '26", revenue: 39800, orders: 142 },
            { monthKey: '2026-11', month: 'Nov', year: 2026, label: "Nov '26", revenue: 41200, orders: 148 },
            { monthKey: '2026-12', month: 'Dec', year: 2026, label: "Dec '26", revenue: 38200, orders: 136 }
        ];

    categories = isMarshans
        ? [
            { id: 201, name: 'LUMO Night Lamps', slug: 'lumo', description: 'Ambient 3D printed luminaire editions', experience_type: 'glow', active: true, display_order: 1 },
            { id: 202, name: 'Custom Forge', slug: 'custom-forge', description: 'Personalized brass & onyx statues', experience_type: 'luxury', active: true, display_order: 2 }
        ]
        : [
            { id: 101, name: 'Anime Drops', slug: 'anime', description: 'Die-cut waterproof anime vinyl stickers', experience_type: 'normal', active: true, display_order: 1 },
            { id: 102, name: 'Dev & Tech Pack', slug: 'tech', description: 'Holographic laptop decals & badges', experience_type: 'normal', active: true, display_order: 2 }
        ];

    products = isMarshans
        ? [
            { id: 501, admin_id: 'MRSH-CF-LJ', title: 'Lady Justice Custom Forge', category: 'Custom Forge', category_slug: 'custom-forge', price: 3699, avg_rating: 4.9, is_active: true, featured: true, is_best_seller: true, img: ADMIN_IMAGE_PLACEHOLDER, images: [ADMIN_IMAGE_PLACEHOLDER] },
            { id: 502, admin_id: 'MRSH-LUMO-02', title: 'Crescent LUMO Night Lamp', category: 'LUMO Night Lamps', category_slug: 'lumo', price: 1899, avg_rating: 4.8, is_active: true, featured: false, is_best_seller: true, img: ADMIN_IMAGE_PLACEHOLDER, images: [ADMIN_IMAGE_PLACEHOLDER] }
        ]
        : [
            { id: 301, admin_id: 'CK-ANI-01', title: 'Cyber Mecha Holo Sticker', category: 'Anime Drops', category_slug: 'anime', price: 149, avg_rating: 4.9, is_active: true, featured: true, is_best_seller: true, img: ADMIN_IMAGE_PLACEHOLDER, images: [ADMIN_IMAGE_PLACEHOLDER] },
            { id: 302, admin_id: 'CK-DEV-09', title: 'Terminal Command Die-Cut Pack', category: 'Dev & Tech Pack', category_slug: 'tech', price: 249, avg_rating: 4.7, is_active: true, featured: false, is_best_seller: false, img: ADMIN_IMAGE_PLACEHOLDER, images: [ADMIN_IMAGE_PLACEHOLDER] }
        ];

    orders = isMarshans
        ? [
            {
                id: 901, order_id: 'MRSH-1098', customer_name: 'Priya Nair', email: 'priya@example.com', phone: '+91 9876543210',
                total_price: 2199, subtotal_rupees: 2049, shipping_charge_rupees: 150, discount_total_rupees: 0,
                payment_status: 'Paid', status: 'Processing', shipping_status: 'Pending', created_at: new Date().toISOString(),
                shipping_address: { recipient_name: 'Kabir Nair', recipient_phone: '+91 9811122233', address_line1: '402 Crest Residency', city: 'Bengaluru', state: 'Karnataka', pincode: '560038' },
                items: [{ item_id: 1, admin_id: 'MRSH-LUMO-02', title: 'Crescent LUMO Lamp', variant: 'Warm Glow', qty: 1, unit_price: 1899, production_status: 'Printing', img: ADMIN_IMAGE_PLACEHOLDER }]
            },
            {
                id: 902, order_id: 'MRSH-1097', customer_name: 'Vikram Mehta', email: 'vikram@example.com', phone: '+91 9822011223',
                total_price: 3699, payment_status: 'Paid', status: 'Shipped', shipping_status: 'Shipped', created_at: new Date(Date.now() - 86400000).toISOString(),
                shipping_address: { recipient_name: 'Vikram Mehta', recipient_phone: '+91 9822011223', address_line1: '18 Jubilee Hills', city: 'Hyderabad', state: 'Telangana', pincode: '500033' },
                items: []
            }
        ]
        : [
            {
                id: 401, order_id: 'CHP-2084', customer_name: 'Rohan Kapoor', email: 'rohan@example.com', phone: '+91 9810020030',
                total_price: 448, subtotal_rupees: 398, shipping_charge_rupees: 50, discount_total_rupees: 0,
                payment_status: 'Paid', status: 'Processing', shipping_status: 'Pending', created_at: new Date().toISOString(),
                shipping_address: { recipient_name: 'Rohan Kapoor', recipient_phone: '+91 9810020030', address_line1: '22 Carter Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400050' },
                items: [{ item_id: 11, admin_id: 'CK-ANI-01', title: 'Cyber Mecha Holo Sticker', variant: 'Holographic 3x3"', qty: 2, unit_price: 149, production_status: 'Ready to Print', img: ADMIN_IMAGE_PLACEHOLDER }]
            },
            {
                id: 402, order_id: 'CHP-2083', customer_name: 'Ananya Verma', email: 'ananya@example.com', phone: '+91 9845098450',
                total_price: 299, payment_status: 'Paid', status: 'Shipped', shipping_status: 'Shipped', created_at: new Date(Date.now() - 72000000).toISOString(),
                shipping_address: { recipient_name: 'Ananya Verma', recipient_phone: '+91 9845098450', address_line1: '77 Indiranagar 100ft Rd', city: 'Bengaluru', state: 'Karnataka', pincode: '560038' },
                items: []
            }
        ];

    customForgeOrders = isMarshans
        ? [
            { id: 701, order_number: 'MRSH-CF-2041', customer_name: 'Adv. R. Deshmukh', customer_phone: '+91 9876543210', size_label: '2 Feet', variant_sku: 'MRSH-CF-LJ-2FT', custom_mode_enabled: true, is_dual_person: true, nameplate_material: 'Brass Gold', engraved_name: 'R. Deshmukh', engraved_second_name: 'S. Rao', total_amount_paise: 599900, total_amount_rupees: 5999, payment_status: 'paid', production_status: '3d_printing', created_at: new Date().toISOString() },
            { id: 702, order_number: 'MRSH-CF-2040', customer_name: 'Meera Iyer', customer_phone: '+91 9822011223', size_label: '1.5 Feet', variant_sku: 'MRSH-CF-LJ-1.5FT', custom_mode_enabled: true, is_dual_person: false, nameplate_material: 'Matte Onyx', engraved_name: 'Adv. Meera Iyer', total_amount_paise: 289900, total_amount_rupees: 2899, payment_status: 'paid', production_status: 'ready_to_ship', created_at: new Date(Date.now() - 86400000).toISOString() }
        ]
        : [];

    productionQueueItems = isMarshans ? [] : [
        { id: 11, order_item_id: 11, order_id: 'CHP-2084', order_number: 'CHP-2084', customer_name: 'Rohan Kapoor', customer_phone: '+91 9810020030', admin_id: 'CK-ANI-01', admin_product_id_snapshot: 'CK-ANI-01', product_name: 'Cyber Mecha Holo Sticker', variant_options: { Size: '3x3"', Finish: 'Holographic' }, quantity: 2, production_status: 'Printing', fulfillment_status: 'PROCESSING', created_at: new Date().toISOString() },
        { id: 10, order_item_id: 10, order_id: 'CHP-2082', order_number: 'CHP-2082', customer_name: 'Devansh Joshi', customer_phone: '+91 9820012345', admin_id: 'CK-DEV-09', admin_product_id_snapshot: 'CK-DEV-09', product_name: 'Terminal Command Pack', variant_options: { Size: '4x4"', Finish: 'Matte Vinyl' }, quantity: 1, production_status: 'Cutting', fulfillment_status: 'PROCESSING', created_at: new Date(Date.now() - 4200000).toISOString() }
    ];

    chipakkMaterials = isMarshans ? [] : [
        { id: 1, sku: 'CHP-VNL-GLS', name: 'Glossy Cast Vinyl Roll (24")', type: 'Vinyl', color: 'Clear Gloss', stock: 145, unit: 'meters', safety_stock: 40, reorder_quantity: 100, cost_rupees: '185.00', supplier: 'Avery Dennison', is_active: true, is_low_stock: false },
        { id: 2, sku: 'CHP-LAM-HOL', name: 'Holographic Cold Lamination Film', type: 'Lamination', color: 'Prism', stock: 22, unit: 'meters', safety_stock: 30, reorder_quantity: 60, cost_rupees: '240.00', supplier: '3M Commercial', is_active: true, is_low_stock: true }
    ];

    materials = isMarshans ? [
        { id: 11, name: 'Bambu Matte PLA', material_type: 'PLA', color_name: 'Obsidian Black', color_hex: '#1f2937', stock_quantity: 4200, unit: 'grams', cost_per_unit: 2.2, min_threshold: 1000, active: true },
        { id: 12, name: 'Siraya Fast Resin', material_type: 'Resin', color_name: 'Smoky Grey', color_hex: '#64748b', stock_quantity: 1800, unit: 'ml', cost_per_unit: 4.5, min_threshold: 500, active: true }
    ] : [];

    events = isMarshans ? [] : [
        { id: 1, event_name: 'Weekend Drop Mania', subtitle: '20% OFF Anime & Tech Stickers', discount_type: 'percent', discount_value: 20, start_time: new Date().toISOString(), end_time: new Date(Date.now() + 3 * 86400000).toISOString(), target_product_ids: [301, 302], active: true }
    ];

    if (isMarshans) {
        customForgeProduct = {
            id: 1,
            title: 'Lady Justice Custom Forge',
            variants: [
                { id: 1, size_label: '1 Foot', variant_sku: 'MRSH-CF-LJ-1FT', height_mm: 305, price: 199900, price_rupees: 1999, active: true },
                { id: 2, size_label: '1.5 Feet', variant_sku: 'MRSH-CF-LJ-1.5FT', height_mm: 457, price: 289900, price_rupees: 2899, active: true },
                { id: 3, size_label: '2 Feet', variant_sku: 'MRSH-CF-LJ-2FT', height_mm: 610, price: 369900, price_rupees: 3699, active: true }
            ]
        };
    }

    coupons = [
        { id: 1, code: isMarshans ? 'FORGE10' : 'CHIPAKK15', discount_type: 'percent', discount_amount: isMarshans ? 10 : 15, min_order: isMarshans ? 1999 : 299, active: true }
    ];

    shippingRules = [
        { id: 1, rule_name: isMarshans ? 'Insured 3D Parcel' : 'Standard Surface', min_order: 0, max_order: isMarshans ? 99999 : 299, region: 'India (All States)', fee: isMarshans ? 150 : 50, active: true }
    ];

    teamMembers = [
        { id: 1, name: 'Vinay Yadav', email: 'owner@chipakk.shop', role: 'SUPER ADMIN', active: true }
    ];

    activeSessions = [
        { id: 1, admin_name: 'Vinay Yadav', email: 'owner@chipakk.shop', role: 'SUPER ADMIN', login_time: new Date().toISOString(), last_activity: new Date().toISOString(), status: 'active', expires_at: new Date(Date.now() + 3600000).toISOString() }
    ];

    auditLogs = [
        { created_at: new Date().toISOString(), actor_email: 'owner@chipakk.shop', action: 'dev.preview_session_started', entity_type: 'ui_preview', entity_id: storeId }
    ];
}

async function loadAllAdminData() {
    if (isLocalDevPreviewActive) {
        const previewStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        seedLocalDevPreviewData(previewStoreId);
        updateState();
        return;
    }
    try {
        const [
            prodRes,
            catRes,
            ordRes,
            prodQueueRes,
            custRes,
            evtRes,
            cpnRes,
            shipRes,
            storeRes,
            revRes,
            setRes,
            auditRes,
            teamRes,
            sessionRes,
            dashRes
        ] = await Promise.allSettled([
            fetchAllAdminProducts(),
            apiClient.get('/admin/categories'),
            apiClient.get('/admin/orders'),
            apiClient.get('/admin/production/queue'),
            apiClient.get('/admin/customers'),
            apiClient.get('/admin/events'),
            apiClient.get('/admin/coupons'),
            apiClient.get('/admin/shipping-rules'),
            apiClient.get('/admin/store-builder'),
            apiClient.get('/admin/reviews'),
            apiClient.get('/admin/settings'),
            apiClient.get('/admin/audit-logs'),
            apiClient.get('/admin/team'),
            apiClient.get('/admin/active-sessions'),
            apiClient.get('/admin/dashboard')
        ]);

        // Security Guard: Check if protected admin endpoints rejected with 401/403
        const authRejection = [dashRes, ordRes, custRes, prodQueueRes].find(
            r => r.status === 'rejected' && (r.reason?.status === 401 || r.reason?.status === 403)
        );
        if (authRejection) {
            console.warn("[loadAllAdminData] Protected admin endpoint rejected:", authRejection.reason?.status);
            stopInactivityTracker();
            clearAdminSession();
            if (adminWorkspace) adminWorkspace.style.display = 'none';
            if (loginSection) loginSection.style.display = 'block';
            if (authRejection.reason?.status === 403) {
                await signOut(auth).catch(() => {});
            }
            const msg = authRejection.reason?.status === 403
                ? "Access Denied: Administrative privileges required."
                : "Admin session expired or invalid. Please log in again.";
            if (loginError) loginError.textContent = msg;
            showToast(msg, "error");
            return;
        }

        if (catRes.status === 'fulfilled' && catRes.value) {
            const rawCats = catRes.value.data?.categories || catRes.value.categories || (Array.isArray(catRes.value.data) ? catRes.value.data : []) || (Array.isArray(catRes.value) ? catRes.value : []);
            if (Array.isArray(rawCats)) categories = rawCats.map(normalizeCategory).filter(c => c && (c.name || '').toLowerCase().trim() !== 'best seller' && (c.slug || '').toLowerCase().trim() !== 'best-seller');
        }
        if (prodRes.status === 'fulfilled' && prodRes.value) {
            const rawProds = Array.isArray(prodRes.value) ? prodRes.value : (prodRes.value.data?.products || prodRes.value.products || (Array.isArray(prodRes.value.data) ? prodRes.value.data : []));
            if (Array.isArray(rawProds)) products = rawProds.map(normalizeProduct);
        }
        if (ordRes.status === 'fulfilled' && ordRes.value) {
            const rawOrds = ordRes.value.data?.orders || ordRes.value.orders || (Array.isArray(ordRes.value.data) ? ordRes.value.data : []);
            if (Array.isArray(rawOrds)) orders = rawOrds.map(normalizeOrder);
        }
        if (prodQueueRes.status === 'fulfilled' && prodQueueRes.value) {
            const rawItems = prodQueueRes.value.data?.items || prodQueueRes.value.items || (Array.isArray(prodQueueRes.value.data) ? prodQueueRes.value.data : []);
            if (Array.isArray(rawItems)) productionQueueItems = rawItems;
        }
        if (custRes.status === 'fulfilled' && custRes.value) {
            const rawCusts = custRes.value.data?.customers || custRes.value.customers || (Array.isArray(custRes.value.data) ? custRes.value.data : []);
            if (Array.isArray(rawCusts)) customers = rawCusts.map(normalizeCustomer);
        }
        if (evtRes.status === 'fulfilled' && evtRes.value) {
            const rawEvts = evtRes.value.data?.events || evtRes.value.events || (Array.isArray(evtRes.value.data) ? evtRes.value.data : []);
            if (Array.isArray(rawEvts)) {
                events = rawEvts.map(e => ({
                    ...e,
                    id: e.id,
                    event_name: e.name || e.event_name || '',
                    subtitle: e.subtitle || e.description || '',
                    discount_type: e.discount_type || 'percent',
                    discount_value: e.discount_value || 0,
                    start_time: e.start_time || e.start_date || new Date().toISOString().slice(0, 16),
                    end_time: e.end_time || e.end_date || new Date().toISOString().slice(0, 16),
                    target_product_ids: Array.isArray(e.target_product_ids) ? e.target_product_ids : (Array.isArray(e.product_ids) ? e.product_ids : []),
                    active: e.active === 1 || e.active === true
                }));
            }
        }
        if (cpnRes.status === 'fulfilled' && cpnRes.value) {
            const rawCpns = cpnRes.value.data?.coupons || cpnRes.value.coupons || (Array.isArray(cpnRes.value.data) ? cpnRes.value.data : []);
            if (Array.isArray(rawCpns)) {
                coupons = rawCpns.map(c => ({
                    ...c,
                    id: c.id,
                    code: (c.code || '').toUpperCase(),
                    discount_type: c.discount_type || 'percent',
                    discount_value: c.discount_value || 0,
                    min_spend: c.min_order_value_rupees !== undefined ? c.min_order_value_rupees : (parseInt(c.min_order_value || c.min_spend, 10) || 0),
                    active: c.active === 1 || c.active === true
                }));
            }
        }
        if (shipRes.status === 'fulfilled' && shipRes.value) {
            const rawRules = shipRes.value.data?.rules || shipRes.value.rules || shipRes.value.data?.shipping_rules || (Array.isArray(shipRes.value.data) ? shipRes.value.data : []);
            if (Array.isArray(rawRules)) {
                shippingRules = rawRules.map(s => ({
                    ...s,
                    id: s.id,
                    rule_name: s.name || s.rule_name || '',
                    min_order: s.free_shipping_threshold_rupees !== undefined ? s.free_shipping_threshold_rupees : (parseInt(s.free_shipping_threshold || s.min_order, 10) || 0),
                    max_order: 999999,
                    region: s.region || "India (All States)",
                    fee: s.standard_fee_rupees !== undefined ? s.standard_fee_rupees : (parseInt(s.standard_fee || s.fee, 10) || 0),
                    active: s.is_enabled === 1 || s.is_enabled === true || s.active === true
                }));
            }
        }
        if (storeRes.status === 'fulfilled' && storeRes.value) {
            const storeData = storeRes.value.data || storeRes.value || {};
            if (storeData.hero_config) heroConfig = storeData.hero_config;
            if (storeData.announcement_bar) announcementBarConfig = storeData.announcement_bar;
            if (Array.isArray(storeData.hero_groups)) heroGroups = storeData.hero_groups;
            else if (Array.isArray(storeData.heroGroups)) heroGroups = storeData.heroGroups;
            if (Array.isArray(storeData.promo_banners)) promoBanners = storeData.promo_banners;
            else if (Array.isArray(storeData.promoBanners)) promoBanners = storeData.promoBanners;
            if (Array.isArray(storeData.content_sections)) storeSections = storeData.content_sections;
            else if (Array.isArray(storeData.storeSections)) storeSections = storeData.storeSections;
        }
        if (dashRes && dashRes.status === 'fulfilled' && dashRes.value) {
            const dashData = dashRes.value.data || dashRes.value || {};
            if (dashData.metrics) {
                dashboardMetrics = dashData.metrics;
                if (Array.isArray(dashData.metrics.monthlyStats) && dashData.metrics.monthlyStats.length > 0) {
                    monthlyStats = dashData.metrics.monthlyStats;
                }
            }
        }
        if (revRes.status === 'fulfilled' && revRes.value) {
            const rawRevs = revRes.value.data?.reviews || revRes.value.reviews || (Array.isArray(revRes.value.data) ? revRes.value.data : []);
            if (Array.isArray(rawRevs)) {
                reviews = rawRevs.map(r => ({
                    ...r,
                    id: r.id,
                    admin_id: r.admin_product_id || `CK-${r.product_id}`,
                    product_name: r.product_name || 'Product',
                    customer_name: r.customer_name || 'Customer',
                    rating: r.rating || 5,
                    comment: r.comment || '',
                    date: r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
                    status: String(r.status || 'pending').charAt(0).toUpperCase() + String(r.status || 'pending').slice(1).toLowerCase()
                }));
            }
        }
        if (setRes.status === 'fulfilled' && setRes.value) {
            const settingsData = setRes.value.data?.settings || setRes.value.settings || setRes.value.data;
            if (settingsData && typeof settingsData === 'object') {
                siteSettings = { ...siteSettings, ...settingsData };
            }
        }
        if (auditRes.status === 'fulfilled' && auditRes.value) {
            const rawLogs = auditRes.value.data?.auditLogs || auditRes.value.auditLogs || auditRes.value.data?.logs || (Array.isArray(auditRes.value.data) ? auditRes.value.data : []);
            if (Array.isArray(rawLogs)) {
                auditLogs = rawLogs.map(a => ({
                    timestamp: a.created_at || a.timestamp || new Date().toISOString(),
                    actor: a.actor_email || a.admin_email || a.actor_id || a.actor || 'SYSTEM',
                    action: `${a.action || ''} ${a.entity_type ? '(' + a.entity_type + ' #' + (a.entity_id || '') + ')' : ''}`.trim()
                }));
            }
        }
        if (teamRes && teamRes.status === 'fulfilled' && teamRes.value) {
            const rawTeam = teamRes.value.data?.team || teamRes.value.team || (Array.isArray(teamRes.value.data) ? teamRes.value.data : []);
            if (Array.isArray(rawTeam)) {
                teamMembers = rawTeam;
            }
        }
        if (sessionRes && sessionRes.status === 'fulfilled' && sessionRes.value) {
            const rawSessions = sessionRes.value.data?.sessions || sessionRes.value.sessions || (Array.isArray(sessionRes.value.data) ? sessionRes.value.data : []);
            if (Array.isArray(rawSessions)) {
                activeSessions = rawSessions;
            }
        }

        const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        try {
            await Promise.allSettled([
                refreshMaterialsFromAPI(),
                refreshFinishingFromAPI(),
                refreshProductionJobsFromAPI(),
                refreshCustomRequestsFromAPI(),
                refreshChipakkMaterialsFromAPI(),
                activeStoreId === 2 ? refreshCustomForgeOrdersFromAPI() : Promise.resolve(),
                activeStoreId === 2 ? checkCustomForgeUnreadCount() : Promise.resolve()
            ]);
        } catch (_) {}

        updateState();
    } catch (err) {
        console.error('[loadAllAdminData Error]', err);
        showToast(`Failed to sync data with API: ${err.message}`, 'error');
    }
}

// API Refresh Handlers
let currentProductFetchRequestId = 0;
async function refreshProductsFromAPI() {
    const fetchStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const requestId = ++currentProductFetchRequestId;
    try {
        const rawProds = await fetchAllAdminProducts(fetchStoreId);
        const currentStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        // Strict Race-Condition Guard: Discard if store changed or newer request started
        if (requestId !== currentProductFetchRequestId || currentStoreId !== fetchStoreId) {
            return;
        }
        if (Array.isArray(rawProds)) {
            products = rawProds.map(normalizeProduct);
            renderProductsTable();
            populateCategoryDropdowns();
        }
    } catch (err) {
        const currentStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        if (requestId === currentProductFetchRequestId && currentStoreId === fetchStoreId) {
            console.error('[refreshProductsFromAPI]', err.message);
        }
    }
}

let currentCategoryFetchRequestId = 0;
async function refreshCategoriesFromAPI() {
    const fetchStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const requestId = ++currentCategoryFetchRequestId;
    try {
        const res = await apiClient.get('/admin/categories');
        const currentStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        // Strict Race-Condition Guard: Discard if store changed or newer request started
        if (requestId !== currentCategoryFetchRequestId || currentStoreId !== fetchStoreId) {
            return;
        }
        const raw = res?.data?.categories || res?.categories || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        if (Array.isArray(raw)) {
            categories = raw.map(normalizeCategory).filter(c => c && (c.name || '').toLowerCase().trim() !== 'best seller' && (c.slug || '').toLowerCase().trim() !== 'best-seller');
            // Re-normalize loaded products so category mappings are current
            if (Array.isArray(products) && products.length > 0) {
                products = products.map(normalizeProduct);
            }
            renderCategoriesTable();
            populateCategoryDropdowns();
            renderProductsTable();
        }
    } catch (err) {
        const currentStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        if (requestId === currentCategoryFetchRequestId && currentStoreId === fetchStoreId) {
            console.error('[refreshCategoriesFromAPI]', err.message);
        }
    }
}

async function refreshOrdersFromAPI() {
    try {
        const res = await apiClient.get('/admin/orders');
        const rawOrds = res?.data?.orders || res?.orders || (Array.isArray(res?.data) ? res.data : []);
        if (Array.isArray(rawOrds)) {
            orders = rawOrds.map(normalizeOrder);
            renderOrderStatusTabs();
            renderOrdersTable();
            renderDashboardWidgets();
    if (typeof customForgeProduct !== 'undefined' && customForgeProduct) {
        renderCustomForgePricingTable();
    }
            renderSalesChart();
            if (activeOrderViewing) {
                const freshOrder = orders.find(o => String(o.id) === String(activeOrderViewing.id) || String(o.order_id) === String(activeOrderViewing.order_id));
                if (freshOrder) {
                    activeOrderViewing = freshOrder;
                    renderOrderDetailModalContent(freshOrder);
                }
            }
        }
    } catch (err) {
        console.error('[refreshOrdersFromAPI]', err.message);
    }
}

async function refreshProductionQueueFromAPI() {
    try {
        const res = await apiClient.get('/admin/production/queue');
        const rawItems = res?.data?.items || res?.items || (Array.isArray(res?.data) ? res.data : []);
        if (Array.isArray(rawItems)) {
            productionQueueItems = rawItems;
            renderProductionQueueTabs();
            renderProductionQueueTable();
        }
    } catch (err) {
        console.error('[refreshProductionQueueFromAPI]', err.message);
    }
}

async function refreshCustomersFromAPI() {
    try {
        const res = await apiClient.get('/admin/customers');
        const rawCusts = res?.data?.customers || res?.customers || (Array.isArray(res?.data) ? res.data : []);
        if (Array.isArray(rawCusts)) {
            customers = rawCusts.map(normalizeCustomer);
            renderCustomersTable();
            renderDashboardWidgets();
    if (typeof customForgeProduct !== 'undefined' && customForgeProduct) {
        renderCustomForgePricingTable();
    }
        }
    } catch (err) {
        console.error('[refreshCustomersFromAPI]', err.message);
    }
}

async function refreshEventsFromAPI() {
    try {
        const res = await apiClient.get('/admin/events');
        const rawEvents = res?.data?.events || res?.events || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        if (Array.isArray(rawEvents)) {
            events = rawEvents.map(e => ({
                ...e,
                id: e.id,
                event_name: e.name || e.event_name || '',
                subtitle: e.subtitle || e.description || '',
                discount_type: e.discount_type || 'percent',
                discount_value: e.discount_percent !== undefined ? e.discount_percent : (e.discount_value || 0),
                start_time: e.start_time || e.start_date || new Date().toISOString().slice(0, 16),
                end_time: e.end_time || e.end_date || new Date().toISOString().slice(0, 16),
                target_product_ids: Array.isArray(e.target_products) ? e.target_products : (Array.isArray(e.target_product_ids) ? e.target_product_ids : []),
                active: e.active === 1 || e.active === true || e.is_active === 1 || e.is_active === true
            }));
            renderEventsTable();
        }
    } catch (err) {
        console.error('[refreshEventsFromAPI]', err.message);
    }
}

async function refreshCouponsFromAPI() {
    try {
        const res = await apiClient.get('/admin/coupons');
        const rawCoupons = res?.data?.coupons || res?.coupons || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        if (Array.isArray(rawCoupons)) {
            coupons = rawCoupons.map(c => {
                const isFixed = (c.discount_type || '').toLowerCase() === 'fixed';
                const discountVal = (isFixed && c.discount_value_rupees !== undefined && c.discount_value_rupees !== null)
                    ? c.discount_value_rupees
                    : (c.discount_value || 0);
                const minSpend = (c.min_order_value_rupees !== undefined && c.min_order_value_rupees !== null)
                    ? c.min_order_value_rupees
                    : (parseInt(c.min_order_value || c.min_spend, 10) || 0);
                return {
                    ...c,
                    id: c.id,
                    code: (c.code || '').toUpperCase(),
                    discount_type: c.discount_type || 'percent',
                    discount_value: discountVal,
                    discount_value_rupees: c.discount_value_rupees,
                    min_spend: minSpend,
                    min_order_value_rupees: c.min_order_value_rupees,
                    active: c.active === 1 || c.active === true || c.is_active === 1 || c.is_active === true
                };
            });
            renderCouponsTable();
        }
    } catch (err) {
        console.error('[refreshCouponsFromAPI]', err.message);
    }
}

async function refreshShippingRulesFromAPI() {
    try {
        const res = await apiClient.get('/admin/shipping-rules');
        const rawRules = res?.data?.rules || res?.rules || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        if (Array.isArray(rawRules)) {
            shippingRules = rawRules.map(s => ({
                ...s,
                id: s.id,
                rule_name: s.name || s.rule_name || '',
                min_order: s.free_shipping_threshold_rupees !== undefined ? s.free_shipping_threshold_rupees : (parseInt(s.free_shipping_threshold || s.min_order, 10) || 0),
                max_order: 999999,
                region: s.region || "India (All States)",
                fee: s.standard_fee_rupees !== undefined ? s.standard_fee_rupees : (parseInt(s.standard_fee || s.fee, 10) || 0),
                active: s.is_enabled === 1 || s.is_enabled === true || s.active === true
            }));
            renderShippingRulesTable();
            renderShippingCalculatorPreview();
        }
    } catch (err) {
        console.error('[refreshShippingRulesFromAPI]', err.message);
    }
}

async function refreshStoreBuilderFromAPI() {
    try {
        const res = await apiClient.get('/admin/store-builder');
        const data = res?.data || res || {};
        if (data.hero_config) heroConfig = data.hero_config;
        else if (data.heroConfig) heroConfig = data.heroConfig;
        else heroConfig = null;
        if (data.announcement_bar) announcementBarConfig = data.announcement_bar;
        else if (data.announcementBar) announcementBarConfig = data.announcementBar;
        else announcementBarConfig = null;
        if (Array.isArray(data.heroGroups || data.hero_groups)) heroGroups = data.heroGroups || data.hero_groups;
        if (Array.isArray(data.promoBanners || data.promo_banners)) promoBanners = data.promoBanners || data.promo_banners;
        if (Array.isArray(data.storeSections || data.content_sections)) storeSections = data.storeSections || data.content_sections;
        renderStoreBuilder();
    } catch (err) {
        console.error('[refreshStoreBuilderFromAPI]', err.message);
    }
}

async function refreshReviewsFromAPI() {
    try {
        const res = await apiClient.get('/admin/reviews');
        const rawReviews = res?.data?.reviews || res?.reviews || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        if (Array.isArray(rawReviews)) {
            reviews = rawReviews.map(r => ({
                ...r,
                id: r.id,
                admin_id: r.admin_product_id || `CK-${r.product_id}`,
                product_name: r.product_name || 'Product',
                customer_name: r.customer_name || 'Customer',
                rating: r.rating || 5,
                comment: r.comment || '',
                date: r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
                status: String(r.status || 'pending').charAt(0).toUpperCase() + String(r.status || 'pending').slice(1).toLowerCase()
            }));
            renderReviewsTable();
        }
    } catch (err) {
        console.error('[refreshReviewsFromAPI]', err.message);
    }
}

const STORE_TAX_CONFIG_KEYS = ['custom_sticker_hsn_code', 'custom_sticker_gst_rate', 'trade_name', 'invoice_prefix', 'default_gst_rate', 'gst_pct', 'gst_rate', 'gst_enabled', 'announcement_text', 'announcement_active'];

async function refreshSettingsFromAPI() {
    try {
        const res = await apiClient.get('/admin/settings');
        const rawSettings = res?.data?.settings || res?.settings || res?.data || (typeof res === 'object' ? res : null);
        if (rawSettings && typeof rawSettings === 'object') {
            // Per-store tax configuration must be REPLACED, never merged: a key the active store does not have (for example
            // a custom-sticker HSN saved on another store or in an earlier session) must not survive and be shown / re-saved here.
            for (const k of STORE_TAX_CONFIG_KEYS) delete siteSettings[k];
            siteSettings = { ...siteSettings, ...rawSettings };
            loadSystemSettings();
        }
    } catch (err) {
        console.error('[refreshSettingsFromAPI]', err.message);
    }
}

async function refreshMaterialsFromAPI() {
    try {
        const res = await apiClient.get('/admin/materials');
        const raw = res?.data?.materials || res?.materials || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        materials = Array.isArray(raw) ? raw : [];
        renderMaterialsTable();
        renderInventoryTable();
        populateInventoryMaterialSelect();
    } catch (err) {
        console.error('[refreshMaterialsFromAPI]', err.message);
    }
}

async function refreshFinishingFromAPI() {
    try {
        const res = await apiClient.get('/admin/finishing-options');
        const raw = res?.data?.finishing_options || res?.finishing_options || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        finishingOptions = Array.isArray(raw) ? raw : [];
        renderFinishingTable();
    } catch (err) {
        console.error('[refreshFinishingFromAPI]', err.message);
    }
}

async function refreshProductionJobsFromAPI(stageFilter = '') {
    try {
        const endpoint = stageFilter ? `/admin/production-jobs?stage=${encodeURIComponent(stageFilter)}` : '/admin/production-jobs';
        const res = await apiClient.get(endpoint);
        const raw = res?.data?.jobs || res?.jobs || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        productionJobs = Array.isArray(raw) ? raw : [];
        renderProductionJobsTable();
    } catch (err) {
        console.error('[refreshProductionJobsFromAPI]', err.message);
    }
}

async function refreshCustomRequestsFromAPI(statusFilter = '') {
    try {
        const endpoint = statusFilter ? `/admin/custom-requests?status=${encodeURIComponent(statusFilter)}` : '/admin/custom-requests';
        const res = await apiClient.get(endpoint);
        const raw = res?.data?.requests || res?.requests || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        customRequests = Array.isArray(raw) ? raw : [];
        renderCustomRequestsTable();
    } catch (err) {
        console.error('[refreshCustomRequestsFromAPI]', err.message);
    }
}

function updateCustomForgeNavBadge(count) {
    const badge = document.getElementById('cf-order-nav-badge');
    if (!badge) return;
    const num = parseInt(count, 10) || 0;
    if (num > 0) {
        badge.textContent = String(num);
        badge.style.display = 'inline-block';
    } else {
        badge.textContent = '0';
        badge.style.display = 'none';
    }
}

async function checkCustomForgeUnreadCount() {
    if (apiClient.getActiveStoreId() !== 2 || isLocalDevPreviewActive) {
        updateCustomForgeNavBadge(isLocalDevPreviewActive && apiClient.getActiveStoreId() === 2 ? customForgeOrders.length : 0);
        return;
    }
    try {
        const res = await apiClient.get('/admin/custom-forge/orders/unread-count');
        const data = res?.data || res;
        const count = data?.unread_count || 0;
        updateCustomForgeNavBadge(count);
    } catch (_) {
        // Silently tolerate background check failures
    }
}

async function refreshCustomForgeOrdersFromAPI(statusFilter = activeCfStatus, searchQuery = '') {
    const tbody = document.getElementById('custom-forge-orders-tbody');
    try {
        if (tbody && (!customForgeOrders || customForgeOrders.length === 0)) {
            tbody.innerHTML = '<tr><td colspan="12" style="text-align: center; padding: 20px; color: #666;">Loading Custom Forge orders...</td></tr>';
        }
        const queryParams = [];
        if (statusFilter) queryParams.push(`status=${encodeURIComponent(statusFilter)}`);
        if (searchQuery) queryParams.push(`search=${encodeURIComponent(searchQuery)}`);
        const qs = queryParams.length ? `?${queryParams.join('&')}` : '';
        const res = await apiClient.get(`/admin/custom-forge/orders${qs}`);
        const raw = res?.data?.orders || res?.orders || (Array.isArray(res?.data) ? res.data : []) || (Array.isArray(res) ? res : []);
        customForgeOrders = Array.isArray(raw) ? raw : [];
        renderCustomForgeTable();

        // Acknowledge visible, eligible orders actually loaded and viewed by the administrator
        // Only acknowledge when Custom Forge tab is active, and only acknowledge eligible orders
        // Eligible: payment_status === 'paid' AND production_status === 'order_placed'
        const cfTab = document.getElementById('tab-custom-forge');
        const isTabActive = cfTab && cfTab.style.display !== 'none';

        if (isTabActive) {
            const loadedEligibleOrderIds = customForgeOrders
                .filter(o => (o.payment_status || '').toLowerCase() === 'paid' && (o.production_status || '').toLowerCase() === 'order_placed')
                .map(o => o.id);

            if (loadedEligibleOrderIds.length > 0) {
                try {
                    await apiClient.post('/admin/custom-forge/orders/acknowledge', {
                        order_ids: loadedEligibleOrderIds
                    });
                    await checkCustomForgeUnreadCount();
                } catch (_) {}
            }
        }
    } catch (err) {
        console.error('[refreshCustomForgeOrdersFromAPI]', err.message);
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 20px; color: #dc2626;">
                Failed to load Custom Forge orders: ${escapeHtml(err.message || 'Network error')}.
                <button class="retro-btn" id="btn-retry-cf-orders" style="margin-left: 10px; padding: 2px 8px; font-size: 0.75rem;">RETRY</button>
            </td></tr>`;
            document.getElementById('btn-retry-cf-orders')?.addEventListener('click', () => {
                refreshCustomForgeOrdersFromAPI(statusFilter, searchQuery);
            });
        }
        showToast(`Failed to load Custom Forge orders: ${err.message}`, 'error');
    }
}

// =============================================================================
// CUSTOM FORGE: LADY JUSTICE PRODUCT & VARIANT PRICING (STORE 2)
// =============================================================================
let customForgeProduct = null;

async function refreshCustomForgeProductFromAPI() {
    const tbody = document.getElementById('cf-variants-pricing-tbody');
    try {
        const res = await apiClient.get('/admin/custom-forge/product');
        const data = res?.data || res;
        if (data && Array.isArray(data.variants)) {
            customForgeProduct = data;
            renderCustomForgePricingTable();
        }
    } catch (err) {
        console.error('[refreshCustomForgeProductFromAPI]', err.message);
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="6" style="color: #ef4444; padding: 12px; text-align: center;">Failed to load Lady Justice variants: ${escapeHtml(err.message)} <button type="button" class="retro-btn" onclick="refreshCustomForgeProductFromAPI()" style="margin-left: 8px; padding: 2px 6px;">RETRY</button></td></tr>`;
        }
    }
}

function renderCustomForgePricingTable() {
    const tbody = document.getElementById('cf-variants-pricing-tbody');
    if (!tbody || !customForgeProduct || !Array.isArray(customForgeProduct.variants)) return;

    const referenceWeights = {
        '6 inches': '400 grams',
        '1 foot': '1 kg',
        '1.5 feet': '1.5 kg',
        '1.5 ft': '1.5 kg',
        '1.5ft': '1.5 kg',
        '2 feet': '2 kg'
    };

    tbody.innerHTML = customForgeProduct.variants.map(v => {
        const sizeLabel = v.size_label || '';
        const weightRef = referenceWeights[sizeLabel.toLowerCase()] || '—';
        const priceRupees = v.price_rupees !== undefined ? v.price_rupees : Math.round(Number(v.price || 0) / 100);
        return `
            <tr data-variant-id="${v.id}">
                <td><strong>${escapeHtml(sizeLabel)}</strong></td>
                <td><code>${escapeHtml(v.variant_sku || '')}</code></td>
                <td>${v.height_mm ? v.height_mm + ' mm' : '—'}</td>
                <td><span style="background: #f1f5f9; padding: 2px 6px; border-radius: 3px; font-weight: bold; color: #334155;">${weightRef}</span></td>
                <td>
                    <div style="display: flex; align-items: center; gap: 4px;">
                        <span style="font-weight: bold;">₹</span>
                        <input type="number" id="cf-var-price-${v.id}" class="retro-input cf-variant-price-input" data-variant-id="${v.id}" value="${priceRupees}" min="1" step="1" style="width: 110px; font-weight: 900; font-size: 0.9rem; padding: 4px 6px;">
                    </div>
                </td>
                <td><span class="status-badge ${v.active ? 'status-live' : 'status-inactive'}">${v.active ? 'ACTIVE' : 'INACTIVE'}</span></td>
            </tr>
        `;
    }).join('');
}

async function saveCustomForgePricing() {
    const saveBtn = document.getElementById('cf-save-pricing-btn');
    if (!customForgeProduct || !Array.isArray(customForgeProduct.variants)) {
        showToast("No Lady Justice variants loaded to save.", "error");
        return;
    }

    const updates = [];
    for (const v of customForgeProduct.variants) {
        const input = document.getElementById(`cf-var-price-${v.id}`);
        if (!input) continue;
        const val = Number(input.value);
        if (isNaN(val) || val <= 0) {
            showToast(`Please enter a valid price for ${v.size_label}.`, "error");
            input.focus();
            return;
        }
        updates.push({
            id: v.id,
            variant_sku: v.variant_sku,
            price: Math.round(val * 100) // Convert whole rupees to paise
        });
    }

    if (updates.length === 0) {
        showToast("No price changes detected.", "info");
        return;
    }

    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'SAVING...'; }

    try {
        const res = await apiClient.put('/admin/custom-forge/product/variants', { variants: updates });
        const updated = res?.data || res;
        if (updated && Array.isArray(updated.variants)) {
            customForgeProduct = updated;
            renderCustomForgePricingTable();
        } else {
            await refreshCustomForgeProductFromAPI();
        }
        showToast("Lady Justice variant pricing updated successfully!");
    } catch (err) {
        showToast(`Error saving pricing: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = origText || 'SAVE PRICING'; }
    }
}

function populateCategoryDropdowns() {
    const prodCatSelect = document.getElementById('prod-category');
    const filterCatSelect = document.getElementById('prod-filter-category');
    const evtCatSelect = document.getElementById('evt-filter-cat');

    const currentProdVal = prodCatSelect?.value;
    const currentFilterVal = filterCatSelect?.value;
    const currentEvtVal = evtCatSelect?.value;

    const visibleCategories = Array.isArray(categories)
        ? categories.filter(c => c && (c.name || '').toLowerCase().trim() !== 'best seller' && (c.slug || '').toLowerCase().trim() !== 'best-seller')
        : [];

    const catOptions = visibleCategories.map(c => {
        const catName = c.name || '';
        const catId = c.id !== undefined && c.id !== null ? String(c.id) : '';
        const catSlug = c.slug || '';
        return `<option value="${escapeHtml(catName)}" data-id="${escapeHtml(catId)}" data-slug="${escapeHtml(catSlug)}">${escapeHtml(catName)}</option>`;
    }).join('');

    if (prodCatSelect) {
        prodCatSelect.innerHTML = catOptions ? `<option value="">Select Category</option>${catOptions}` : '<option value="">No categories available</option>';
        if (currentProdVal && Array.from(prodCatSelect.options).some(o => o.value === currentProdVal)) {
            prodCatSelect.value = currentProdVal;
        }
    }
    if (filterCatSelect) {
        filterCatSelect.innerHTML = `<option value="">All Categories</option>${catOptions}`;
        if (currentFilterVal !== undefined && Array.from(filterCatSelect.options).some(o => o.value === currentFilterVal)) {
            filterCatSelect.value = currentFilterVal;
        }
    }
    if (evtCatSelect) {
        evtCatSelect.innerHTML = `<option value="">All Categories</option>${catOptions}`;
        if (currentEvtVal !== undefined && Array.from(evtCatSelect.options).some(o => o.value === currentEvtVal)) {
            evtCatSelect.value = currentEvtVal;
        }
    }
}

function updateState() {
    updateCustomerStatsAndTiers();
    saveState();
    renderDashboardWidgets();
    if (typeof customForgeProduct !== 'undefined' && customForgeProduct) {
        renderCustomForgePricingTable();
    }
    renderSalesChart();
    renderProductsTable();
    renderCustomForgeTable();
    renderCategoriesTable();
    renderMaterialsTable();
    renderInventoryTable();
    renderFinishingTable();
    renderProductionJobsTable();
    renderCustomRequestsTable();
    renderProductionQueueTabs();
    renderProductionQueueTable();
    renderReviewsTable();
    renderOrderStatusTabs();
    renderOrdersTable();
    renderCustomersTable();
    renderEventsTable();
    renderCouponsTable();
    renderStoreBuilder();
    renderShippingRulesTable();
    renderShippingCalculatorPreview();
    renderTeamMembersTable();
    renderActiveSessionsTable();
    renderAuditLogs();
    renderChipakkMaterialsTable();
    populateCategoryDropdowns();

    if (activeOrderViewing) {
        const freshOrder = orders.find(o => String(o.id) === String(activeOrderViewing.id) || String(o.order_id) === String(activeOrderViewing.order_id));
        if (freshOrder) {
            activeOrderViewing = freshOrder;
            renderOrderDetailModalContent(freshOrder);
        }
    }
}

function saveState() {
    // Retain UI preferences in localStorage
    localStorage.setItem('site_settings_cache', JSON.stringify(siteSettings));
}

// =============================================================================
/**
 * Persistent client-side admin session ID management for multi-device/session control
 */
const STORAGE_SESSION_ID_KEY = 'chipakk_admin_session_id';

function getAdminSessionId() {
    try {
        return localStorage.getItem(STORAGE_SESSION_ID_KEY) || null;
    } catch (_) {
        return null;
    }
}

function setAdminSessionId(id) {
    try {
        if (id) {
            localStorage.setItem(STORAGE_SESSION_ID_KEY, id);
        }
    } catch (_) {}
}

function createNewAdminSessionId() {
    let randHex = '';
    if (typeof window !== 'undefined' && window.crypto && window.crypto.getRandomValues) {
        const bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        randHex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    } else {
        randHex = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
    }
    const sid = `sess_${randHex}_${Date.now()}`;
    setAdminSessionId(sid);
    return sid;
}

function clearAdminSession() {
    try {
        localStorage.removeItem(STORAGE_SESSION_ID_KEY);
        localStorage.removeItem(STORAGE_ACTIVITY_KEY);
    } catch (_) {}
}

function getOrCreateAdminSessionId() {
    let sid = getAdminSessionId();
    if (!sid) {
        sid = createNewAdminSessionId();
    }
    return sid;
}

// INACTIVITY AUTO-LOGOUT TRACKER (60 MINUTES PERSISTED)
// =============================================================================
const INACTIVITY_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes
const INACTIVITY_CHECK_INTERVAL_MS = 10000; // Check every 10 seconds
const ACTIVITY_THROTTLE_MS = 15000; // 15 seconds throttle to avoid excessive storage writes
const STORAGE_ACTIVITY_KEY = 'chipakk_admin_last_activity';

let inactivityTimer = null;
let lastThrottledActivityAt = 0;
let isTrackerActive = false;

function recordAdminActivity(force = false) {
    const now = Date.now();
    if (force || (now - lastThrottledActivityAt >= ACTIVITY_THROTTLE_MS)) {
        lastThrottledActivityAt = now;
        try {
            localStorage.setItem(STORAGE_ACTIVITY_KEY, String(now));
        } catch (e) {}
    }
}

function handleUserActivity() {
    recordAdminActivity(false);
}

function handleApiActivity() {
    // API / background network activity is NOT genuine user interaction.
    // Intentionally no-op to prevent background API polling from extending the 60-minute inactivity timer.
}

async function checkInactivityState() {
    if (!auth || !auth.currentUser) return;
    const stored = localStorage.getItem(STORAGE_ACTIVITY_KEY);
    const lastActivity = stored ? parseInt(stored, 10) : lastThrottledActivityAt;
    const elapsed = Date.now() - (lastActivity || Date.now());

    if (elapsed >= INACTIVITY_TIMEOUT_MS) {
        console.warn(`[Inactivity Tracker] Session expired after ${Math.round(elapsed / 1000)}s of inactivity.`);
        const sessionId = getAdminSessionId();
        stopInactivityTracker();
        clearAdminSession();
        if (sessionId) {
            try {
                await apiClient.post('/admin/auth/logout-event', { session_id: sessionId, reason: 'inactivity_timeout' });
            } catch (e) {}
        }
        try {
            await signOut(auth);
        } catch (_) {}
        showToast("SESSION EXPIRED (1-HOUR INACTIVITY) — PLEASE LOG IN AGAIN", "error");
        if (loginError) loginError.textContent = "Admin session expired due to inactivity. Please log in again.";
        if (loginSection) loginSection.style.display = 'block';
        if (adminWorkspace) adminWorkspace.style.display = 'none';
    }
}

function startInactivityTracker() {
    if (isTrackerActive) return;
    isTrackerActive = true;
    recordAdminActivity(true);

    const userEvents = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'click'];
    userEvents.forEach(evt => window.addEventListener(evt, handleUserActivity, { passive: true }));

    window.addEventListener('visibilitychange', () => {
        if (!document.hidden) checkInactivityState();
    });
    window.addEventListener('focus', checkInactivityState);

    // Cross-tab synchronization
    window.addEventListener('storage', (e) => {
        if (e.key === STORAGE_ACTIVITY_KEY) {
            if (!e.newValue) {
                // Logged out in another tab
                stopInactivityTracker();
                signOut(auth).catch(() => {});
                if (loginSection) loginSection.style.display = 'flex';
                if (adminWorkspace) adminWorkspace.style.display = 'none';
            } else {
                checkInactivityState();
            }
        }
    });

    if (inactivityTimer) clearInterval(inactivityTimer);
    inactivityTimer = setInterval(checkInactivityState, INACTIVITY_CHECK_INTERVAL_MS);
    console.log("[Inactivity Tracker] Started (60 min timeout with cross-tab sync)");
}

function stopInactivityTracker() {
    if (!isTrackerActive && !inactivityTimer) return;
    isTrackerActive = false;
    if (inactivityTimer) {
        clearInterval(inactivityTimer);
        inactivityTimer = null;
    }

    const userEvents = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'click'];
    userEvents.forEach(evt => window.removeEventListener(evt, handleUserActivity));

    window.removeEventListener('focus', checkInactivityState);
    console.log("[Inactivity Tracker] Stopped");
}

// Dev test helper for quick simulation of inactivity timeout
window.__simulateInactivityTimeout__ = function() {
    console.warn("[Dev Helper] Simulating 60-minute inactivity timeout...");
    localStorage.setItem(STORAGE_ACTIVITY_KEY, String(Date.now() - (INACTIVITY_TIMEOUT_MS + 5000)));
    checkInactivityState();
};

// =============================================================================
// INITIALIZER & NAVIGATION CONTROLLER
// =============================================================================

let isDashboardInitialized = false;
let isLoggingIn = false;

document.addEventListener('DOMContentLoaded', () => {
    const initialStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    applyAdminStoreTheme(initialStoreId);

    // Auth Listener
    onAuthStateChanged(auth, async (user) => {
        if (user) {
            if (isLocalDevPreviewActive || isLoggingIn) {
                // If login flow or dev preview is active, avoid overriding UI state
                return;
            }
            const existingSessionId = getAdminSessionId();

            // If there is no existing admin session ID in localStorage, this is a customer or
            // an admin who hasn't completed administrative login on this terminal.
            if (!existingSessionId) {
                console.log("[Auth State] User detected in Firebase but no active admin session:", user.email);
                stopInactivityTracker();
                if (adminWorkspace) adminWorkspace.style.display = 'none';
                if (loginSection) loginSection.style.display = 'block';
                if (emailInput && !emailInput.value) emailInput.value = user.email || '';
                return;
            }

            // An admin session token exists: check offline inactivity first
            const storedActivity = localStorage.getItem(STORAGE_ACTIVITY_KEY);
            if (storedActivity) {
                const elapsed = Date.now() - parseInt(storedActivity, 10);
                if (elapsed >= INACTIVITY_TIMEOUT_MS) {
                    console.warn("[Auth State] Admin session expired during offline period (>1 hour).");
                    clearAdminSession();
                    try {
                        await apiClient.post('/admin/auth/logout-event', { session_id: existingSessionId, reason: 'inactivity_timeout' });
                    } catch (_) {}
                    stopInactivityTracker();
                    try {
                        await signOut(auth);
                    } catch (_) {}
                    if (loginSection) loginSection.style.display = 'block';
                    if (adminWorkspace) adminWorkspace.style.display = 'none';
                    if (loginError) loginError.textContent = "Admin session expired due to inactivity. Please log in again.";
                    showToast("SESSION EXPIRED (1-HOUR INACTIVITY) — PLEASE LOG IN AGAIN", "error");
                    return;
                }
            }

            // Server-side verification of administrator authorization and active session
            try {
                const verifyRes = await apiClient.get('/admin/auth/verify');
                if (!verifyRes || !verifyRes.success) {
                    throw new Error("Admin verification failed.");
                }

                console.log("[Auth State] Admin session verified:", user.email, "Session ID:", existingSessionId);
                if (loginError) loginError.textContent = '';
                if (loginSection) loginSection.style.display = 'none';
                if (adminWorkspace) adminWorkspace.style.display = 'flex';
                startInactivityTracker();
                try {
                    initDashboard();
                    await loadAllAdminData();
                } catch (initErr) {
                    console.error("[Dashboard Initialization Error]", initErr);
                    showToast(`Dashboard initialization warning: ${initErr.message}`, "warning");
                }
            } catch (err) {
                console.warn("[Auth State] Admin verification rejected:", err.message, "status:", err.status);
                stopInactivityTracker();
                if (adminWorkspace) adminWorkspace.style.display = 'none';
                if (loginSection) loginSection.style.display = 'block';

                const detailMessage = err?.data?.error?.message || err?.data?.message || err?.message || '';

                if (err.status === 403) {
                    // Definitively rejected as non-admin: clear custom session and sign out Firebase
                    clearAdminSession();
                    await signOut(auth).catch(() => {});
                    const msg = `Access Denied: Account (${user.email}) does not have administrative privileges.`;
                    if (loginError) loginError.textContent = msg;
                    showToast(msg, "error");
                } else if (err.status === 401) {
                    // Session expired or invalid
                    clearAdminSession();
                    const msg = "Admin session invalid or expired. Please authenticate as administrator.";
                    if (loginError) loginError.textContent = msg;
                    showToast(msg, "warning");
                } else if (err.status === 404) {
                    clearAdminSession();
                    const msg = `Admin verification endpoint not found (HTTP 404): ${detailMessage}`;
                    if (loginError) loginError.textContent = msg;
                    showToast(msg, "error");
                } else if (err instanceof ReferenceError || err instanceof SyntaxError) {
                    // Client-side JavaScript execution error - do NOT misclassify as network/server error
                    const msg = `Application error (${err.name}): ${err.message}`;
                    if (loginError) loginError.textContent = msg;
                    showToast(msg, "error");
                } else {
                    // Transient network or server failure (e.g. 5xx, offline, timeout)
                    // Do not wipe admin session or sign out Firebase for temporary connectivity issues
                    const serverMsg = detailMessage ? ` (${detailMessage})` : '';
                    const msg = `Temporary verification failure: Unable to reach verification server${serverMsg}. Please check your network and retry.`;
                    if (loginError) loginError.textContent = msg;
                    showToast(msg, "warning");
                }
            }
        } else {
            if (isLocalDevPreviewActive) {
                return;
            }
            console.log("[Auth State] No active user.");
            stopInactivityTracker();
            clearAdminSession();
            if (loginSection) loginSection.style.display = 'block';
            if (adminWorkspace) adminWorkspace.style.display = 'none';
        }
    });

    if (loginBtn) {
        loginBtn.addEventListener('click', async () => {
            const email = emailInput?.value.trim();
            const password = passwordInput?.value;
            if (!email || !password) {
                showToast("Please enter both email and password!", "error");
                return;
            }

            isLoggingIn = true;
            loginBtn.disabled = true;
            loginBtn.textContent = "VERIFYING...";
            if (loginError) loginError.textContent = '';

            try {
                // 1. Authenticate with Firebase credentials
                await signInWithEmailAndPassword(auth, email, password);
                if (auth && auth.currentUser && typeof auth.currentUser.getIdToken === 'function') {
                    await auth.currentUser.getIdToken(true);
                }

                // 2. Generate a fresh, unique session ID or reuse pending session ID from retry
                const sessionId = getAdminSessionId() || createNewAdminSessionId();

                // 3. Register the admin session on the backend (enforces requireAdmin role check)
                const loginRes = await apiClient.post('/admin/auth/login-event', { session_id: sessionId });
                if (!loginRes || !loginRes.success || (loginRes.data && !loginRes.data.logged)) {
                    throw new Error("Admin session registration failed.");
                }

                // 4. Read & persist the server-returned session ID (handles server-assigned replacement on collision)
                const confirmedSessionId = loginRes.data?.session_id || loginRes.session_id || sessionId;
                setAdminSessionId(confirmedSessionId);

                // 5. Verify admin status & session validity
                const verifyRes = await apiClient.get('/admin/auth/verify');
                if (!verifyRes || !verifyRes.success) {
                    throw new Error("Admin session validation failed.");
                }

                recordAdminActivity(true);
                showToast("Admin authenticated successfully!");

                // 6. Reveal workspace and initialize
                if (loginSection) loginSection.style.display = 'none';
                if (adminWorkspace) adminWorkspace.style.display = 'flex';
                startInactivityTracker();
                try {
                    initDashboard();
                    await loadAllAdminData();
                } catch (initErr) {
                    console.error("[Dashboard Initialization Error]", initErr);
                    showToast(`Dashboard initialization warning: ${initErr.message}`, "warning");
                }
            } catch (err) {
                console.error("[Login Error]", err);
                stopInactivityTracker();
                if (adminWorkspace) adminWorkspace.style.display = 'none';
                if (loginSection) loginSection.style.display = 'block';

                const detailMessage = err?.data?.error?.message || err?.data?.message || err?.message || '';

                let errorMsg = "Authentication failed.";
                if (err.status === 403) {
                    // Definitively rejected as non-admin: clear custom session and sign out Firebase
                    clearAdminSession();
                    await signOut(auth).catch(() => {});
                    errorMsg = "Access Denied: This account does not have administrative privileges.";
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "error");
                } else if (err.code === 'auth/invalid-credential' || err.code === 'auth/wrong-password' || err.code === 'auth/user-not-found') {
                    clearAdminSession();
                    errorMsg = "Invalid email or password.";
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "error");
                } else if (err.code === 'auth/too-many-requests') {
                    errorMsg = "Too many failed login attempts. Please wait a moment and try again.";
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "error");
                } else if (err.status === 401) {
                    clearAdminSession();
                    errorMsg = "Admin session invalid or expired. Please log in again.";
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "warning");
                } else if (err.status === 404) {
                    errorMsg = `Admin endpoint not found (HTTP 404): ${detailMessage || 'The requested verification route does not exist.'}`;
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "error");
                } else if (err instanceof ReferenceError || err instanceof SyntaxError) {
                    errorMsg = `Application error (${err.name}): ${err.message}. Please reload the terminal.`;
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "error");
                } else if (err.status === 504 || (err.message && err.message.includes('timeout'))) {
                    errorMsg = "Request timed out. Please check your internet connection and retry.";
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "warning");
                } else if (err.name === 'TypeError' && err.message && err.message.includes('fetch')) {
                    errorMsg = "Temporary verification failure: Server or network error. Unable to reach API server. Please check your connection and retry.";
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "warning");
                } else if ((err.status && err.status >= 500) || (!err.status && !err.code)) {
                    // Transient network or server failure during verification/login-event
                    const suffix = detailMessage ? ` (${detailMessage})` : '';
                    errorMsg = (err.message && err.message.includes('timeout'))
                        ? "Request timed out. Please check your internet connection and retry."
                        : `Temporary verification failure: Server or network error${suffix}. Please check your connection and retry.`;
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "warning");
                } else {
                    clearAdminSession();
                    errorMsg = detailMessage || err.message || "Authentication failed.";
                    if (loginError) loginError.textContent = errorMsg;
                    showToast(errorMsg, "error");
                }
            } finally {
                isLoggingIn = false;
                loginBtn.disabled = false;
                loginBtn.textContent = "ACCESS TERMINAL";
            }
        });
    }

    const logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', async () => {
            try {
                const sessionId = getAdminSessionId();
                stopInactivityTracker();
                clearAdminSession();
                if (sessionId) {
                    await apiClient.post('/admin/auth/logout-event', { session_id: sessionId, reason: 'user_action' }).catch(() => {});
                }
                await signOut(auth);
                showToast("Signed out of Admin Workspace.");
                if (loginSection) loginSection.style.display = 'block';
                if (adminWorkspace) adminWorkspace.style.display = 'none';
            } catch (err) {
                console.error("[Sign Out Error]", err);
            }
        });
    }

    // Enter-key shortcut on login fields for accessibility & smooth credential submit
    [emailInput, passwordInput].forEach((inp) => {
        if (inp) {
            inp.addEventListener('keydown', (evt) => {
                if (evt.key === 'Enter' && loginBtn && !loginBtn.disabled) {
                    evt.preventDefault();
                    loginBtn.click();
                }
            });
        }
    });

    // Safe development-only localhost UI preview mode (NEVER enabled on production origins)
    const devPreviewBox = document.getElementById('dev-preview-login-box');
    const enterDevPreviewBtn = document.getElementById('enter-dev-preview-btn');
    const exitDevPreviewBtn = document.getElementById('exit-dev-preview-btn');
    const devPreviewBanner = document.getElementById('dev-preview-banner');

    function enterLocalDevPreviewMode() {
        if (!isLocalDevHost()) return;
        isLocalDevPreviewActive = true;
        if (loginError) loginError.textContent = '';
        if (loginSection) loginSection.style.display = 'none';
        if (adminWorkspace) adminWorkspace.style.display = 'flex';
        if (devPreviewBanner) devPreviewBanner.style.display = 'flex';
        const previewStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        seedLocalDevPreviewData(previewStoreId);
        initDashboard();
        updateState();
        showToast('Opened Local UI Preview Mode (dev-only sample data).');
    }

    function exitLocalDevPreviewMode() {
        isLocalDevPreviewActive = false;
        if (devPreviewBanner) devPreviewBanner.style.display = 'none';
        if (adminWorkspace) adminWorkspace.style.display = 'none';
        if (loginSection) loginSection.style.display = 'block';
    }

    if (isLocalDevHost()) {
        if (devPreviewBox) devPreviewBox.style.display = 'block';
        if (enterDevPreviewBtn) {
            enterDevPreviewBtn.addEventListener('click', enterLocalDevPreviewMode);
        }
        if (exitDevPreviewBtn) {
            exitDevPreviewBtn.addEventListener('click', exitLocalDevPreviewMode);
        }
        try {
            const params = new URLSearchParams(window.location.search);
            const reqStore = params.get('store');
            if (reqStore === '2' || reqStore === 'marshans') {
                apiClient.setActiveStoreId(2);
                applyAdminStoreTheme(2);
            } else if (reqStore === '1' || reqStore === 'chipakk') {
                apiClient.setActiveStoreId(1);
                applyAdminStoreTheme(1);
            }
            if (params.get('dev_preview') === '1') {
                enterLocalDevPreviewMode();
            }
        } catch (_) {}
    }
});

function initDashboard() {
    if (!isDashboardInitialized) {
        setupNavigation();
        setupEventListeners();
        isDashboardInitialized = true;
    }
    // Execution Order:
    // 1. API/store initialization
    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    // 2. Store switcher initialization & 3. Custom Forge sidebar visibility
    updateStoreSwitcherUI(activeStoreId, { switchTab: false });
    // 4. restoreInitialTab()
    restoreInitialTab();
    // 5. Initial dashboard state sync + logistics workspace hydration
    updateState();
    refreshLogisticsWorkspaceFromAPI();
}

const MARSHANS_ONLY_TABS = ['tab-custom-forge', 'tab-materials', 'tab-inventory', 'tab-finishing', 'tab-production-jobs', 'tab-custom-requests'];
const CHIPAKK_ONLY_TABS = ['tab-production', 'tab-chipakk-inventory', 'tab-events', 'tab-team', 'tab-settings', 'tab-logs'];

function isTabAllowedForStore(tabId, storeId) {
    if (storeId === 1 && MARSHANS_ONLY_TABS.includes(tabId)) return false;
    if (storeId === 2 && CHIPAKK_ONLY_TABS.includes(tabId)) return false;
    return true;
}

function switchAdminTab(targetSecId, options = {}) {
    if (!targetSecId) return;
    const storeId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    let finalTabId = targetSecId;
    if (!isTabAllowedForStore(finalTabId, storeId)) {
        finalTabId = 'tab-dashboard';
    }

    const navItems = document.querySelectorAll('.admin-nav-item');
    const sections = document.querySelectorAll('.tab-content, .admin-section');

    navItems.forEach(item => {
        const itemTabId = item.getAttribute('data-tab') || item.getAttribute('data-section');
        if (itemTabId === finalTabId) {
            item.classList.add('active');
        } else {
            item.classList.remove('active');
        }
    });

    sections.forEach(sec => {
        sec.style.display = sec.id === finalTabId ? 'block' : 'none';
    });

    try {
        localStorage.setItem('admin_active_tab', finalTabId);
    } catch (_) {}

    if (options.updateHash !== false) {
        try {
            if (window.location.hash !== `#${finalTabId}`) {
                history.replaceState(null, '', `#${finalTabId}`);
            }
        } catch (_) {}
    }

    // Close mobile sidebar drawer if open
    const sidebar = document.querySelector('.admin-sidebar');
    const backdrop = document.getElementById('admin-sidebar-backdrop');
    if (sidebar && sidebar.classList.contains('open')) {
        sidebar.classList.remove('open');
        if (backdrop) backdrop.style.display = 'none';
    }

    if (isLocalDevPreviewActive) {
        if (finalTabId === 'tab-dashboard') {
            renderSalesChart();
        }
        if (options.scrollToTop !== false) {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        return;
    }

    if (finalTabId === 'tab-logs' || finalTabId === 'tab-audit') {
        refreshAuditLogsFromAPI();
        refreshActiveSessionsFromAPI();
    } else if (finalTabId === 'tab-team') {
        refreshTeamFromAPI();
        refreshActiveSessionsFromAPI();
    } else if (finalTabId === 'tab-dashboard') {
        renderSalesChart();
        refreshActiveSessionsFromAPI();
    } else if (finalTabId === 'tab-homepage' || finalTabId === 'tab-store-builder') {
        renderStoreBuilder();
    } else if (finalTabId === 'tab-settings') {
        refreshAuditLogsFromAPI();
    } else if (finalTabId === 'tab-chipakk-inventory') {
        refreshChipakkMaterialsFromAPI();
    } else if (finalTabId === 'tab-custom-forge') {
        refreshCustomForgeOrdersFromAPI();
        refreshCustomForgeProductFromAPI().catch(err => console.error('[switchAdminTab tab-custom-forge product]', err));
    } else if (finalTabId === 'tab-orders') {
        refreshOrdersFromAPI();
    } else if (finalTabId === 'tab-shipping') {
        refreshLogisticsWorkspaceFromAPI();
    } else if (finalTabId === 'tab-products') {
        refreshProductsFromAPI().catch(err => console.error('[switchAdminTab tab-products]', err));
    } else if (finalTabId === 'tab-categories') {
        refreshCategoriesFromAPI().catch(err => console.error('[switchAdminTab tab-categories]', err));
    }

    if (options.scrollToTop !== false) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }
}

function restoreInitialTab() {
    const storeId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    let initialTab = null;
    const hash = window.location.hash.replace(/^#/, '');
    if (hash && document.getElementById(hash)) {
        initialTab = hash;
    } else {
        try {
            initialTab = localStorage.getItem('admin_active_tab');
        } catch (_) {}
    }

    if (!initialTab || !document.getElementById(initialTab) || !isTabAllowedForStore(initialTab, storeId)) {
        initialTab = 'tab-dashboard';
    }

    switchAdminTab(initialTab, { updateHash: true, scrollToTop: false });
}

// =========================================================================
// MULTI-STORE CONTEXT SWITCHER HANDLERS
// =========================================================================

function applyAdminStoreTheme(storeId) {
    const isMarshans = parseInt(storeId, 10) === 2;
    if (typeof document !== 'undefined' && document.body) {
        document.body.classList.add('admin-clay-ui');
        document.body.classList.toggle('marshans-clay-theme', isMarshans);
        document.body.classList.toggle('chipakk-clay-theme', !isMarshans);
        document.body.dataset.adminTheme = isMarshans ? 'marshans-clay' : 'chipakk-clay';
    }

    const loginHeading = document.getElementById('login-brand-heading');
    const loginSubtitle = document.getElementById('login-brand-subtitle');
    const sidebarTitle = document.getElementById('admin-sidebar-brand-title');
    const sidebarSub = document.getElementById('admin-sidebar-brand-sub');
    const mobileTitle = document.getElementById('admin-mobile-brand-title');
    const dashHeading = document.getElementById('dash-main-heading');
    const dashSubheading = document.getElementById('dash-main-subheading');
    const dashChartSub = document.getElementById('dash-chart-subheading');
    const toastTitle = document.getElementById('toast-brand-title');

    if (isMarshans) {
        if (typeof document !== 'undefined') document.title = 'Admin Workspace | THE MARSHANS Control Panel';
        if (loginHeading) loginHeading.textContent = 'THE MARSHANS';
        if (loginSubtitle) loginSubtitle.textContent = '3D & Custom Forge Admin';
        if (sidebarTitle) sidebarTitle.textContent = 'THE MARSHANS';
        if (sidebarSub) sidebarSub.textContent = '3D & CUSTOM FORGE OS';
        if (mobileTitle) mobileTitle.textContent = 'THE MARSHANS';
        if (dashHeading) dashHeading.textContent = 'THE MARSHANS Operations Dashboard';
        if (dashSubheading) dashSubheading.textContent = 'Real-time metrics for 3D manufacturing, Custom Forge orders, revenue & catalog';
        if (dashChartSub) dashChartSub.textContent = 'Monthly verified revenue vs 3D print & Custom Forge order volume';
        if (toastTitle) toastTitle.textContent = 'MARSHANS.OS';
    } else {
        if (typeof document !== 'undefined') document.title = 'Admin Workspace | CHIPAKK Control Panel';
        if (loginHeading) loginHeading.textContent = 'CHIPAKK';
        if (loginSubtitle) loginSubtitle.textContent = 'Sticker Studio Admin';
        if (sidebarTitle) sidebarTitle.textContent = 'CHIPAKK STUDIO';
        if (sidebarSub) sidebarSub.textContent = 'PRINT-ON-DEMAND CONSOLE';
        if (mobileTitle) mobileTitle.textContent = 'CHIPAKK STUDIO';
        if (dashHeading) dashHeading.textContent = 'CHIPAKK Operations Dashboard';
        if (dashSubheading) dashSubheading.textContent = 'Real-time metrics for sticker manufacturing queue, orders, revenue & active drops';
        if (dashChartSub) dashChartSub.textContent = 'Monthly verified revenue vs sticker order production volume';
        if (toastTitle) toastTitle.textContent = 'CHIPAKK.STUDIO';
    }
}

function updateStoreSwitcherUI(storeId, options = {}) {
    applyAdminStoreTheme(storeId);
    const switchTab = options.switchTab !== false;
    const btnChipakk = document.getElementById('switch-store-chipakk');
    const btnMarshans = document.getElementById('switch-store-marshans');
    const badge = document.getElementById('active-store-badge');
    const domain = document.getElementById('active-store-domain');
    const shipStoreLabel = document.getElementById('shipping-store-label');

    // Dynamic element labels & headings
    const navProdLabel = document.getElementById('nav-products-label');
    const prodTabHeading = document.getElementById('products-tab-heading');
    const prodTabSubheading = document.getElementById('products-tab-subheading');
    const newProdBtn = document.getElementById('new-prod-btn');
    const prodFormBadge = document.getElementById('prod-form-header-badge');
    const prodFormTitle = document.getElementById('prod-form-title');
    const saveProdBtn = document.getElementById('save-prod-btn');

    const activeNav = document.querySelector('.admin-nav-item.active');
    const currentActiveTabId = activeNav ? (activeNav.getAttribute('data-tab') || activeNav.getAttribute('data-section')) : null;

    if (storeId === 2) {
        // --- THE MARSHANS MODE ---
        if (btnChipakk) {
            btnChipakk.style.background = '#fff';
            btnChipakk.style.color = '#000';
        }
        if (btnMarshans) {
            btnMarshans.style.background = '#ff0055';
            btnMarshans.style.color = '#fff';
        }
        if (badge) {
            badge.textContent = 'THE MARSHANS ACTIVE';
            badge.style.background = '#0ea5e9';
        }
        if (domain) domain.textContent = 'themarshans.shop';
        if (shipStoreLabel) shipStoreLabel.textContent = 'THE MARSHANS (themarshans.shop)';
        const annBadgeMarshans = document.getElementById('announcement-store-badge');
        if (annBadgeMarshans) annBadgeMarshans.textContent = 'THE MARSHANS';

        // Update product labels to 3D Products
        if (navProdLabel) navProdLabel.textContent = '🏷️ 3D Products';
        if (prodTabHeading) prodTabHeading.textContent = '3D Products Catalog';
        if (prodTabSubheading) prodTabSubheading.textContent = 'Manage 3D printed models, filament specifications, pricing, and manufacturing assets';
        if (newProdBtn) newProdBtn.textContent = '+ CREATE NEW 3D PRODUCT';
        if (prodFormBadge) prodFormBadge.textContent = '⚙️ 3D PRINT PRODUCT CONFIGURATION';
        if (prodFormTitle) prodFormTitle.textContent = '[ADD NEW 3D PRODUCT]';
        if (saveProdBtn) saveProdBtn.textContent = 'SAVE 3D PRODUCT';

        // Scoped navigation labels for Marshans V1
        const navReviewsLabel = document.getElementById('nav-reviews-label');
        if (navReviewsLabel) navReviewsLabel.textContent = '⭐ Ratings';
        const navShippingLabel = document.getElementById('nav-shipping-label');
        if (navShippingLabel) navShippingLabel.textContent = '🚚 Shipping Rules';

        // Hide CHIPAKK-only modules (POD Queue, Events, Audit Logs, Team, Settings)
        document.querySelectorAll('.store-module-chipakk').forEach(el => {
            el.style.display = 'none';
        });

        // Hide future Marshans modules (Inventory, Finishing Options, Custom Requests, Production Jobs)
        document.querySelectorAll('.store-module-marshans-future').forEach(el => {
            el.style.display = 'none';
        });

        // Show THE MARSHANS active V1 modules (Materials, Custom Forge)
        document.querySelectorAll('.store-module-marshans').forEach(el => {
            if (el.classList.contains('tab-content')) {
                // Handled by tab switcher below
            } else if (el.tagName === 'LI') {
                el.style.display = 'list-item';
            } else {
                el.style.display = '';
            }
        });

        // Ensure Custom Forge nav link's parent LI is explicitly visible
        const cfNavLi = document.getElementById('nav-custom-forge-link')?.closest('li');
        if (cfNavLi) cfNavLi.style.display = 'list-item';

        // Callout banner in regular orders terminal
        const cfCallout = document.getElementById('marshans-cf-callout');
        if (cfCallout) cfCallout.style.display = 'block';

        // If user was viewing a CHIPAKK-only tab, cleanly switch to tab-dashboard
        if (switchTab) {
            if (currentActiveTabId && CHIPAKK_ONLY_TABS.includes(currentActiveTabId)) {
                switchAdminTab('tab-dashboard');
            } else if (currentActiveTabId) {
                switchAdminTab(currentActiveTabId, { updateHash: false, scrollToTop: false });
            }
        }

    } else {
        // --- CHIPAKK MODE ---
        if (btnChipakk) {
            btnChipakk.style.background = '#ff0055';
            btnChipakk.style.color = '#fff';
        }
        if (btnMarshans) {
            btnMarshans.style.background = '#fff';
            btnMarshans.style.color = '#000';
        }
        if (badge) {
            badge.textContent = 'CHIPAKK ACTIVE';
            badge.style.background = '#ff0055';
        }
        if (domain) domain.textContent = 'chipakk.shop';
        if (shipStoreLabel) shipStoreLabel.textContent = 'CHIPAKK (chipakk.shop)';
        const annBadgeChipakk = document.getElementById('announcement-store-badge');
        if (annBadgeChipakk) annBadgeChipakk.textContent = 'CHIPAKK';

        // Restore product labels to Sticker Drops
        if (navProdLabel) navProdLabel.textContent = '🏷️ Products & Drops';
        if (prodTabHeading) prodTabHeading.textContent = 'Product & Drop Catalog';
        if (prodTabSubheading) prodTabSubheading.textContent = 'Manage print-on-demand sticker designs, pricing, images, and release schedules';
        if (newProdBtn) newProdBtn.textContent = '+ CREATE NEW STICKER DROP';
        if (prodFormBadge) prodFormBadge.textContent = '🖨️ PRINT-ON-DEMAND PRODUCT CONFIGURATION';
        if (prodFormTitle) prodFormTitle.textContent = '[ADD NEW PRODUCT DROP]';
        if (saveProdBtn) saveProdBtn.textContent = 'SAVE PRODUCT DROP';

        // Restore standard labels for CHIPAKK
        const navReviewsLabel = document.getElementById('nav-reviews-label');
        if (navReviewsLabel) navReviewsLabel.textContent = '⭐ Reviews';
        const navShippingLabel = document.getElementById('nav-shipping-label');
        if (navShippingLabel) navShippingLabel.textContent = '🚚 Shipping Management';

        // Hide MARSHANS modules
        document.querySelectorAll('.store-module-marshans').forEach(el => {
            el.style.display = 'none';
        });
        document.querySelectorAll('.store-module-marshans-future').forEach(el => {
            el.style.display = 'none';
        });

        // Callout banner in regular orders terminal
        const cfCallout = document.getElementById('marshans-cf-callout');
        if (cfCallout) cfCallout.style.display = 'none';

        // Show CHIPAKK modules
        document.querySelectorAll('.store-module-chipakk').forEach(el => {
            if (el.classList.contains('tab-content')) {
                // Handled by tab switcher below
            } else if (el.tagName === 'LI') {
                el.style.display = 'list-item';
            } else {
                el.style.display = '';
            }
        });

        // If user was viewing a MARSHANS-only tab, cleanly switch to tab-dashboard
        if (switchTab) {
            if (currentActiveTabId && MARSHANS_ONLY_TABS.includes(currentActiveTabId)) {
                switchAdminTab('tab-dashboard');
            } else if (currentActiveTabId) {
                switchAdminTab(currentActiveTabId, { updateHash: false, scrollToTop: false });
            }
        }
    }
    updateLumoProductSectionVisibility();
}

async function switchActiveStore(targetStoreId) {
    const numericId = parseInt(targetStoreId, 10) === 2 ? 2 : 1;
    activeStoreSwitchSeq += 1;
    activeOrderDetailRequestSeq += 1;
    activeCfDetailRequestSeq += 1;
    apiClient.setActiveStoreId(numericId);
    updateStoreSwitcherUI(numericId, { switchTab: true });

    // Close every open edit form / detail modal and clear its editing-id BEFORE loading the new store's data.
    ['product-form-container', 'category-form-container', 'coupon-form-container', 'shipping-form-container',
     'event-form-container', 'material-form-container', 'finishing-form-container', 'inventory-form-container',
     'hero-slide-form-container', 'banner-form-container', 'team-form-container'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });
        editingProductId = null;
        currentEditingProduct = null;
        editingCategoryId = null;
    editingEventId = null;
    editingCouponId = null;
    editingShippingId = null;
    editingMaterialId = null;
    editingFinishingId = null;
    editingHeroSlideId = null;
    editingBannerId = null;
    const orderDetailModal = document.getElementById('order-detail-modal');
    if (orderDetailModal) orderDetailModal.style.display = 'none';
    const ordSrPanel = document.getElementById('ord-shiprocket-ops-panel');
    if (ordSrPanel) ordSrPanel.style.display = 'none';
    const ordSrTitle = document.getElementById('ord-sr-panel-title');
    if (ordSrTitle) ordSrTitle.textContent = '🚀 SHIPROCKET DISPATCH & LOGISTICS';
    activeOrderViewing = null;
    const cfOrderModal = document.getElementById('custom-forge-order-modal');
    if (cfOrderModal) cfOrderModal.style.display = 'none';
    const cfSrTitle = document.getElementById('cf-sr-panel-title');
    if (cfSrTitle) cfSrTitle.textContent = '🚀 SHIPROCKET DISPATCH & LOGISTICS';
    activeCfOrderViewing = null;
    const custDetailModal = document.getElementById('customer-detail-modal');
    if (custDetailModal) custDetailModal.style.display = 'none';

    if (isLocalDevPreviewActive) {
        seedLocalDevPreviewData(numericId);
        updateState();
        refreshLogisticsWorkspaceFromAPI();
        showToast(`Switched active preview context to ${numericId === 2 ? 'THE MARSHANS (3D Printing)' : 'CHIPAKK (Stickers & Merch)'}`);
        return;
    }

    showToast(`Switched active store context to ${numericId === 2 ? 'THE MARSHANS (3D Printing)' : 'CHIPAKK (Stickers & Merch)'}`);

    // Reset product search and filters to prevent cross-store filter carryover
    const prodSearch = document.getElementById('prod-search-input');
    if (prodSearch) prodSearch.value = '';
    const prodCat = document.getElementById('prod-filter-category');
    if (prodCat) prodCat.value = '';
    const prodDrop = document.getElementById('prod-filter-drop-status');
    if (prodDrop) prodDrop.value = '';

    // Clear in-memory data to prevent stale UI flash
    orders = [];
    products = [];
    categories = [];
    customForgeOrders = [];
    heroConfig = null;
    announcementBarConfig = null;
    heroGroups = [];
    promoBanners = [];
    storeSections = [];
    delete siteSettings.announcement_active;
    delete siteSettings.announcement_text;
    if (typeof renderOrdersTable === 'function') renderOrdersTable();
    renderProductsTable();
    renderCustomForgeTable();
    populateCategoryDropdowns();

    // Re-load settings and data for the newly active store
    await refreshSettingsFromAPI();

    try {
        // First refresh categories so products normalize with active store categories
        await refreshCategoriesFromAPI();

        await Promise.allSettled([
            refreshDashboardFromAPI(),
            refreshOrdersFromAPI(),
            numericId === 2 ? refreshCustomForgeOrdersFromAPI() : Promise.resolve(),
            numericId === 2 ? refreshCustomForgeProductFromAPI() : Promise.resolve(),
            refreshProductsFromAPI(),
            numericId === 1 ? refreshChipakkMaterialsFromAPI() : refreshMaterialsFromAPI(),
            numericId === 2 ? refreshFinishingFromAPI() : Promise.resolve(),
            refreshReviewsFromAPI(),
            refreshShippingRulesFromAPI(),
            typeof refreshLogisticsWorkspaceFromAPI === 'function' ? refreshLogisticsWorkspaceFromAPI() : Promise.resolve(),
            refreshStoreBuilderFromAPI(),
            refreshEventsFromAPI(),
            refreshCouponsFromAPI()
        ]);
    } catch (_) {}

    if (numericId === 2) {
        checkCustomForgeUnreadCount();
    } else {
        updateCustomForgeNavBadge(0);
    }
}

function setupNavigation() {
    const navItems = document.querySelectorAll('.admin-nav-item');

    navItems.forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            const targetSecId = item.getAttribute('data-tab') || item.getAttribute('data-section');
            if (!targetSecId) return;
            switchAdminTab(targetSecId);
        });
    });

    window.addEventListener('hashchange', () => {
        const hashTab = window.location.hash.replace(/^#/, '');
        if (hashTab && document.getElementById(hashTab)) {
            switchAdminTab(hashTab, { updateHash: false });
        }
    });

    document.getElementById('btn-goto-custom-forge')?.addEventListener('click', (e) => {
        e.preventDefault();
        switchAdminTab('tab-custom-forge');
    });
}

// =============================================================================
// 1. DASHBOARD & ANALYTICS WIDGETS
// =============================================================================

async function refreshDashboardFromAPI(timeframe) {
    try {
        const tf = timeframe || document.getElementById('analytics-date-filter')?.value || 'last_6_months';
        const res = await apiClient.get(`/admin/dashboard?timeframe=${encodeURIComponent(tf)}`);
        const dashData = res?.data || res || {};
        if (dashData.metrics) {
            dashboardMetrics = dashData.metrics;
            if (Array.isArray(dashData.metrics.monthlyStats)) {
                monthlyStats = dashData.metrics.monthlyStats;
            }
        }
        renderDashboardWidgets();
    if (typeof customForgeProduct !== 'undefined' && customForgeProduct) {
        renderCustomForgePricingTable();
    }
        renderSalesChart();
    } catch (err) {
        console.error('[refreshDashboardFromAPI]', err.message);
    }
}

function renderDashboardMetrics() {
    // Authoritative Server Metrics (Priority from dedicated DB queries)
    const hasServerMetrics = dashboardMetrics && typeof dashboardMetrics === 'object' && dashboardMetrics.totalOrders !== undefined;

    const totalOrders = hasServerMetrics ? (dashboardMetrics.totalOrders || 0) : orders.length;
    const cancelledOrders = hasServerMetrics ? (dashboardMetrics.cancelledOrders || 0) : orders.filter(o => o.status === 'Cancelled' || o.status === 'CANCELLED' || String(o.fulfillment_status).toUpperCase() === 'CANCELLED').length;

    // Strict Commercial Rule: Revenue KPI excludes unpaid, pending, cancelled, and failed orders
    const isPaidOrder = (o) => {
        const payStatus = String(o.payment_status || '').toLowerCase();
        const fulStatus = String(o.fulfillment_status || o.status || '').toUpperCase();
        return payStatus === 'paid' && fulStatus !== 'CANCELLED' && fulStatus !== 'FAILED';
    };

    const totalRevenue = hasServerMetrics ? (dashboardMetrics.totalRevenue || 0) : orders.filter(isPaidOrder).reduce((sum, o) => sum + (o.total_price || 0), 0);
    const totalProducts = hasServerMetrics ? (dashboardMetrics.totalProducts || products.length) : products.length;
    const totalCustomers = hasServerMetrics ? (dashboardMetrics.totalUsers || customers.length) : customers.length;

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const monthOrders = orders.filter(o => {
        const d = new Date(o.created_at);
        return d.getFullYear() === currentYear && d.getMonth() === currentMonth;
    });
    const monthRevenue = hasServerMetrics ? (dashboardMetrics.monthRevenue || 0) : monthOrders.filter(isPaidOrder).reduce((sum, o) => sum + (o.total_price || 0), 0);

    const todayStr = now.toISOString().slice(0, 10);
    const ordersToday = hasServerMetrics ? (dashboardMetrics.ordersToday || 0) : orders.filter(o => o.created_at && String(o.created_at).slice(0, 10) === todayStr).length;

    const awaitingConf = hasServerMetrics ? (dashboardMetrics.awaitingConfirmation || 0) : orders.filter(o => o.status === 'New' || o.status === 'NEW').length;
    const readyPrint = hasServerMetrics ? (dashboardMetrics.readyToPrint || 0) : productionQueueItems.filter(i => (i.production_status || '').toLowerCase().includes('ready') || (i.production_status || '') === 'NEW').length;
    const inProd = hasServerMetrics ? ((dashboardMetrics.printingCutting !== undefined ? dashboardMetrics.printingCutting : dashboardMetrics.inProduction) || 0) : productionQueueItems.filter(i => (i.production_status || '').toLowerCase().includes('print') || (i.production_status || '').toLowerCase().includes('cut')).length;
    const readyPack = hasServerMetrics ? (dashboardMetrics.readyToPack || 0) : productionQueueItems.filter(i => (i.production_status || '').toLowerCase().includes('pack')).length;

    const elTotalOrders = document.getElementById('stat-total-orders');
    const elCancelledOrders = document.getElementById('stat-cancelled-orders');
    const elTotalRevenue = document.getElementById('stat-total-revenue');
    const elMonthRevenue = document.getElementById('stat-month-revenue');
    const elOrdersToday = document.getElementById('stat-orders-today');
    const elAwaitingConf = document.getElementById('stat-awaiting-conf');
    const elReadyPrint = document.getElementById('stat-ready-print');
    const elInProd = document.getElementById('stat-in-production');
    const elReadyPack = document.getElementById('stat-ready-pack');

    if (elTotalOrders) elTotalOrders.textContent = totalOrders;
    if (elCancelledOrders) elCancelledOrders.textContent = cancelledOrders;
    if (elTotalRevenue) elTotalRevenue.textContent = `₹${totalRevenue.toLocaleString('en-IN')}`;
    if (elMonthRevenue) elMonthRevenue.textContent = `₹${monthRevenue.toLocaleString('en-IN')}`;
    if (elOrdersToday) elOrdersToday.textContent = ordersToday;
    if (elAwaitingConf) elAwaitingConf.textContent = awaitingConf;
    if (elReadyPrint) elReadyPrint.textContent = readyPrint;
    if (elInProd) elInProd.textContent = inProd;
    if (elReadyPack) elReadyPack.textContent = readyPack;

    renderDashboardWidgets();
}

function renderDashboardWidgets() {
    const recentOrdersBody = document.getElementById('dash-recent-orders-tbody');
    if (recentOrdersBody) {
        const recent = (dashboardMetrics && Array.isArray(dashboardMetrics.recentOrders) && dashboardMetrics.recentOrders.length > 0)
            ? dashboardMetrics.recentOrders
            : orders.slice(0, 5);
        recentOrdersBody.innerHTML = recent.map(o => `
            <tr>
                <td><strong class="admin-id-highlight">${o.order_id || o.order_number || o.id}</strong></td>
                <td>${o.customer_name || 'Customer'}</td>
                <td><strong>₹${Number(o.total_price || 0).toLocaleString('en-IN')}</strong></td>
                <td><span class="status-badge status-live">${o.payment_status || 'paid'}</span></td>
                <td><span class="status-badge status-upcoming">${o.status || 'Pending'}</span></td>
            </tr>
        `).join('') || '<tr><td colspan="5">No recent orders found.</td></tr>';
    }

    const topProductsBody = document.getElementById('dash-top-products-tbody');
    if (topProductsBody) {
        const topProds = (dashboardMetrics && Array.isArray(dashboardMetrics.topProducts) && dashboardMetrics.topProducts.length > 0)
            ? dashboardMetrics.topProducts
            : products.slice(0, 5);
        topProductsBody.innerHTML = topProds.map(p => {
            const img = resolveAdminImageUrl((Array.isArray(p.images) && p.images[0]) || p.image_url) || ADMIN_IMAGE_PLACEHOLDER;
            const dropInfo = getProductDropStatus(p);
            return `
            <tr>
                <td><img src="${img}" onerror="if(!this.dataset.failed){this.dataset.failed='1';this.onerror=null;this.src='${ADMIN_IMAGE_PLACEHOLDER}';}" style="width:30px; height:30px; object-fit:cover;"></td>
                <td><strong>${p.title || p.name}</strong></td>
                <td>₹${Number(p.price || 0).toLocaleString('en-IN')}</td>
                <td>${formatRatingDisplay(p.avg_rating || p.rating || 5)}</td>
                <td><span class="status-badge ${dropInfo.badgeClass}">${dropInfo.label}</span></td>
            </tr>
        `;
        }).join('') || '<tr><td colspan="5">No products found.</td></tr>';
    }
}

function initSalesComparisonChart() {
    renderSalesChart();
}

function renderSalesChart(filterMode = currentChartFilter) {
    currentChartFilter = filterMode;
    const canvas = document.getElementById('sales-comparison-canvas');
    if (!canvas) return;

    const parent = canvas.parentElement;
    const dpr = window.devicePixelRatio || 1;
    const rect = parent.getBoundingClientRect();
    const w = rect.width > 0 ? rect.width - 24 : 700;
    const h = 256;

    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const ctx = canvas.getContext('2d');
    if (ctx.resetTransform) ctx.resetTransform();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    // Build or use statistical data returned from server
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const now = new Date();
    let stats = [];

    if (Array.isArray(monthlyStats) && monthlyStats.length > 0) {
        stats = monthlyStats.map(s => ({ ...s }));
    } else {
        for (let i = 5; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            const m = d.getMonth();
            const y = d.getFullYear();
            const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
            stats.push({
                monthKey,
                month: monthNames[m],
                year: y,
                label: `${monthNames[m]} '${String(y).slice(-2)}`,
                revenue: 0,
                orders: 0
            });
        }
    }

    // Only overlay real orders if monthlyStats was empty (fallback)
    if ((!monthlyStats || monthlyStats.length === 0) && Array.isArray(orders) && orders.length > 0) {
        orders.forEach(o => {
            if (!o.created_at) return;
            const st = String(o.status || o.fulfillment_status || '').toLowerCase();
            const paySt = String(o.payment_status || '').toLowerCase();
            if (st === 'cancelled' || st === 'failed' || paySt !== 'paid') return;
            const d = new Date(o.created_at);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
            const match = stats.find(s => s.monthKey === key);
            if (match) {
                match.revenue += Math.round(Number(o.total_price || 0));
                match.orders += 1;
            }
        });
    }

    const totalRev = stats.reduce((sum, s) => sum + s.revenue, 0);
    const totalOrds = stats.reduce((sum, s) => sum + s.orders, 0);
    const aov = totalOrds > 0 ? Math.round(totalRev / totalOrds) : 0;

    // Update Summary Bar
    const summaryBar = document.getElementById('chart-summary-bar');
    if (summaryBar) {
        summaryBar.innerHTML = `
            <div>
                <small style="color: #6b7280; font-weight: 800; font-size: 0.72rem; text-transform: uppercase;">${stats.length}-Month Verified Revenue</small><br>
                <strong style="font-size: 1.25rem; color: #10b981; font-weight: 900;">${totalRev > 0 ? '₹' + totalRev.toLocaleString('en-IN') : '₹0'}</strong>
            </div>
            <div>
                <small style="color: #6b7280; font-weight: 800; font-size: 0.72rem; text-transform: uppercase;">Total Order Volume</small><br>
                <strong style="font-size: 1.25rem; color: #3b82f6; font-weight: 900;">${totalOrds} Orders</strong>
            </div>
            <div>
                <small style="color: #6b7280; font-weight: 800; font-size: 0.72rem; text-transform: uppercase;">Avg. Order Value (AOV)</small><br>
                <strong style="font-size: 1.25rem; color: #111827; font-weight: 900;">₹${aov.toLocaleString('en-IN')}</strong>
            </div>
            <div>
                <small style="color: #6b7280; font-weight: 800; font-size: 0.72rem; text-transform: uppercase;">Tracking Window</small><br>
                <strong style="font-size: 0.95rem; color: #374151; font-weight: 800;">${stats[0]?.label || ''} – ${stats[stats.length - 1]?.label || ''}</strong>
            </div>
        `;
    }

    const padLeft = 60;
    const padRight = 50;
    const padTop = 30;
    const padBottom = 40;
    const plotW = Math.max(10, w - padLeft - padRight);
    const plotH = Math.max(10, h - padTop - padBottom);

    const numMonths = stats.length;
    const colStep = plotW / numMonths;

    // Calculate dynamic axis scales
    const maxRevVal = Math.max(...stats.map(s => s.revenue), 0);
    const maxRevScale = maxRevVal > 0 ? Math.ceil(maxRevVal / 1000) * 1000 : 1000;
    const maxOrdVal = Math.max(...stats.map(s => s.orders), 0);
    const maxOrdScale = maxOrdVal > 0 ? Math.ceil(maxOrdVal / 5) * 5 : 10;

    const isClayUI = (typeof document !== 'undefined' && document.body && document.body.classList.contains('admin-clay-ui'));
    const isMarshansClay = (typeof document !== 'undefined' && document.body && document.body.classList.contains('marshans-clay-theme'))
        || (apiClient.getActiveStoreId && apiClient.getActiveStoreId() === 2);
    const useModernChart = isClayUI || isMarshansClay;
    const linePrimaryColor = isMarshansClay ? '#685ce4' : '#e11d48';
    const dotFillColor = isMarshansClay ? '#5245cf' : '#be123c';
    const orderLabelColor = isMarshansClay ? '#4538ba' : '#9f1239';

    // Draw horizontal grid lines & Y-axis labels
    const gridDivisions = 4;
    ctx.strokeStyle = useModernChart ? (isMarshansClay ? '#eeedf6' : '#f3eaec') : '#f3f4f6';
    ctx.lineWidth = 1;
    ctx.setLineDash([]);

    for (let i = 0; i <= gridDivisions; i++) {
        const y = padTop + (plotH / gridDivisions) * i;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(w - padRight, y);
        ctx.stroke();

        const fraction = (gridDivisions - i) / gridDivisions;

        // Left axis: Revenue (₹)
        if (filterMode === 'all' || filterMode === 'revenue') {
            const revTick = Math.round(fraction * maxRevScale);
            ctx.fillStyle = useModernChart ? '#0e9f6e' : '#10b981';
            ctx.font = useModernChart ? '700 10px "Plus Jakarta Sans", system-ui, sans-serif' : 'bold 10px monospace';
            ctx.textAlign = 'right';
            const formattedRev = revTick >= 1000 ? `₹${(revTick / 1000).toFixed(1)}k` : `₹${revTick}`;
            ctx.fillText(formattedRev, padLeft - 8, y + 3);
        }

        // Right axis: Orders count
        if (filterMode === 'all' || filterMode === 'orders') {
            const ordTick = Math.round(fraction * maxOrdScale);
            ctx.fillStyle = useModernChart ? linePrimaryColor : '#3b82f6';
            ctx.font = useModernChart ? '700 10px "Plus Jakarta Sans", system-ui, sans-serif' : 'bold 10px monospace';
            ctx.textAlign = 'left';
            ctx.fillText(`${ordTick}`, w - padRight + 8, y + 3);
        }
    }

    // Track bar top Y coordinates to prevent dual-axis label collisions in ALL METRICS mode
    const barLabelYs = [];

    // Draw Bars for Revenue
    if (filterMode === 'all' || filterMode === 'revenue') {
        const barWidth = Math.min(34, colStep * 0.45);
        stats.forEach((s, idx) => {
            const colCenterX = padLeft + (idx + 0.5) * colStep;
            const barH = maxRevVal > 0 ? (s.revenue / maxRevScale) * plotH : 0;
            const barX = colCenterX - (barWidth / 2);
            const barY = padTop + plotH - barH;
            barLabelYs[idx] = barY - 6;

            if (barH > 0) {
                if (useModernChart) {
                    const grad = ctx.createLinearGradient(0, barY, 0, padTop + plotH);
                    grad.addColorStop(0, '#34d399');
                    grad.addColorStop(1, '#0e9f6e');
                    ctx.fillStyle = grad;
                } else {
                    ctx.fillStyle = '#10b981';
                }
                ctx.beginPath();
                const radius = Math.min(useModernChart ? 7 : 4, barH / 2);
                ctx.moveTo(barX, padTop + plotH);
                ctx.lineTo(barX, barY + radius);
                ctx.quadraticCurveTo(barX, barY, barX + radius, barY);
                ctx.lineTo(barX + barWidth - radius, barY);
                ctx.quadraticCurveTo(barX + barWidth, barY, barX + barWidth, barY + radius);
                ctx.lineTo(barX + barWidth, padTop + plotH);
                ctx.closePath();
                ctx.fill();

                ctx.fillStyle = '#065f46';
                ctx.font = useModernChart ? '700 10px "Plus Jakarta Sans", system-ui, sans-serif' : 'bold 9px monospace';
                ctx.textAlign = 'center';
                ctx.fillText(`₹${s.revenue.toLocaleString('en-IN')}`, colCenterX, barY - 6);
            }
        });
    }

    // Draw Smooth Curve for Orders
    if (filterMode === 'all' || filterMode === 'orders') {
        const points = stats.map((s, idx) => {
            const x = padLeft + (idx + 0.5) * colStep;
            const y = maxOrdVal > 0 ? (padTop + plotH - (s.orders / maxOrdScale) * plotH) : (padTop + plotH);
            return { x, y, orders: s.orders, idx };
        });

        if (points.length > 1) {
            ctx.strokeStyle = useModernChart ? linePrimaryColor : '#3b82f6';
            ctx.lineWidth = 3;
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(points[0].x, points[0].y);

            for (let i = 0; i < points.length - 1; i++) {
                const p0 = points[i];
                const p1 = points[i + 1];
                const cp1x = p0.x + (p1.x - p0.x) / 2;
                const cp1y = p0.y;
                const cp2x = p0.x + (p1.x - p0.x) / 2;
                const cp2y = p1.y;
                ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p1.x, p1.y);
            }
            ctx.stroke();

            // Draw circular points & non-overlapping order counts
            points.forEach(p => {
                ctx.fillStyle = useModernChart ? dotFillColor : '#1d4ed8';
                ctx.beginPath();
                ctx.arc(p.x, p.y, useModernChart ? 4.5 : 4, 0, Math.PI * 2);
                ctx.fill();
                ctx.lineWidth = 2;
                ctx.strokeStyle = '#ffffff';
                ctx.stroke();

                if (p.orders > 0) {
                    let labelY = p.y - 10;
                    const barLblY = barLabelYs[p.idx];
                    if (filterMode === 'all' && typeof barLblY === 'number' && Math.abs(labelY - barLblY) < 16) {
                        labelY = (p.y + 16 < padTop + plotH - 4) ? p.y + 16 : Math.max(padTop + 10, Math.min(labelY, barLblY - 14));
                    }
                    ctx.fillStyle = useModernChart ? orderLabelColor : '#1e40af';
                    ctx.font = useModernChart ? '700 10px "Plus Jakarta Sans", system-ui, sans-serif' : 'bold 9px monospace';
                    ctx.textAlign = 'center';
                    ctx.fillText(`${p.orders} ord`, p.x, labelY);
                }
            });
        }
    }

    // Draw X-Axis Baseline & Month Labels
    ctx.strokeStyle = useModernChart ? (isMarshansClay ? '#e5e3f2' : '#ebd9dd') : '#e5e7eb';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(padLeft, padTop + plotH);
    ctx.lineTo(w - padRight, padTop + plotH);
    ctx.stroke();

    stats.forEach((s, idx) => {
        const colCenterX = padLeft + (idx + 0.5) * colStep;
        ctx.fillStyle = useModernChart ? '#4c556a' : '#374151';
        ctx.font = useModernChart ? '700 10px "Plus Jakarta Sans", system-ui, sans-serif' : 'bold 10px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(s.label || s.month, colCenterX, padTop + plotH + 18);
    });

    // Empty State Message (when 0 data)
    if (totalRev === 0 && totalOrds === 0) {
        ctx.fillStyle = useModernChart ? 'rgba(251, 250, 253, 0.90)' : 'rgba(250, 250, 250, 0.88)';
        ctx.fillRect(padLeft, padTop, plotW, plotH);

        ctx.fillStyle = useModernChart ? '#1e2433' : '#111827';
        ctx.font = useModernChart ? '800 14px "Plus Jakarta Sans", system-ui, sans-serif' : '900 13px monospace';
        ctx.textAlign = 'center';
        ctx.fillText("NO COMPLETED ORDERS YET", w / 2, padTop + plotH / 2 - 8);

        ctx.fillStyle = useModernChart ? '#70788d' : '#6b7280';
        ctx.font = useModernChart ? '600 11px "Plus Jakarta Sans", system-ui, sans-serif' : 'bold 11px sans-serif';
        ctx.fillText("Dual-axis metrics will dynamically populate as verified customer orders occur.", w / 2, padTop + plotH / 2 + 12);
    }
}

// =============================================================================
// 2. PRODUCTS & DROPS CATALOG MANAGEMENT
// =============================================================================

function getProductDropStatus(product) {
    if (product.is_active === false) return { status: "Inactive", badgeClass: "status-inactive", label: "INACTIVE" };
    if (!product.scheduled_drop_time) return { status: "Live Now", badgeClass: "status-live", label: "LIVE NOW" };
    return Date.now() >= new Date(product.scheduled_drop_time).getTime()
        ? { status: "Live Now", badgeClass: "status-live", label: "LIVE NOW" }
        : { status: "Upcoming", badgeClass: "status-upcoming", label: "UPCOMING" };
}

function renderProductsTable() {
    const tbody = document.getElementById('products-tbody');
    if (!tbody) return;

    const searchQuery = (document.getElementById('prod-search-input')?.value || '').toLowerCase().trim();
    const categoryFilter = (document.getElementById('prod-filter-category')?.value || '').trim();
    const statusFilter = (document.getElementById('prod-filter-drop-status')?.value || '').trim();

    const filtered = products.filter(p => {
        const adminId = (p.admin_id || '').toLowerCase();
        const sku = (p.sku || '').toLowerCase();
        const title = (p.title || p.name || '').toLowerCase();
        const matchesSearch = !searchQuery || adminId.includes(searchQuery) || sku.includes(searchQuery) || title.includes(searchQuery);

        let matchesCat = true;
        if (categoryFilter) {
            const filterLower = categoryFilter.toLowerCase().trim();
            const matchedFilterCat = categories.find(c =>
                c && (
                    (c.name && c.name.toLowerCase().trim() === filterLower) ||
                    (c.slug && c.slug.toLowerCase().trim() === filterLower) ||
                    (String(c.id).trim() === filterLower)
                )
            );
            const targetName = matchedFilterCat ? matchedFilterCat.name.toLowerCase().trim() : filterLower;
            const targetSlug = matchedFilterCat ? (matchedFilterCat.slug || '').toLowerCase().trim() : filterLower;
            const targetId = matchedFilterCat ? String(matchedFilterCat.id).trim() : filterLower;

            const pCatName = (p.category || p.category_name || '').toLowerCase().trim();
            const pCatSlug = (p.category_slug || '').toLowerCase().trim();
            const pCatId = String(p.category_id || '').trim();

            matchesCat = (
                pCatName === targetName ||
                pCatSlug === targetSlug ||
                pCatId === targetId ||
                pCatName === filterLower ||
                pCatSlug === filterLower ||
                pCatId === filterLower
            );
        }

        const dropInfo = getProductDropStatus(p);
        const matchesStatus = !statusFilter || dropInfo.status === statusFilter;
        return matchesSearch && matchesCat && matchesStatus;
    });

    const fallbackImg = ADMIN_IMAGE_PLACEHOLDER;

    tbody.innerHTML = filtered.map(p => {
        const dropInfo = getProductDropStatus(p);
        const firstImg = (p.images && p.images[0]) || p.primary_image_url || p.lumo_light_image || p.lumo_dark_image || '';
        const resolvedImg = resolveAdminImageUrl(firstImg);
        const formattedPrice = Number(p.price || 0).toFixed(2);
        const stockDisplay = p.stock !== undefined ? p.stock : 0;
        const stockColor = stockDisplay <= 5 ? '#ef4444' : (stockDisplay <= 20 ? '#f59e0b' : '#10b981');

        return `
            <tr>
                <td>
                    <img src="${resolvedImg || fallbackImg}"
                         onerror="if(!this.dataset.failed){this.dataset.failed='1';this.onerror=null;this.src='${fallbackImg}';}"
                         alt="${escapeHtml(p.title)}"
                         style="width:45px; height:45px; object-fit:cover; border:1px solid #000; border-radius:2px; display:block;">
                </td>
                <td><span class="admin-id-highlight">${escapeHtml(p.admin_id || p.sku)}</span></td>
                <td>
                    <strong>${escapeHtml(p.title)}</strong>
                    ${p.featured ? ' <span class="status-badge" style="background:#dbeafe; color:#1e40af; font-size:0.65rem; font-weight:900; border:1px solid #93c5fd; vertical-align:middle;">✨ FEATURED</span>' : ''}
                    ${p.is_best_seller ? ' <span class="status-badge" style="background:#fef08a; color:#854d0e; font-size:0.65rem; font-weight:900; border:1px solid #eab308; vertical-align:middle;">★ BEST SELLER</span>' : ''}
                    <br><small style="color:#666;">${escapeHtml(p.variant || 'Standard')}</small>
                </td>
                <td><span class="status-badge" style="background:#eee; color:#333;">${escapeHtml(p.category || 'Uncategorized')}</span></td>
                <td>
                    <strong>₹${formattedPrice}</strong>
                    <br><small style="color:${stockColor}; font-weight:bold;">Stock: ${stockDisplay}</small>
                </td>
                <td>${formatRatingDisplay(p.rating)} <small>(${p.review_count || 0})</small></td>
                <td><span class="status-badge ${dropInfo.badgeClass}">${dropInfo.label}</span></td>
                <td><small>${p.scheduled_drop_time ? new Date(p.scheduled_drop_time).toLocaleString() : 'Immediate'}</small></td>
                <td><span class="status-badge ${p.is_active ? 'status-live' : 'status-inactive'}">${p.is_active ? 'ACTIVE' : 'INACTIVE'}</span></td>
                <td>
                    <div style="display:flex; gap:4px;">
                        <button class="retro-btn edit-prod-btn" data-id="${p.id}" style="padding:2px 6px; font-size:0.75rem;">EDIT</button>
                        ${p.is_active
                            ? `<button class="retro-btn del-prod-btn" data-id="${p.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">DEL</button>`
                            : `<button class="retro-btn reactivate-prod-btn" data-id="${p.id}" style="padding:2px 6px; font-size:0.75rem; background:#10b981; color:#fff;">RESTORE</button>`
                        }
                    </div>
                </td>
            </tr>
        `;
    }).join('') || '<tr><td colspan="10" style="text-align:center; padding:20px; color:#666;">No products found.</td></tr>';

    tbody.querySelectorAll('.edit-prod-btn').forEach(btn => {
        btn.addEventListener('click', () => editProduct(btn.getAttribute('data-id')));
    });

    tbody.querySelectorAll('.del-prod-btn').forEach(btn => {
        btn.addEventListener('click', () => confirmDeleteProduct(btn.getAttribute('data-id')));
    });

    tbody.querySelectorAll('.reactivate-prod-btn').forEach(btn => {
        btn.addEventListener('click', () => reactivateProduct(btn.getAttribute('data-id')));
    });
}

function updateLumoProductPreview(mode, url) {
    const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
    const prevWrap = document.getElementById(`prod-lumo-${mode}-preview-wrap`);
    const prevImg = document.getElementById(`prod-lumo-${mode}-preview`);
    if (prevWrap && prevImg) {
        if (url && String(url).trim()) {
            const cleanUrl = String(url).trim();
            prevImg.src = cleanUrl.startsWith('http') ? cleanUrl : (apiHost + cleanUrl);
            prevWrap.style.display = 'block';
        } else {
            prevWrap.style.display = 'none';
            prevImg.src = '';
        }
    }
}

function updateLumoProductSectionVisibility() {
    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const catVal = document.getElementById('prod-category')?.value || '';
    const isLumo = activeStoreId === 2 && (catVal || '').trim().toUpperCase() === 'LUMO';

    const lumoSection = document.getElementById('lumo-product-assets-section');
    const generic360 = document.getElementById('prod-generic-360-container');

    if (lumoSection) {
        lumoSection.style.display = isLumo ? 'block' : 'none';
    }
    if (generic360) {
        generic360.style.display = activeStoreId === 2 ? 'block' : 'none';
    }

    const imgLabel = document.getElementById('prod-images-label');
    if (imgLabel) {
        imgLabel.innerHTML = 'Primary Image &amp; Gallery Images <span style="color:red;">* (At least 1 image required)</span>';
    }
}

function openProductForm(product = null, rawRecord = null) {
    const container = document.getElementById('product-form-container');
    if (!container) return;

    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const defaultPrefix = activeStoreId === 2 ? 'MRSH' : 'CK';

    editingProductId = product ? product.id : null;
    currentEditingProduct = rawRecord || product || null;

    const adminIdVal = product ? (product.admin_id || product.admin_product_id || product.sku || '') : '';
    const titleVal = product ? (product.title || product.name || '') : '';
    const prodFormBadge = document.getElementById('prod-form-header-badge');
    if (prodFormBadge) {
        prodFormBadge.textContent = activeStoreId === 2
            ? '🪐 THE MARSHANS 3D PRODUCT CONFIGURATION'
            : '🖨️ PRINT-ON-DEMAND PRODUCT CONFIGURATION';
    }
    document.getElementById('prod-form-title').textContent = product ? `[EDIT ${activeStoreId === 2 ? '3D PRODUCT' : 'PRODUCT DROP'}: ${adminIdVal || product.id}]` : `[ADD NEW ${activeStoreId === 2 ? '3D PRODUCT' : 'PRODUCT DROP'}]`;

    const saveBtn = document.getElementById('save-prod-btn');
    if (saveBtn) {
        saveBtn.textContent = product
            ? (activeStoreId === 2 ? 'UPDATE 3D PRODUCT' : 'UPDATE PRODUCT DROP')
            : (activeStoreId === 2 ? 'SAVE 3D PRODUCT' : 'SAVE PRODUCT DROP');
    }

    const adminIdInput = document.getElementById('prod-admin-id');
    if (adminIdInput) {
        adminIdInput.value = adminIdVal || `${defaultPrefix}-${String(products.length + 1).padStart(3, '0')}`;
        adminIdInput.readOnly = Boolean(editingProductId);
        adminIdInput.style.backgroundColor = editingProductId ? '#f1f5f9' : '';
        adminIdInput.style.cursor = editingProductId ? 'not-allowed' : '';
    }
    const adminIdHint = document.getElementById('prod-admin-id-hint');
    if (adminIdHint) {
        adminIdHint.textContent = editingProductId
            ? 'Product ID is fixed for this existing product.'
            : 'Code printed on order sheets & production queues.';
    }

    if (document.getElementById('prod-sku')) document.getElementById('prod-sku').value = product ? (product.sku || '') : '';
    document.getElementById('prod-title').value = titleVal;
    if (document.getElementById('prod-desc')) {
        document.getElementById('prod-desc').value = product ? (product.description || '') : '';
    }
    const priceVal = product ? (product.price !== undefined && product.price !== null ? product.price : (product.price_rupees !== undefined ? product.price_rupees : '')) : '';
    document.getElementById('prod-price').value = priceVal;
    if (document.getElementById('prod-compare-at-price')) {
        const compVal = product && product.compare_at_price !== undefined && product.compare_at_price !== null ? (product.compare_at_price_rupees !== undefined ? product.compare_at_price_rupees : product.compare_at_price) : '';
        document.getElementById('prod-compare-at-price').value = compVal;
    }
    const prodCatSelect = document.getElementById('prod-category');
    if (prodCatSelect) {
        const targetCat = (product ? (product.category || product.category_name || '') : (categories[0]?.name || '')).trim().toLowerCase();
        const targetCatId = product && product.category_id ? String(product.category_id).trim() : null;
        const targetSlug = product && product.category_slug ? String(product.category_slug).trim().toLowerCase() : null;
        const matchedOption = Array.from(prodCatSelect.options).find(o =>
            (targetCat && o.value.toLowerCase().trim() === targetCat) ||
            (targetCatId && o.getAttribute('data-id') === targetCatId) ||
            (targetSlug && o.getAttribute('data-slug')?.toLowerCase().trim() === targetSlug)
        );
        if (matchedOption) {
            prodCatSelect.value = matchedOption.value;
        } else if (prodCatSelect.options.length > 0) {
            prodCatSelect.selectedIndex = 0;
        }
    }
    const tagsArr = Array.isArray(product?.tags) ? product.tags : (typeof product?.tags === 'string' ? (product.tags.startsWith('[') ? JSON.parse(product.tags || '[]') : product.tags.split(',').map(t => t.trim())) : []);
    document.getElementById('prod-tags').value = tagsArr.filter(Boolean).join(', ');
    if (document.getElementById('prod-featured')) {
        document.getElementById('prod-featured').checked = Boolean(product && (product.featured === 1 || product.featured === true));
    }
    if (document.getElementById('prod-is-best-seller')) {
        document.getElementById('prod-is-best-seller').checked = Boolean(product && (product.is_best_seller === 1 || product.is_best_seller === true));
    }
    if (document.getElementById('prod-hsn-code')) document.getElementById('prod-hsn-code').value = product ? (product.hsn_code || '') : '';
    if (document.getElementById('prod-gst-rate')) document.getElementById('prod-gst-rate').value = product && product.gst_rate !== null && product.gst_rate !== undefined ? product.gst_rate : '';
    if (document.getElementById('prod-tax-hint')) {
        // Wording is fixed: no "fallback" / default HSN is ever suggested. A category value is shown only when one is really configured.
        const catHsn = product && product.category_hsn_code ? ` Category HSN currently: ${product.category_hsn_code}.` : '';
        document.getElementById('prod-tax-hint').textContent = `Leave blank to inherit category HSN. HSN is never guessed. An invoice cannot be issued until the order line has an HSN.${catHsn} GST rate: leave blank to inherit the category rate, then the store default.`;
    }
    const dropTimeVal = product?.scheduled_drop_time ? (typeof product.scheduled_drop_time === 'string' ? product.scheduled_drop_time.slice(0, 16) : new Date(product.scheduled_drop_time).toISOString().slice(0, 16)) : '';
    document.getElementById('prod-release-date').value = dropTimeVal;
    const isActive = product ? (product.is_active !== undefined ? product.is_active : (product.active === 1 || product.active === true)) : true;
    document.getElementById('prod-active').value = String(Boolean(isActive));

    // Product Details & Mapping (THE MARSHANS)
    if (activeStoreId === 2) {
        if (document.getElementById('prod-360-url')) document.getElementById('prod-360-url').value = product?.view_360_url || '';

        // LUMO Experience Assets (Dedicated Dark Mode Image)
        const darkImg = product?.lumo_dark_image || '';
        if (document.getElementById('prod-lumo-dark-image')) document.getElementById('prod-lumo-dark-image').value = darkImg;
        updateLumoProductPreview('dark', darkImg);
    } else {
        updateLumoProductPreview('dark', '');
    }

    updateLumoProductSectionVisibility();

    // Common/primary and gallery images across both stores
    const sourceImages = (rawRecord && Array.isArray(rawRecord.images) && rawRecord.images.length > 0)
        ? rawRecord.images
        : (product && Array.isArray(product.images) && product.images.length > 0 ? product.images : []);

    if (sourceImages.length > 0) {
        tempProdImages = sourceImages.map((img, idx) => {
            if (typeof img === 'object' && img !== null) {
                return {
                    id: img.id || null,
                    url: img.image_url || img.external_url || img.url || '',
                    storage_path: img.storage_path || null,
                    is_primary: img.is_primary !== undefined ? !!img.is_primary : (idx === 0)
                };
            }
            return { id: null, url: String(img || ''), storage_path: null, is_primary: idx === 0 };
        }).filter(item => Boolean(item.url));
    } else if (product && (product.primary_image_url || product.lumo_light_image)) {
        tempProdImages = [{ id: null, url: product.primary_image_url || product.lumo_light_image, storage_path: product.primary_storage_path || null, is_primary: true }];
    } else {
        tempProdImages = [];
    }
    if (tempProdImages.length > 0 && !tempProdImages.some(im => im.is_primary)) {
        tempProdImages[0].is_primary = true;
    }
    renderProdImageGallery();

    // Initialize options & variants
    const rawOptions = (rawRecord && Array.isArray(rawRecord.options)) ? rawRecord.options : product?.options;
    if (Array.isArray(rawOptions) && rawOptions.length > 0) {
        tempProdOptions = rawOptions.map(o => ({
            name: o.name || '',
            values: Array.isArray(o.values) ? o.values.map(v => typeof v === 'object' ? (v.value || v.name) : v) : []
        }));
    } else {
        tempProdOptions = [];
    }

    const rawVariants = (rawRecord && Array.isArray(rawRecord.variants)) ? rawRecord.variants : product?.variants;
    if (Array.isArray(rawVariants) && rawVariants.length > 0) {
        tempProdVariants = rawVariants
            .filter(v => v.variant_slug !== 'default' || (tempProdOptions.length === 0))
            .map(v => ({
                id: v.id || v.variant_id || null,
                sku: v.sku || '',
                price: v.price !== undefined ? v.price : (activeStoreId === 1 ? Math.round(Number(document.getElementById('prod-price')?.value) || 0) : 0),
                stock: v.stock !== undefined ? v.stock : 100,
                active: v.active !== 0 && v.active !== false ? 1 : 0,
                option_combination: typeof v.option_combination === 'string' ? JSON.parse(v.option_combination || '{}') : (v.option_combination || {})
            }));
    } else {
        tempProdVariants = [];
    }
    renderProductOptionsBuilder();
    const optSec = document.getElementById('prod-dynamic-options-section');
    if (optSec) {
        optSec.style.display = activeStoreId === 2 ? 'none' : 'block';
    }

    container.style.display = 'block';
    container.scrollIntoView({ behavior: 'smooth' });
}

function renderProdImageGallery() {
    const gallery = document.getElementById('prod-images-gallery');
    if (!gallery) return;

    const fallbackImg = ADMIN_IMAGE_PLACEHOLDER;

    gallery.innerHTML = tempProdImages.map((imgItem, idx) => {
        const url = typeof imgItem === 'object' ? (imgItem.url || '') : String(imgItem || '');
        const isPrimary = idx === 0 || (typeof imgItem === 'object' && imgItem.is_primary);
        const imgId = (typeof imgItem === 'object' && imgItem.id) ? imgItem.id : '';
        const resolved = resolveAdminImageUrl(url);
        return `
        <div class="img-thumb-card">
            ${isPrimary ? '<span class="primary-tag">PRIMARY</span>' : ''}
            <img src="${resolved || fallbackImg}" onerror="if(!this.dataset.failed){this.dataset.failed='1';this.onerror=null;this.src='${fallbackImg}';}" alt="Product image">
            <div class="img-thumb-actions">
                ${!isPrimary ? `<button type="button" class="img-btn-sm set-primary-img-btn" data-idx="${idx}">PRIMARY</button>` : ''}
                <button type="button" class="img-btn-sm rem-img-btn" data-idx="${idx}" data-id="${imgId}" style="color:#ef4444;" title="Delete image">×</button>
            </div>
        </div>
        `;
    }).join('');

    gallery.querySelectorAll('.set-primary-img-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = Number(btn.getAttribute('data-idx'));
            const [moved] = tempProdImages.splice(idx, 1);
            if (typeof moved === 'object') moved.is_primary = true;
            tempProdImages.forEach((im, i) => {
                if (typeof im === 'object') im.is_primary = (i === 0);
            });
            tempProdImages.unshift(moved);
            renderProdImageGallery();
        });
    });

    gallery.querySelectorAll('.rem-img-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = Number(btn.getAttribute('data-idx'));
            const imgId = btn.getAttribute('data-id');

            const doLocalRemove = () => {
                tempProdImages.splice(idx, 1);
                if (tempProdImages.length > 0 && typeof tempProdImages[0] === 'object') {
                    tempProdImages[0].is_primary = true;
                }
                renderProdImageGallery();
            };

            if (imgId && editingProductId) {
                showConfirmModal("DELETE PRODUCT IMAGE", "Are you sure you want to permanently delete this product image?", async () => {
                    try {
                        await apiClient.deleteProductImage(editingProductId, imgId);
                        doLocalRemove();
                        showToast("Product image deleted successfully");
                        // Refresh cached product in products list if present
                        const p = products.find(prod => String(prod.id) === String(editingProductId));
                        if (p && Array.isArray(p.images)) {
                            p.images = p.images.filter(im => String(im.id) !== String(imgId));
                            p.primary_image_url = p.images.length > 0 ? (p.images[0].image_url || p.images[0].url) : null;
                            renderProductsTable();
                        }
                    } catch (err) {
                        showToast(`Failed to delete image: ${err.message}`, 'error');
                    }
                });
            } else {
                doLocalRemove();
            }
        });
    });
}

// =============================================================================
// PRODUCT OPTIONS & DYNAMIC VARIANTS BUILDER (STORE 1: CHIPAKK)
// =============================================================================

function renderProductOptionsBuilder() {
    const list = document.getElementById('prod-options-builder-list');
    const matrixSec = document.getElementById('prod-variant-matrix-section');
    if (!list) return;

    if (!tempProdOptions || tempProdOptions.length === 0) {
        list.innerHTML = '<div style="color: #666; font-size: 0.75rem; font-style: italic; padding: 4px 0;">No options configured. Single standard item. Click "+ ADD OPTION" to add options like Size, Finish, Material.</div>';
        if (matrixSec) matrixSec.style.display = 'none';
        return;
    }

    list.innerHTML = tempProdOptions.map((opt, optIdx) => `
        <div class="option-builder-card" style="border: 1px solid #000; background: #fff; padding: 8px; border-radius: 3px;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                <input type="text" class="retro-input opt-name-input" data-opt-idx="${optIdx}" value="${escapeAttr(opt.name || '')}" placeholder="Option Name (e.g. Size, Finish, Material)" style="font-size: 0.78rem; font-weight: bold; width: 65%; padding: 4px 6px;">
                <button type="button" class="retro-btn remove-opt-btn" data-opt-idx="${optIdx}" style="padding: 2px 6px; font-size: 0.7rem; color: #ef4444; border-color: #ef4444;">✕ REMOVE</button>
            </div>
            <div style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-bottom: 6px;">
                ${(opt.values || []).map((val, valIdx) => `
                    <span style="display: inline-flex; align-items: center; gap: 4px; background: #e0f2fe; color: #0369a1; border: 1px solid #7dd3fc; border-radius: 3px; font-size: 0.72rem; padding: 2px 6px; font-weight: bold;">
                        ${escapeHtml(val)}
                        <span class="remove-val-btn" data-opt-idx="${optIdx}" data-val-idx="${valIdx}" style="cursor: pointer; color: #0369a1; font-weight: 900; margin-left: 2px;" title="Remove value">×</span>
                    </span>
                `).join('')}
            </div>
            <div style="display: flex; gap: 6px;">
                <input type="text" class="retro-input new-val-input" data-opt-idx="${optIdx}" placeholder="Add value (e.g. 2&quot;, Glossy, Pack of 3)" style="font-size: 0.72rem; padding: 3px 6px; flex: 1;">
                <button type="button" class="retro-btn add-val-btn" data-opt-idx="${optIdx}" style="padding: 3px 8px; font-size: 0.7rem; background: #f1f5f9;">+ ADD</button>
            </div>
        </div>
    `).join('');

    const hasValues = tempProdOptions.some(o => o.values && o.values.length > 0);
    if (matrixSec) {
        matrixSec.style.display = hasValues ? 'block' : 'none';
    }

    renderProductVariantsMatrix();
}

function generateVariantsFromOptions() {
    const validOpts = tempProdOptions.filter(o => o.name && o.name.trim() && Array.isArray(o.values) && o.values.length > 0);
    if (validOpts.length === 0) {
        tempProdVariants = [];
        renderProductVariantsMatrix();
        return;
    }

    // Cartesian product
    const combinations = validOpts.reduce((acc, opt) => {
        const res = [];
        acc.forEach(prev => {
            opt.values.forEach(val => {
                res.push({ ...prev, [opt.name.trim()]: String(val).trim() });
            });
        });
        return res;
    }, [{}]);

    const adminId = document.getElementById('prod-admin-id')?.value.trim() || 'CK';
    const basePrice = Number(document.getElementById('prod-price')?.value) || 0;

    syncVariantsFromUI();

    const newVariants = combinations.map((comb, idx) => {
        // Try to match existing variant with identical combination
        const matched = tempProdVariants.find(v => {
            const vc = v.option_combination || {};
            const combKeys = Object.keys(comb);
            const vcKeys = Object.keys(vc);
            if (combKeys.length !== vcKeys.length) return false;
            return combKeys.every(k => String(comb[k]).toLowerCase() === String(vc[k] || '').toLowerCase());
        });

        if (matched) {
            return {
                ...matched,
                option_combination: comb
            };
        }

        const skuSuffix = Object.values(comb).map(v => String(v).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4)).join('-');
        return {
            id: null,
            sku: `${adminId}-${skuSuffix || idx + 1}`,
            price: basePrice,
            stock: 100,
            active: 1,
            option_combination: comb
        };
    });

    tempProdVariants = newVariants;
    renderProductVariantsMatrix();
}

function syncVariantsFromUI() {
    const list = document.getElementById('prod-variants-list');
    if (!list) return;
    const cards = list.querySelectorAll('.variant-matrix-card');
    cards.forEach(card => {
        const idx = Number(card.dataset.varIdx);
        if (tempProdVariants[idx]) {
            const skuInput = card.querySelector('.var-sku-input');
            const priceInput = card.querySelector('.var-price-input');
            const stockInput = card.querySelector('.var-stock-input');
            const activeInput = card.querySelector('.var-active-input');

            if (skuInput) tempProdVariants[idx].sku = skuInput.value.trim();
            if (priceInput) tempProdVariants[idx].price = Number(priceInput.value) || 0;
            if (stockInput) tempProdVariants[idx].stock = Number(stockInput.value) || 0;
            if (activeInput) tempProdVariants[idx].active = activeInput.checked ? 1 : 0;
        }
    });
}

function renderProductVariantsMatrix() {
    const list = document.getElementById('prod-variants-list');
    if (!list) return;

    if (!tempProdVariants || tempProdVariants.length === 0) {
        list.innerHTML = '<div style="color: #666; font-size: 0.75rem; font-style: italic; padding: 4px;">Click "⚡ GENERATE COMBINATIONS" above to create variant combinations.</div>';
        return;
    }

    list.innerHTML = tempProdVariants.map((v, idx) => {
        const combTags = Object.entries(v.option_combination || {}).map(([k, val]) => `
            <span style="background: #f1f5f9; border: 1px solid #cbd5e1; padding: 1px 5px; border-radius: 3px; font-size: 0.68rem; font-weight: bold;">${escapeHtml(k)}: ${escapeHtml(val)}</span>
        `).join(' ');

        return `
            <div class="variant-matrix-card" data-var-idx="${idx}" style="border: 1px solid #ccc; background: #fafafa; padding: 6px; display: grid; grid-template-columns: 2fr 1.2fr 1fr 1fr auto; gap: 8px; align-items: center; font-size: 0.75rem;">
                <div>
                    <div style="display: flex; flex-wrap: wrap; gap: 3px; margin-bottom: 3px;">${combTags}</div>
                    <input type="text" class="retro-input var-sku-input" value="${escapeAttr(v.sku || '')}" placeholder="SKU" style="font-size: 0.7rem; padding: 2px 4px;">
                </div>
                <div>
                    <label style="font-size: 0.65rem; color: #666; display: block;">Price (₹)</label>
                    <input type="number" class="retro-input var-price-input" value="${v.price !== undefined ? v.price : ''}" placeholder="₹" min="0" style="font-size: 0.72rem; padding: 2px 4px;">
                </div>
                <div>
                    <label style="font-size: 0.65rem; color: #666; display: block;">Stock</label>
                    <input type="number" class="retro-input var-stock-input" value="${v.stock !== undefined ? v.stock : 100}" placeholder="Qty" min="0" style="font-size: 0.72rem; padding: 2px 4px;">
                </div>
                <div style="text-align: center;">
                    <label style="font-size: 0.65rem; color: #666; display: block;">Active</label>
                    <input type="checkbox" class="var-active-input" ${v.active !== 0 ? 'checked' : ''} style="cursor: pointer;">
                </div>
                <div>
                    <button type="button" class="remove-var-btn" data-var-idx="${idx}" style="background: none; border: none; color: #ef4444; font-size: 0.9rem; cursor: pointer; font-weight: bold;" title="Remove this variant">✕</button>
                </div>
            </div>
        `;
    }).join('');
}

async function editProduct(productId) {
    try {
        const res = await apiClient.get(`/admin/products/${productId}`);
        const raw = res?.data || res;
        if (raw && (raw.id || raw.admin_product_id)) {
            const freshProduct = normalizeProduct(raw);
            openProductForm(freshProduct, raw);
            return;
        }
    } catch (err) {
        console.warn('Could not load fresh product details, using cached list:', err.message);
    }
    const p = products.find(prod => String(prod.id) === String(productId));
    if (p) openProductForm(p, p);
}

function confirmDeleteProduct(productId) {
    const p = products.find(prod => String(prod.id) === String(productId));
    if (!p) return;

    showConfirmModal("DELETE PRODUCT DROP", `Are you sure you want to delete product '${p.admin_id} — ${p.title}'?`, async () => {
        try {
            await apiClient.delete(`/admin/products/${productId}`);
            showToast(`Product ${p.admin_id} deactivated.`);
            await refreshProductsFromAPI();
        } catch (err) {
            showToast(`Error deleting product: ${err.message}`, 'error');
        }
    });
}

async function reactivateProduct(productId) {
    const p = products.find(prod => String(prod.id) === String(productId));
    try {
        await apiClient.post(`/admin/products/${productId}/reactivate`);
        showToast(`Product ${p ? p.admin_id : productId} reactivated.`);
        await refreshProductsFromAPI();
    } catch (err) {
        showToast(`Error reactivating product: ${err.message}`, 'error');
    }
}

async function saveProductForm() {
    const adminId = document.getElementById('prod-admin-id').value.trim();
    const title = document.getElementById('prod-title').value.trim();
    const price = Number(document.getElementById('prod-price').value);
    const category = document.getElementById('prod-category').value;

    if (!adminId || !title || isNaN(price) || !category) {
        showToast("Please complete mandatory fields (Admin ID, Product Name, Price, Category)!", "error");
        return;
    }

    const cleanImagePayload = tempProdImages.map((item, idx) => {
        if (typeof item === 'object' && item !== null) {
            return {
                id: item.id || undefined,
                image_url: item.url || item.image_url || '',
                url: item.url || item.image_url || '',
                storage_path: item.storage_path || null,
                is_primary: item.is_primary !== undefined ? (item.is_primary ? 1 : 0) : (idx === 0 ? 1 : 0),
                sort_order: idx
            };
        }
        return {
            id: undefined,
            image_url: String(item || ''),
            url: String(item || ''),
            storage_path: null,
            is_primary: idx === 0 ? 1 : 0,
            sort_order: idx
        };
    }).filter(img => Boolean(img.image_url || img.url));

    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    // For Store 1 (CHIPAKK), whole rupees: ₹15 = DB 15. Store 2 (THE MARSHANS) uses paise.
    const priceVal = activeStoreId === 1 ? Math.round(price) : Math.round(price * 100);
    const isLumo = activeStoreId === 2 && (category || '').trim().toUpperCase() === 'LUMO';

    if (cleanImagePayload.length === 0 && !editingProductId) {
        showToast("Please provide at least one product image.", "error");
        return;
    }

    if (isLumo) {
        const lumoDarkImg = document.getElementById('prod-lumo-dark-image')?.value.trim();
        if (!lumoDarkImg) {
            showToast("LUMO Dark Mode Product Image is required for LUMO products!", "error");
            return;
        }
    }

    const saveBtn = document.getElementById('save-prod-btn');
    const originalText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }

    const compareAtVal = document.getElementById('prod-compare-at-price')?.value;
    const compareAtPriceNum = (compareAtVal !== undefined && compareAtVal !== null && compareAtVal.trim() !== '') ? Number(compareAtVal) : null;
    const compareAtPriceVal = compareAtPriceNum !== null && !isNaN(compareAtPriceNum)
        ? (activeStoreId === 1 ? Math.round(compareAtPriceNum) : Math.round(compareAtPriceNum * 100))
        : null;

    const skuVal = document.getElementById('prod-sku')?.value.trim() || '';
    const descVal = document.getElementById('prod-desc')?.value.trim() || '';
    const isBestSeller = Boolean(
        document.getElementById('prod-is-best-seller')?.checked ||
        document.getElementById('prod-best-seller')?.checked
    );
    const isFeatured = Boolean(
        document.getElementById('prod-featured')?.checked
    );

    const payload = {
        name: title,
        admin_product_id: adminId,
        sku: skuVal,
        description: descVal,
        price: priceVal,
        compare_at_price: compareAtPriceVal,
        category_name: category,
        tags: document.getElementById('prod-tags').value.split(',').map(t => t.trim()).filter(Boolean),
        images: cleanImagePayload,
        scheduled_drop_time: document.getElementById('prod-release-date').value || null,
        active: document.getElementById('prod-active').value === 'true' ? 1 : 0,
        is_best_seller: isBestSeller,
        featured: isFeatured ? 1 : 0,
        // empty string = clear (inherit from the category / store default); the API validates 4/6/8 digits and 0-100
        hsn_code: activeStoreId === 1 ? (document.getElementById('prod-hsn-code')?.value.trim() ?? '') : '',
        gst_rate: activeStoreId === 1 ? (document.getElementById('prod-gst-rate')?.value.trim() ?? '') : ''
    };

    if (activeStoreId === 2) {
        payload.view_360_url = document.getElementById('prod-360-url')?.value.trim() || null;

        const lumoDarkImg = document.getElementById('prod-lumo-dark-image')?.value.trim() || null;
        const firstImgUrl = cleanImagePayload[0]?.url || cleanImagePayload[0]?.image_url || null;

        if (isLumo) {
            payload.lumo_light_image = firstImgUrl;
            payload.lumo_dark_image = lumoDarkImg;
            payload.lumo_light_360_url = null;
            payload.lumo_dark_360_url = null;
        } else {
            payload.lumo_light_image = null;
            payload.lumo_dark_image = null;
            payload.lumo_light_360_url = null;
            payload.lumo_dark_360_url = null;
        }
    } else {
        // Store 1 (CHIPAKK): serialize options and variants
        syncVariantsFromUI();
        const validOptions = tempProdOptions
            .filter(o => o && o.name && o.name.trim() && Array.isArray(o.values) && o.values.length > 0)
            .map(o => ({
                name: o.name.trim(),
                values: o.values.map(v => String(v).trim()).filter(Boolean)
            }));

        if (validOptions.length > 0) {
            payload.options = validOptions;
            payload.variants = (tempProdVariants || []).map(v => ({
                id: v.id || undefined,
                sku: (v.sku || '').trim(),
                price: parseInt(v.price, 10) || priceVal,
                stock: parseInt(v.stock, 10) || 0,
                active: v.active !== 0 ? 1 : 0,
                option_combination: v.option_combination || {}
            }));
        } else {
            payload.options = [];
            payload.variants = [];
        }
    }

    // Preserve existing product fields that are not in the simplified form
    if (editingProductId && currentEditingProduct) {
        if (currentEditingProduct.weight_grams !== undefined && currentEditingProduct.weight_grams !== null) {
            payload.weight_grams = currentEditingProduct.weight_grams;
        }
        if (currentEditingProduct.dimensions_mm !== undefined && currentEditingProduct.dimensions_mm !== null) {
            payload.dimensions_mm = currentEditingProduct.dimensions_mm;
        }
        if (currentEditingProduct.short_description !== undefined && currentEditingProduct.short_description !== null) {
            payload.short_description = currentEditingProduct.short_description;
        }
        if (currentEditingProduct.material_info !== undefined && currentEditingProduct.material_info !== null) {
            payload.material_info = currentEditingProduct.material_info;
        }
        if (currentEditingProduct.production_notes !== undefined && currentEditingProduct.production_notes !== null) {
            payload.production_notes = currentEditingProduct.production_notes;
        }
        if (currentEditingProduct.experience_override !== undefined && currentEditingProduct.experience_override !== null) {
            payload.experience_override = currentEditingProduct.experience_override;
        }

        if (activeStoreId === 2) {
            if (Array.isArray(currentEditingProduct.material_ids)) {
                payload.material_ids = currentEditingProduct.material_ids;
            } else if (Array.isArray(currentEditingProduct.materials) && currentEditingProduct.materials.length > 0) {
                payload.material_ids = currentEditingProduct.materials.map(m => m.material_id || m.id).filter(Boolean);
            }
            if (Array.isArray(currentEditingProduct.finishing_option_ids)) {
                payload.finishing_option_ids = currentEditingProduct.finishing_option_ids;
            } else if (Array.isArray(currentEditingProduct.finishing_options) && currentEditingProduct.finishing_options.length > 0) {
                payload.finishing_option_ids = currentEditingProduct.finishing_options.map(f => f.finishing_option_id || f.id).filter(Boolean);
            }
        } else {
            if ((!payload.variants || payload.variants.length === 0) && currentEditingProduct.stock !== undefined) {
                payload.stock = currentEditingProduct.stock;
            }
        }
    }

    try {
        if (editingProductId) {
            await apiClient.put(`/admin/products/${editingProductId}`, payload);
            showToast(`Product '${adminId}' updated.`);
        } else {
            await apiClient.post('/admin/products', payload);
            showToast(`Product '${adminId}' created.`);
        }
        document.getElementById('product-form-container').style.display = 'none';
        editingProductId = null;
        currentEditingProduct = null;
        await refreshProductsFromAPI();
    } catch (err) {
        showToast(`Error saving product: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = originalText || (activeStoreId === 2 ? "SAVE 3D PRODUCT" : "SAVE PRODUCT DROP"); }
    }
}

// =============================================================================
// 3. CATEGORIES MANAGEMENT
// =============================================================================

function renderCategoriesTable() {
    const tbody = document.getElementById('categories-tbody');
    if (!tbody) return;

    const visibleCategories = categories.filter(c => c && (c.name || '').toLowerCase().trim() !== 'best seller' && (c.slug || '').toLowerCase().trim() !== 'best-seller');

    tbody.innerHTML = visibleCategories.map(c => {
        const fallbackImg = ADMIN_IMAGE_PLACEHOLDER;
        const resolvedCatImg = resolveAdminImageUrl(c.image_url);
        const imgThumb = resolvedCatImg
            ? `<img src="${resolvedCatImg}" onerror="if(!this.dataset.failed){this.dataset.failed='1';this.onerror=null;this.src='${fallbackImg}';}" alt="${escapeHtml(c.name)}" style="width:28px; height:28px; object-fit:cover; border:1px solid #000; border-radius:3px; vertical-align:middle; margin-right:6px; display:inline-block;">`
            : `<img src="${fallbackImg}" alt="" style="width:28px; height:28px; object-fit:cover; border:1px solid #ccc; border-radius:3px; vertical-align:middle; margin-right:6px; opacity:0.6; display:inline-block;">`;

        const expCode = (c.experience?.experience_code || 'normal').toLowerCase();
        let expBadge = `<span class="status-badge" style="background:#f1f5f9; color:#475569;">NORMAL</span>`;
        if (expCode === 'glow') {
            expBadge = `<span class="status-badge" style="background:#020617; color:#00ffcc; border:1px solid #00ffcc; font-weight:bold;">✨ GLOW</span>`;
        } else if (expCode === 'luxury') {
            expBadge = `<span class="status-badge" style="background:#1e1b4b; color:#fbbf24; border:1px solid #fbbf24; font-weight:bold;">👑 LUXURY</span>`;
        } else if (expCode === 'seasonal') {
            expBadge = `<span class="status-badge" style="background:#831843; color:#f472b6; border:1px solid #f472b6; font-weight:bold;">🎄 SEASONAL</span>`;
        }

        return `
            <tr>
                <td><span class="status-badge status-live">${c.display_order || c.id}</span></td>
                <td>
                    <div style="display:flex; align-items:center; gap:8px;">
                        ${imgThumb}
                        <div>
                            <strong>${c.name}</strong>
                            ${c.description ? `<br><small style="color:#666;">${c.description}</small>` : ''}
                        </div>
                    </div>
                </td>
                <td><code style="background:#eee; padding:2px 6px;">${c.slug}</code></td>
                <td>${expBadge}</td>
                <td><strong style="color:#059669;">${c.product_count}</strong> <small style="color:#666;">products</small></td>
                <td><span class="status-badge ${c.active ? 'status-live' : 'status-inactive'}">${c.active ? 'ACTIVE' : 'INACTIVE'}</span></td>
                <td>
                    <div style="display:flex; gap:4px;">
                        <button class="retro-btn edit-cat-btn" data-id="${c.id}" style="padding:2px 6px; font-size:0.75rem;">EDIT</button>
                        <button class="retro-btn del-cat-btn" data-id="${c.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">DEL</button>
                    </div>
                </td>
            </tr>
        `;
    }).join('') || '<tr><td colspan="7">No categories found.</td></tr>';

    tbody.querySelectorAll('.edit-cat-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const cat = categories.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (cat) openCategoryForm(cat);
        });
    });

    tbody.querySelectorAll('.del-cat-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteCategory(btn.getAttribute('data-id')));
    });
}

function updateCategoryMediaLabels(isLumo) {
    const lightLabel = document.getElementById('cat-hero-light-label');
    const darkLabel = document.getElementById('cat-hero-dark-label');
    const lightDesc = document.getElementById('cat-hero-light-desc');
    const darkDesc = document.getElementById('cat-hero-dark-desc');
    const badge = document.getElementById('lumo-media-badge');

    if (isLumo) {
        if (lightLabel) lightLabel.innerHTML = 'LUMO LIGHT MODE IMAGE <span style="color: #e53e3e; font-weight: 900;">* REQUIRED</span>';
        if (darkLabel) darkLabel.innerHTML = 'LUMO DARK MODE IMAGE <span style="color: #e53e3e; font-weight: 900;">* REQUIRED</span>';
        if (lightDesc) lightDesc.textContent = 'Light Mode = daytime/light-theme visual';
        if (darkDesc) darkDesc.textContent = 'Dark Mode = nighttime/dark-theme glowing visual';
        if (badge) badge.style.display = 'inline-block';
    } else {
        if (lightLabel) lightLabel.textContent = 'Hero Light Image (Optional)';
        if (darkLabel) darkLabel.textContent = 'Hero Dark Image (Optional)';
        if (lightDesc) lightDesc.textContent = 'Daytime / light-theme visual';
        if (darkDesc) darkDesc.textContent = 'Nighttime / dark-theme visual';
        if (badge) badge.style.display = 'none';
    }
}

function checkCategoryLumoMode() {
    const nameVal = (document.getElementById('cat-name')?.value || '').toLowerCase().trim();
    const slugVal = (document.getElementById('cat-slug')?.value || '').toLowerCase().trim();
    const expVal = (document.getElementById('cat-experience-type')?.value || '').toLowerCase().trim();
    const isLumo = nameVal === 'lumo' || slugVal === 'lumo' || expVal === 'glow';
    updateCategoryMediaLabels(isLumo);
}

function openCategoryForm(category = null) {
    const container = document.getElementById('category-form-container');
    if (!container) return;

    editingCategoryId = category ? category.id : null;
    document.getElementById('cat-form-title').textContent = category ? `[EDIT CATEGORY: ${category.name}]` : '[ADD NEW CATEGORY]';
    document.getElementById('cat-name').value = category ? category.name : '';
    document.getElementById('cat-slug').value = category ? category.slug : '';
    document.getElementById('cat-desc').value = category ? (category.description || '') : '';
    if (document.getElementById('cat-hsn-code')) document.getElementById('cat-hsn-code').value = category ? (category.hsn_code || '') : '';
    if (document.getElementById('cat-gst-rate')) document.getElementById('cat-gst-rate').value = category && category.gst_rate !== null && category.gst_rate !== undefined ? category.gst_rate : '';

    const catImageInput = document.getElementById('cat-image');
    if (catImageInput) catImageInput.value = category?.image_url || '';

    const prevBox = document.getElementById('cat-image-preview-box');
    const prevImg = document.getElementById('cat-image-preview-img');
    const fallbackImg = ADMIN_IMAGE_PLACEHOLDER;
    if (category?.image_url && prevBox && prevImg) {
        const resolved = resolveAdminImageUrl(category.image_url);
        prevImg.onerror = () => { if (!prevImg.dataset.failed) { prevImg.dataset.failed = '1'; prevImg.onerror = null; prevImg.src = fallbackImg; } };
        prevImg.src = resolved || fallbackImg;
        prevBox.style.display = 'block';
    } else if (prevBox) {
        prevBox.style.display = 'none';
        if (prevImg) prevImg.src = '';
    }

    // Category Experience Selection
    const expCode = (category?.experience?.experience_code || 'normal').toLowerCase();
    const expSelect = document.getElementById('cat-experience-type');
    if (expSelect) expSelect.value = expCode;

    // Toggle Glow Settings container
    const glowBox = document.getElementById('cat-glow-settings-container');
    if (glowBox) glowBox.style.display = expCode === 'glow' ? 'block' : 'none';

    // Populate Glow Settings
    const glowSettings = category?.experience?.settings || {};
    const glowColor = glowSettings.glow_color || '#00ffcc';
    if (document.getElementById('cat-glow-color')) document.getElementById('cat-glow-color').value = glowColor;
    if (document.getElementById('cat-glow-color-picker')) document.getElementById('cat-glow-color-picker').value = glowColor;
    if (document.getElementById('cat-glow-animation')) document.getElementById('cat-glow-animation').value = glowSettings.animation || 'pulse';
    if (document.getElementById('cat-glow-intensity')) document.getElementById('cat-glow-intensity').value = glowSettings.intensity !== undefined ? glowSettings.intensity : 0.8;
    if (document.getElementById('cat-dark-mode')) document.getElementById('cat-dark-mode').checked = glowSettings.dark_mode_enabled !== false;

    // Populate Category Media (Hero Light / Hero Dark)
    const heroLight = category?.media?.hero_light || '';
    const heroDark = category?.media?.hero_dark || '';
    if (document.getElementById('cat-hero-light')) document.getElementById('cat-hero-light').value = heroLight;
    if (document.getElementById('cat-hero-dark')) document.getElementById('cat-hero-dark').value = heroDark;

    const lightPrevBox = document.getElementById('hero-light-prev-box');
    const lightPrevImg = document.getElementById('hero-light-prev-img');
    if (heroLight && lightPrevBox && lightPrevImg) {
        const resLight = resolveAdminImageUrl(heroLight);
        lightPrevImg.onerror = () => { if (!lightPrevImg.dataset.failed) { lightPrevImg.dataset.failed = '1'; lightPrevImg.onerror = null; lightPrevImg.src = fallbackImg; } };
        lightPrevImg.src = resLight || fallbackImg;
        lightPrevBox.style.display = 'block';
    } else if (lightPrevBox) {
        lightPrevBox.style.display = 'none';
        if (lightPrevImg) lightPrevImg.src = '';
    }

    const darkPrevBox = document.getElementById('hero-dark-prev-box');
    const darkPrevImg = document.getElementById('hero-dark-prev-img');
    if (heroDark && darkPrevBox && darkPrevImg) {
        const resDark = resolveAdminImageUrl(heroDark);
        darkPrevImg.onerror = () => { if (!darkPrevImg.dataset.failed) { darkPrevImg.dataset.failed = '1'; darkPrevImg.onerror = null; darkPrevImg.src = fallbackImg; } };
        darkPrevImg.src = resDark || fallbackImg;
        darkPrevBox.style.display = 'block';
    } else if (darkPrevBox) {
        darkPrevBox.style.display = 'none';
        if (darkPrevImg) darkPrevImg.src = '';
    }

    // Explicitly update labels and required status for LUMO vs other categories
    const isLumo = (category?.name || '').toLowerCase() === 'lumo' || (category?.slug || '').toLowerCase() === 'lumo' || expCode === 'glow';
    updateCategoryMediaLabels(isLumo);

    container.style.display = 'block';
}

async function saveCategoryForm() {
    const name = document.getElementById('cat-name').value.trim();
    const slug = document.getElementById('cat-slug').value.trim() || name.toLowerCase().replace(/\s+/g, '-');
    const desc = document.getElementById('cat-desc').value.trim();
    const imageUrl = document.getElementById('cat-image')?.value.trim() || null;

    if (!name) {
        showToast("Category name is required!", "error");
        return;
    }

    let finalImageUrl = imageUrl;
    if (editingCategoryId && !finalImageUrl) {
        const existingCat = categories.find(c => String(c.id) === String(editingCategoryId));
        if (existingCat && existingCat.image_url) {
            finalImageUrl = existingCat.image_url;
        }
    }

    const experienceCode = document.getElementById('cat-experience-type')?.value || 'normal';
    let experienceSettings = null;
    if (experienceCode === 'glow') {
        experienceSettings = {
            glow_color: document.getElementById('cat-glow-color')?.value.trim() || '#00ffcc',
            animation: document.getElementById('cat-glow-animation')?.value || 'pulse',
            intensity: parseFloat(document.getElementById('cat-glow-intensity')?.value) || 0.8,
            dark_mode_enabled: document.getElementById('cat-dark-mode')?.checked ?? true
        };
    }

    const heroLight = document.getElementById('cat-hero-light')?.value.trim() || null;
    const heroDark = document.getElementById('cat-hero-dark')?.value.trim() || null;

    const isLumo = name.toLowerCase() === 'lumo' || slug.toLowerCase() === 'lumo' || experienceCode === 'glow';
    if (isLumo && (!heroLight || !heroDark)) {
        showToast("LUMO category requires both Light Mode (Daytime) and Dark Mode (Night) images!", "error");
        return;
    }

    const saveBtn = document.getElementById('save-cat-btn');
    const originalText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }

    const payload = {
        name,
        slug,
        description: desc,
        image_url: finalImageUrl,
        active: 1,
        experience_code: experienceCode,
        experience_settings: experienceSettings,
        hsn_code: document.getElementById('cat-hsn-code')?.value.trim() ?? '',
        gst_rate: document.getElementById('cat-gst-rate')?.value.trim() ?? '',
        hero_light: heroLight,
        hero_dark: heroDark,
        media: {
            hero_light: heroLight,
            hero_dark: heroDark
        }
    };

    try {
        if (editingCategoryId) {
            await apiClient.put(`/admin/categories/${editingCategoryId}`, payload);
            showToast(`Category '${name}' updated.`);
        } else {
            await apiClient.post('/admin/categories', payload);
            showToast(`Category '${name}' created.`);
        }
        document.getElementById('category-form-container').style.display = 'none';
        await refreshCategoriesFromAPI();
        await refreshAuditLogsFromAPI();
    } catch (err) {
        showToast(`Error saving category: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = originalText || "SAVE CATEGORY"; }
    }
}

async function deleteCategory(categoryId) {
    const cat = categories.find(c => String(c.id) === String(categoryId));
    if (!cat) return;

    showConfirmModal("DELETE CATEGORY", `Delete category '${cat.name}'?`, async () => {
        try {
            await apiClient.delete(`/admin/categories/${categoryId}`);
            showToast(`Category '${cat.name}' deleted.`);
            await refreshCategoriesFromAPI();
        } catch (err) {
            const isConflict = err.status === 409 || err.statusCode === 409 || (err.message && (err.message.includes('active product') || err.message.includes('reassign')));
            if (isConflict) {
                const otherCats = categories.filter(c => String(c.id) !== String(categoryId));
                if (otherCats.length === 0) {
                    showToast(`Cannot delete category: ${err.message}`, 'error');
                    return;
                }
                const catList = otherCats.map(c => `[ID ${c.id}] ${c.name}`).join('\n');
                const targetId = prompt(
                    `Category '${cat.name}' contains active products.\n\nTo proceed, enter the ID of a category to reassign them to:\n\n${catList}`
                );
                if (targetId && targetId.trim()) {
                    try {
                        await apiClient.delete(`/admin/categories/${categoryId}?reassign_to_category_id=${encodeURIComponent(targetId.trim())}`);
                        showToast(`Products reassigned and category '${cat.name}' deleted.`);
                        await refreshCategoriesFromAPI();
                        await refreshProductsFromAPI();
                    } catch (reassignErr) {
                        showToast(`Error during reassignment: ${reassignErr.message}`, 'error');
                    }
                }
            } else {
                showToast(`Error deleting category: ${err.message}`, 'error');
            }
        }
    });
}

// =============================================================================
// 4. PRINT-ON-DEMAND PRODUCTION QUEUE
// =============================================================================

function renderProductionQueueTabs() {
    const container = document.getElementById('production-status-tabs');
    if (!container) return;

    const tabs = ["All", ...PRODUCTION_STAGES];
    container.innerHTML = tabs.map(tab => {
        let count = 0;
        if (tab === "All") {
            count = productionQueueItems.length;
        } else {
            count = productionQueueItems.filter(i => {
                const uiStatus = BACKEND_TO_UI_PROD_STATUS[i.production_status] || i.production_status;
                return uiStatus === tab;
            }).length;
        }

        const isSelected = activeProductionTab === tab;
        return `
            <button class="retro-btn order-tab-btn ${isSelected ? 'active' : ''} prod-queue-tab-btn" data-tab="${tab}">
                ${tab.toUpperCase()} (${count})
            </button>
        `;
    }).join('');

    container.querySelectorAll('.prod-queue-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            activeProductionTab = btn.getAttribute('data-tab');
            renderProductionQueueTabs();
            renderProductionQueueTable();
        });
    });
}

function derivePrintAndCutBadges(stage) {
    let printBadge = '<span class="status-badge status-upcoming">PENDING</span>';
    let cutBadge = '<span class="status-badge status-inactive">WAITING</span>';

    if (stage === 'Printing') {
        printBadge = '<span class="status-badge" style="background:#2563eb; color:#fff;">PRINTING</span>';
        cutBadge = '<span class="status-badge status-inactive">WAITING</span>';
    } else if (stage === 'Printed') {
        printBadge = '<span class="status-badge status-live">PRINTED</span>';
        cutBadge = '<span class="status-badge status-upcoming">READY</span>';
    } else if (stage === 'Cutting') {
        printBadge = '<span class="status-badge status-live">PRINTED</span>';
        cutBadge = '<span class="status-badge" style="background:#7c3aed; color:#fff;">CUTTING</span>';
    } else if (['Cut', 'Ready to Pack', 'Packed'].includes(stage)) {
        printBadge = '<span class="status-badge status-live">PRINTED</span>';
        cutBadge = '<span class="status-badge status-live">CUT</span>';
    }
    return { printBadge, cutBadge };
}

function renderProductionQueueTable() {
    const tbody = document.getElementById('production-tbody');
    if (!tbody) return;

    const searchQuery = (document.getElementById('prod-queue-search')?.value || '').toLowerCase().trim();

    const filtered = productionQueueItems.filter(row => {
        const stage = BACKEND_TO_UI_PROD_STATUS[row.production_status] || row.production_status || 'Ready to Print';
        const matchesTab = activeProductionTab === "All" || stage === activeProductionTab;
        const matchesSearch = !searchQuery ||
            (row.admin_id || '').toLowerCase().includes(searchQuery) ||
            (row.admin_product_id_snapshot || '').toLowerCase().includes(searchQuery) ||
            (row.order_id || '').toLowerCase().includes(searchQuery) ||
            (row.order_number || '').toLowerCase().includes(searchQuery) ||
            (row.product_name || '').toLowerCase().includes(searchQuery) ||
            (row.customer_name || '').toLowerCase().includes(searchQuery);
        return matchesTab && matchesSearch;
    });

    tbody.innerHTML = filtered.map(row => {
        const itemKey = row.order_item_id || row.id;
        const stage = BACKEND_TO_UI_PROD_STATUS[row.production_status] || row.production_status || 'Ready to Print';
        const isChecked = selectedProductionItemIds.includes(String(itemKey));
        const { printBadge, cutBadge } = derivePrintAndCutBadges(stage);

        let variantText = '';
        if (row.variant_options) {
            if (typeof row.variant_options === 'object') {
                variantText = Object.entries(row.variant_options).map(([k, v]) => `${k}: ${v}`).join(', ');
            } else {
                variantText = String(row.variant_options);
            }
        }

        return `
            <tr>
                <td><input type="checkbox" class="prod-queue-item-chk" data-id="${itemKey}" ${isChecked ? 'checked' : ''}></td>
                <td><strong class="admin-id-highlight">${row.order_number || row.order_id}</strong></td>
                <td><strong>${row.customer_name || 'Customer'}</strong>${row.customer_phone ? `<br><small style="color:#666;">${row.customer_phone}</small>` : ''}</td>
                <td><span class="admin-id-highlight">${row.admin_product_id_snapshot || row.admin_id || row.sku || 'CK-001'}</span></td>
                <td><strong>${row.product_name}</strong>${variantText ? `<br><small style="color:#666;">${variantText}</small>` : ''}</td>
                <td><strong>x${row.quantity}</strong></td>
                <td>${printBadge}</td>
                <td>${cutBadge}</td>
                <td>
                    <select class="retro-input prod-stage-select" data-id="${itemKey}" style="padding:2px 4px; font-size:0.75rem;">
                        ${PRODUCTION_STAGES.map(st => `<option value="${st}" ${st === stage ? 'selected' : ''}>${st}</option>`).join('')}
                    </select>
                </td>
                <td><span class="status-badge status-live">${row.fulfillment_status || 'CONFIRMED'}</span></td>
                <td><small>${row.created_at ? new Date(row.created_at).toLocaleDateString() : '-'}</small></td>
                <td>
                    <button class="retro-btn adv-prod-stage-btn" data-id="${itemKey}" style="padding:2px 6px; font-size:0.75rem; background:#2563eb; color:#fff;">ADVANCE →</button>
                </td>
            </tr>
        `;
    }).join('') || '<tr><td colspan="12">No POD production items found.</td></tr>';

    tbody.querySelectorAll('.prod-queue-item-chk').forEach(chk => {
        chk.addEventListener('change', () => {
            const id = chk.getAttribute('data-id');
            if (chk.checked) {
                if (!selectedProductionItemIds.includes(id)) selectedProductionItemIds.push(id);
            } else {
                selectedProductionItemIds = selectedProductionItemIds.filter(item => item !== id);
            }
        });
    });

    tbody.querySelectorAll('.prod-stage-select').forEach(sel => {
        sel.addEventListener('change', async (e) => {
            const itemId = sel.getAttribute('data-id');
            const newUIStage = e.target.value;
            const machineStatus = UI_TO_BACKEND_PROD_STATUS[newUIStage] || newUIStage.toUpperCase();
            try {
                await apiClient.put(`/admin/production/queue/items/${itemId}/status`, { status: machineStatus });
                showToast(`Production stage updated to ${newUIStage}`);
                await refreshProductionQueueFromAPI();
            } catch (err) {
                showToast(`Error updating stage: ${err.message}`, 'error');
            }
        });
    });

    tbody.querySelectorAll('.adv-prod-stage-btn').forEach(btn => {
        btn.addEventListener('click', () => advanceProductionItemStage(btn.getAttribute('data-id')));
    });
}

async function advanceProductionItemStage(itemId) {
    let targetItem = null;
    productionQueueItems.forEach(i => {
        if (String(i.order_item_id) === String(itemId) || String(i.id) === String(itemId)) {
            targetItem = i;
        }
    });

    if (!targetItem) return;

    const currentStage = BACKEND_TO_UI_PROD_STATUS[targetItem.production_status] || targetItem.production_status || 'Ready to Print';
    const currentIdx = PRODUCTION_STAGES.indexOf(currentStage);
    const nextIdx = Math.min(PRODUCTION_STAGES.length - 1, currentIdx < 1 ? 1 + 1 : currentIdx + 1);
    const nextStageUI = PRODUCTION_STAGES[nextIdx];
    const machineStatus = UI_TO_BACKEND_PROD_STATUS[nextStageUI] || nextStageUI.toUpperCase();

    try {
        await apiClient.put(`/admin/production/queue/items/${targetItem.order_item_id || itemId}/status`, { status: machineStatus });
        showToast(`Production updated to ${nextStageUI}.`);
        await Promise.all([refreshProductionQueueFromAPI(), refreshOrdersFromAPI()]);
    } catch (err) {
        showToast(`Error updating production status: ${err.message}`, 'error');
    }
}

async function applyBatchProductionStatus(newUIStatus) {
    if (selectedProductionItemIds.length === 0) {
        showToast("Select at least one production item first!", "error");
        return;
    }

    const machineStatus = UI_TO_BACKEND_PROD_STATUS[newUIStatus] || newUIStatus.toUpperCase();
    let updatedCount = 0;

    for (const itemId of selectedProductionItemIds) {
        try {
            await apiClient.put(`/admin/production/queue/items/${itemId}/status`, { status: machineStatus });
            updatedCount++;
        } catch (err) {
            console.error(`[Batch Production Error] Item ${itemId}:`, err.message);
        }
    }

    selectedProductionItemIds = [];
    showToast(`Updated ${updatedCount} production items to ${newUIStatus}.`);
    await Promise.all([refreshProductionQueueFromAPI(), refreshOrdersFromAPI()]);
}

// =============================================================================
// 5. ORDERS & FULFILLMENT MANAGEMENT
// =============================================================================

function renderOrderStatusTabs() {
    const container = document.getElementById('order-status-tabs');
    if (!container) return;

    const tabs = ["All", ...CANONICAL_ORDER_STATUSES];
    container.innerHTML = tabs.map(tab => {
        let count = 0;
        if (tab === "All") {
            count = orders.length;
        } else {
            count = orders.filter(o => o.status === tab).length;
        }

        return `
            <button class="retro-btn order-tab-btn ${activeOrderTab === tab ? 'active' : ''}" data-tab="${tab}" style="padding:4px 10px; font-size:0.75rem;">
                ${tab.toUpperCase()} (${count})
            </button>
        `;
    }).join('');

    container.querySelectorAll('.order-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            activeOrderTab = btn.getAttribute('data-tab');
            renderOrderStatusTabs();
            renderOrdersTable();
        });
    });
}

function renderOrdersTable() {
    const tbody = document.getElementById('orders-tbody');
    if (!tbody) return;

    const searchQuery = (document.getElementById('order-search-input')?.value || '').toLowerCase().trim();

    const filtered = orders.filter(o => {
        const matchesTab = activeOrderTab === "All" || o.status === activeOrderTab;
        const matchesSearch = !searchQuery ||
            o.order_id.toLowerCase().includes(searchQuery) ||
            o.customer_name.toLowerCase().includes(searchQuery) ||
            (o.email || '').toLowerCase().includes(searchQuery) ||
            (o.phone || '').toLowerCase().includes(searchQuery);
        return matchesTab && matchesSearch;
    });

    tbody.innerHTML = filtered.map(o => `
        <tr>
            <td><strong class="admin-id-highlight">${o.order_id}</strong></td>
            <td>
                <a href="#" class="view-cust-link" data-id="${o.order_id}" style="color:#000; font-weight:bold; text-decoration:underline;">${escapeHtml(o.customer_name)}</a>
                ${o.phone ? `<br><small style="color:#555;">📞 ${escapeHtml(o.phone)}</small>` : (o.email ? `<br><small style="color:#666;">${escapeHtml(o.email)}</small>` : '')}
            </td>
            <td><strong>₹${o.total_price}</strong></td>
            <td><span class="status-badge ${o.payment_status === 'Paid' ? 'status-live' : 'status-upcoming'}">${o.payment_status}</span></td>
            <td><span class="status-badge status-upcoming">${o.status}</span></td>
            <td><span class="status-badge ${o.shipping_status === 'Shipped' ? 'status-shipped' : 'status-inactive'}">${o.shipping_status}</span></td>
            <td><small>${new Date(o.created_at).toLocaleString()}</small></td>
            <td>
                <button class="retro-btn view-order-btn" data-id="${o.order_id}" style="padding:2px 8px; font-size:0.75rem;">VIEW DETAILS →</button>
            </td>
        </tr>
    `).join('') || '<tr><td colspan="8">No orders found.</td></tr>';

    tbody.querySelectorAll('.view-order-btn').forEach(btn => {
        btn.addEventListener('click', () => openOrderDetailModal(btn.getAttribute('data-id')));
    });

    tbody.querySelectorAll('.view-cust-link').forEach(link => {
        link.addEventListener('click', (e) => {
            e.preventDefault();
            const orderId = link.getAttribute('data-id');
            const o = orders.find(ord => ord.order_id === orderId);
            if (o) openCustomerModal(o);
        });
    });
}

function resolveOrderStoreId(order, fallbackStoreId) {
    const hasExplicitStoreId = order && order.store_id !== undefined && order.store_id !== null && order.store_id !== '';
    const raw = hasExplicitStoreId ? parseInt(order.store_id, 10) : parseInt(fallbackStoreId, 10);
    return raw === 2 ? 2 : 1;
}

function formatShiprocketPanelTitle(storeId) {
    const resolvedStoreId = parseInt(storeId, 10) === 2 ? 2 : 1;
    const storeName = resolvedStoreId === 2 ? 'THE MARSHANS' : 'CHIPAKK';
    return `🚀 SHIPROCKET DISPATCH & LOGISTICS (STORE ${resolvedStoreId} · ${storeName})`;
}

async function openOrderDetailModal(orderId) {
    const requestStoreId = parseInt(apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1, 10) || 1;
    const reqSeq = ++activeOrderDetailRequestSeq;
    const reqSwitchSeq = activeStoreSwitchSeq;
    let o = orders.find(ord => ord.order_id === orderId || String(ord.id) === String(orderId));
    if (String(orderId).startsWith('CF-') || (o && (o.is_custom_forge || String(o.order_id).startsWith('CF-')))) {
        return openCustomForgeDetailModal(orderId);
    }
    if (o && o.store_id !== undefined && o.store_id !== null && resolveOrderStoreId(o, requestStoreId) !== requestStoreId) {
        showToast('Order belongs to another store', 'error');
        return;
    }
    activeOrderViewing = o || { id: orderId, order_id: orderId, store_id: requestStoreId, items: [] };

    const modal = document.getElementById('order-detail-modal');
    if (!modal) return;

    if (o) renderOrderDetailModalContent(o);
    modal.style.display = 'flex';
    if (isLocalDevPreviewActive && isLocalDevHost()) {
        return;
    }

    // Fetch fresh database order details including line items, images, tracking & breakdown
    try {
        const fetchId = o ? o.id : orderId;
        const res = await apiClient.get(`/admin/orders/${fetchId}`);
        const currentStoreId = parseInt(apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1, 10) || 1;
        if (
            reqSeq !== activeOrderDetailRequestSeq
            || reqSwitchSeq !== activeStoreSwitchSeq
            || currentStoreId !== requestStoreId
            || !activeOrderViewing
        ) {
            return;
        }
        const freshOrder = res?.data || res;
        if (freshOrder && (freshOrder.id || freshOrder.order_number)) {
            if (freshOrder.store_id !== undefined && freshOrder.store_id !== null && resolveOrderStoreId(freshOrder, currentStoreId) !== currentStoreId) {
                modal.style.display = 'none';
                activeOrderViewing = null;
                showToast('Order belongs to another store', 'error');
                return;
            }
            const normalized = normalizeOrder(freshOrder);
            if (Array.isArray(freshOrder.items)) {
                normalized.items = freshOrder.items.map(it => {
                    const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
                    let itemImg = it.img || it.product_image || ADMIN_IMAGE_PLACEHOLDER;
                    if (itemImg && !itemImg.startsWith('http') && !itemImg.startsWith('//') && !itemImg.startsWith('data:')) {
                        itemImg = apiHost + itemImg;
                    }
                    let variantStr = 'Standard';
                    if (it.variant_options) {
                        if (typeof it.variant_options === 'object') {
                            variantStr = Object.entries(it.variant_options).map(([k, v]) => `${k}: ${v}`).join(', ');
                        } else {
                            variantStr = String(it.variant_options);
                        }
                    }
                    return {
                        ...it,
                        item_id: it.id,
                        order_item_id: it.id,
                        admin_id: it.admin_product_id_snapshot || it.sku || 'CK-001',
                        title: it.product_name,
                        variant: variantStr,
                        qty: it.quantity,
                        unit_price: currentStoreId === 2 ? Math.round((parseInt(it.unit_price, 10) || 0) / 100) : (parseInt(it.unit_price, 10) || 0),
                        total_price: currentStoreId === 2 ? Math.round((parseInt(it.total_price, 10) || 0) / 100) : (parseInt(it.total_price, 10) || 0),
                        production_status: BACKEND_TO_UI_PROD_STATUS[it.production_status] || it.production_status || 'Ready to Print',
                        img: itemImg,
                        custom_designs: it.custom_designs || []
                    };
                });
            }
            activeOrderViewing = normalized;
            renderOrderDetailModalContent(normalized);
        }
    } catch (err) {
        console.warn('[Fetch Fresh Order Error]', err.message);
    }
}

async function runAdminOrderAction(btn, endpoint, payload, successMessage, onDone) {
    if (!btn) return;
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'PROCESSING...';
    try {
        const res = await apiClient.post(endpoint, payload || {});
        const data = res?.data || res;
        showToast(typeof successMessage === 'function' ? successMessage(data) : successMessage);
        if (typeof onDone === 'function') await onDone(data);
    } catch (err) {
        showToast(`Action failed: ${err.message}`, 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = origText;
    }
}

function bindShiprocketAndRefundControls({ prefix, order, isCustomForge, activeStoreId, onRefresh }) {
    const orderKey = order.id || order.order_id || order.order_number;
    const orderLabel = order.order_number || order.order_id || `#${order.id}`;
    const apiPrefix = isCustomForge ? `/admin/custom-forge/orders/${orderKey}` : `/admin/orders/${orderKey}`;

    const payStatusLower = String(order.payment_status || '').toLowerCase();
    const payMethodUpper = String(order.payment_method || '').toUpperCase();
    const refundBtn = document.getElementById(`${prefix === 'ord' ? 'ord' : 'cf'}-issue-refund-btn`);
    const refundMetaEl = document.getElementById(`${prefix === 'ord' ? 'ord-detail' : 'cf-detail'}-refund-meta`);

    if (refundMetaEl) {
        if (order.refund_status || order.refund_id) {
            const refAmt = order.refund_amount_rupees ? `₹${order.refund_amount_rupees}` : '';
            const refIdStr = order.refund_id ? `ID: ${escapeHtml(order.refund_id)}` : '';
            refundMetaEl.innerHTML = `Refund: <span>${escapeHtml(String(order.refund_status || 'initiated').toUpperCase())}</span> ${[refAmt, refIdStr].filter(Boolean).join(' · ')}`;
            refundMetaEl.style.display = 'block';
        } else {
            refundMetaEl.style.display = 'none';
        }
    }

    if (refundBtn) {
        const canRefund = payStatusLower === 'paid' && payMethodUpper !== 'COD';
        refundBtn.style.display = canRefund ? 'inline-block' : 'none';
        refundBtn.onclick = () => {
            showConfirmModal(
                'Issue Razorpay Refund?',
                `Initiate full Razorpay refund for paid online order ${orderLabel} (₹${order.total_price_rupees !== undefined ? order.total_price_rupees : order.total_price})? Unshipped Shiprocket shipments will be cancelled automatically.`,
                async () => {
                    await runAdminOrderAction(
                        refundBtn,
                        `${apiPrefix}/refund`,
                        { is_custom_forge: isCustomForge, reason: 'Admin requested refund' },
                        (d) => `Refund ${d?.refund_id || 'initiated'} (${d?.refund_status || 'processed'}) for ${orderLabel}`,
                        onRefresh
                    );
                }
            );
        };
    }

    const panel = document.getElementById(`${prefix}-shiprocket-ops-panel`);
    if (!panel) return;

    const resolvedStoreId = resolveOrderStoreId(order, activeStoreId ?? (isCustomForge ? 2 : 1));

    // Show unified Ready to Ship + Logistics panel for BOTH Store 1 (CHIPAKK) & Store 2 (THE MARSHANS)
    panel.style.display = 'block';

    const panelTitle = document.getElementById(`${prefix}-sr-panel-title`);
    if (panelTitle) {
        panelTitle.textContent = formatShiprocketPanelTitle(resolvedStoreId);
    }

    const statusBadge = document.getElementById(`${prefix}-sr-status-badge`);
    const metaGrid = document.getElementById(`${prefix}-sr-meta-grid`);
    const gateNote = document.getElementById(`${prefix}-sr-gate-note`);

    const srOrderId = order.shiprocket_order_id || null;
    const srShipmentId = order.shiprocket_shipment_id || null;
    const awb = order.awb_code || order.tracking_no || null;
    const courier = order.courier_name || order.courier || null;
    const srStatus = order.shiprocket_status || (srOrderId ? 'CREATED (AWAITING AWB/PICKUP)' : (order.ready_to_ship_approved ? 'READY TO SHIP APPROVED' : 'AWAITING READY TO SHIP'));
    const pickupStatus = order.pickup_status || (srShipmentId ? 'not_scheduled' : '-');
    const pickupDate = order.pickup_scheduled_date || order.ship_date || '-';
    const isRtsApproved = Boolean(Number(order.ready_to_ship_approved) === 1 || order.ready_to_ship_approved === true);

    if (statusBadge) {
        statusBadge.textContent = String(srStatus).replace(/_/g, ' ').toUpperCase();
        statusBadge.style.background = srStatus === 'DELIVERED' ? '#dcfce7' : (srStatus === 'CANCELLED' ? '#fee2e2' : '#dbeafe');
        statusBadge.style.color = srStatus === 'DELIVERED' ? '#166534' : (srStatus === 'CANCELLED' ? '#991b1b' : '#1e40af');
    }

    if (metaGrid) {
        const verifiedDims = typeof order.verified_dimensions_cm === 'string'
            ? (() => { try { return JSON.parse(order.verified_dimensions_cm); } catch (_) { return null; } })()
            : order.verified_dimensions_cm;
        const verifiedMeta = isRtsApproved
            ? `✅ ${escapeHtml(order.ready_to_ship_approved_by || 'Staff')} (${escapeHtml(order.verified_weight_grams || '-')}g · ${verifiedDims ? `${verifiedDims.length}x${verifiedDims.breadth}x${verifiedDims.height}cm` : '-'})`
            : 'Pending QC + Physical Packing';
        metaGrid.innerHTML = `
            <div><strong>Ready to Ship:</strong> ${verifiedMeta}</div>
            <div><strong>Provider:</strong> ${escapeHtml((order.carrier_provider || 'shiprocket').toUpperCase())}</div>
            <div><strong>SR Order ID:</strong> <span style="font-family:monospace;">${escapeHtml(srOrderId || '-')}</span></div>
            <div><strong>Shipment ID:</strong> <span style="font-family:monospace;">${escapeHtml(srShipmentId || '-')}</span></div>
            <div><strong>AWB Code:</strong> <span style="font-family:monospace;">${escapeHtml(awb || 'Not Assigned')}</span></div>
            <div><strong>Courier:</strong> ${escapeHtml(courier || '-')}</div>
            <div><strong>Pickup Status:</strong> ${escapeHtml(String(pickupStatus).replace(/_/g, ' ').toUpperCase())}</div>
            <div><strong>Pickup Date:</strong> ${escapeHtml(pickupDate ? String(pickupDate).slice(0, 16) : '-')}</div>
        `;
    }

    // Unified Ready to Ship Approval & Physical Measurement Box
    let rtsBox = document.getElementById(`${prefix}-rts-approval-box`);
    if (!rtsBox) {
        rtsBox = document.createElement('div');
        rtsBox.id = `${prefix}-rts-approval-box`;
        rtsBox.style.cssText = 'margin:10px 0; padding:10px; background:#fff; border:1px solid #cbd5e1; border-radius:6px;';
        metaGrid?.insertAdjacentElement('afterend', rtsBox);
    }

    if (isRtsApproved) {
        rtsBox.innerHTML = `<div style="font-size:0.78rem; color:#166534; font-weight:700;">✅ Ready to Ship Verified &amp; Approved — Physical weight &amp; dimensions locked for dispatch.</div>`;
    } else if (payStatusLower === 'failed' || payStatusLower === 'refunded') {
        rtsBox.innerHTML = `<div style="font-size:0.78rem; color:#991b1b; font-weight:700;">⚠️ Payment is '${escapeHtml(payStatusLower)}' — shipment approval blocked.</div>`;
    } else {
        const profiles = Array.isArray(window.__logisticsPackagingProfiles) ? window.__logisticsPackagingProfiles : [];
        const profOpts = ['<option value="">Select Preset (ESTIMATED only — weigh physically below)</option>']
            .concat(profiles.map((p) => `<option value="${escapeHtml(p.id)}" data-w="${escapeHtml(p.default_total_weight_grams)}" data-l="${escapeHtml(p.length_cm)}" data-b="${escapeHtml(p.breadth_cm)}" data-h="${escapeHtml(p.height_cm)}">${escapeHtml(p.name)} [EST: ${escapeHtml(p.default_total_weight_grams)}g · ${escapeHtml(p.length_cm)}x${escapeHtml(p.breadth_cm)}x${escapeHtml(p.height_cm)}cm]</option>`))
            .join('');
        rtsBox.innerHTML = `
            <div style="font-size:0.76rem; font-weight:900; text-transform:uppercase; margin-bottom:6px;">Physical Packing &amp; Ready-to-Ship Approval</div>
            <div style="margin-bottom:6px;">
                <select id="${prefix}-rts-profile" class="retro-input" style="width:100%; padding:4px 6px; font-size:0.74rem;">${profOpts}</select>
            </div>
            <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(85px,1fr)); gap:6px; margin-bottom:8px;">
                <label style="font-size:0.7rem; font-weight:700;">Wt (g)<input type="number" id="${prefix}-rts-w" class="retro-input" value="500" min="10" style="width:100%; padding:4px;" /></label>
                <label style="font-size:0.7rem; font-weight:700;">L (cm)<input type="number" id="${prefix}-rts-l" class="retro-input" value="18" min="1" step="0.1" style="width:100%; padding:4px;" /></label>
                <label style="font-size:0.7rem; font-weight:700;">B (cm)<input type="number" id="${prefix}-rts-b" class="retro-input" value="15" min="1" step="0.1" style="width:100%; padding:4px;" /></label>
                <label style="font-size:0.7rem; font-weight:700;">H (cm)<input type="number" id="${prefix}-rts-h" class="retro-input" value="15" min="1" step="0.1" style="width:100%; padding:4px;" /></label>
                <label style="font-size:0.7rem; font-weight:700;">Parcels<input type="number" id="${prefix}-rts-parcels" class="retro-input" value="1" min="1" max="10" style="width:100%; padding:4px;" /></label>
            </div>
            <div style="display:flex; flex-direction:column; gap:4px; font-size:0.74rem; margin-bottom:8px;">
                <label><input type="checkbox" id="${prefix}-rts-qc" /> QC Passed (product inspected)</label>
                <label><input type="checkbox" id="${prefix}-rts-packed" /> Physically Packed in protective parcel</label>
                <label><input type="checkbox" id="${prefix}-rts-measured" /> <strong>Verified physical measurements</strong> (weighed &amp; measured after packing — not estimated preset)</label>
            </div>
            <button type="button" id="${prefix}-rts-approve-btn" class="retro-btn" style="padding:6px 12px; font-size:0.76rem; background:#15803d; color:#fff; width:100%;">✅ READY TO SHIP (APPROVE)</button>
        `;
        const profSel = document.getElementById(`${prefix}-rts-profile`);
        profSel?.addEventListener('change', () => {
            const opt = profSel.options[profSel.selectedIndex];
            if (opt && opt.value) {
                const wEl = document.getElementById(`${prefix}-rts-w`);
                const lEl = document.getElementById(`${prefix}-rts-l`);
                const bEl = document.getElementById(`${prefix}-rts-b`);
                const hEl = document.getElementById(`${prefix}-rts-h`);
                if (wEl) wEl.value = opt.getAttribute('data-w') || '500';
                if (lEl) lEl.value = opt.getAttribute('data-l') || '18';
                if (bEl) bEl.value = opt.getAttribute('data-b') || '15';
                if (hEl) hEl.value = opt.getAttribute('data-h') || '15';
            }
        });
        const approveBtn = document.getElementById(`${prefix}-rts-approve-btn`);
        approveBtn?.addEventListener('click', async () => {
            const qc = document.getElementById(`${prefix}-rts-qc`)?.checked;
            const pk = document.getElementById(`${prefix}-rts-packed`)?.checked;
            const ms = document.getElementById(`${prefix}-rts-measured`)?.checked;
            if (!qc || !pk || !ms) {
                showToast('Confirm QC passed, physically packed, and physically measured checkboxes before approving Ready to Ship.', 'error');
                return;
            }
            await runAdminOrderAction(
                approveBtn,
                '/admin/logistics/ready-to-ship',
                {
                    order_id: order.id || order.order_id,
                    is_custom_forge: isCustomForge,
                    qc_passed: true,
                    physically_packed: true,
                    measurement_source: 'verified_physical',
                    weight_grams: parseInt(document.getElementById(`${prefix}-rts-w`)?.value || '0', 10),
                    length_cm: Number(document.getElementById(`${prefix}-rts-l`)?.value || 0),
                    breadth_cm: Number(document.getElementById(`${prefix}-rts-b`)?.value || 0),
                    height_cm: Number(document.getElementById(`${prefix}-rts-h`)?.value || 0),
                    packaging_profile_id: profSel?.value ? parseInt(profSel.value, 10) : null,
                    parcel_count: parseInt(document.getElementById(`${prefix}-rts-parcels`)?.value || '1', 10)
                },
                (d) => `Ready to Ship approved (${d?.parcel_count || 1} parcel(s))`,
                () => {
                    if (typeof refreshLogisticsWorkspaceFromAPI === 'function') refreshLogisticsWorkspaceFromAPI();
                    if (typeof onRefresh === 'function') onRefresh();
                }
            );
        });
    }

    const cfProdStatus = String(order.production_status || '').toLowerCase();
    const isCfReady = !isCustomForge || ['ready_to_ship', 'shipped', 'delivered'].includes(cfProdStatus);
    if (gateNote) {
        if (!isRtsApproved && !srOrderId) {
            gateNote.style.display = 'block';
            gateNote.textContent = isCustomForge && !isCfReady
                ? `Custom Forge protection: Order is at '${cfProdStatus || 'order_placed'}'. Advance to READY TO SHIP + confirm verified packing measurements above.`
                : 'Shipment gate: Order requires Ready to Ship approval above before any courier shipment can be created.';
        } else {
            gateNote.style.display = 'none';
        }
    }

    const dispatchBtn = document.getElementById(`${prefix}-sr-dispatch-btn`);
    const awbBtn = document.getElementById(`${prefix}-sr-awb-btn`);
    const pickupBtn = document.getElementById(`${prefix}-sr-pickup-btn`);
    const labelBtn = document.getElementById(`${prefix}-sr-label-btn`);
    const manifestBtn = document.getElementById(`${prefix}-sr-manifest-btn`);
    const trackBtn = document.getElementById(`${prefix}-sr-track-btn`);
    const cancelBtn = document.getElementById(`${prefix}-sr-cancel-btn`);
    const labelLink = document.getElementById(`${prefix}-sr-label-link`);
    const manifestLink = document.getElementById(`${prefix}-sr-manifest-link`);

    if (dispatchBtn) {
        dispatchBtn.disabled = Boolean(srOrderId) || !isRtsApproved || !isCfReady || payStatusLower === 'refunded';
        dispatchBtn.onclick = () => runAdminOrderAction(
            dispatchBtn,
            `${apiPrefix}/shiprocket-dispatch`,
            { is_custom_forge: isCustomForge },
            (d) => `Dispatched to Shiprocket (SR Order #${d?.shiprocket_order_id || 'Synced'})`,
            onRefresh
        );
    }
    if (awbBtn) {
        awbBtn.disabled = !srShipmentId || Boolean(awb);
        awbBtn.onclick = () => runAdminOrderAction(
            awbBtn,
            `${apiPrefix}/shiprocket-awb`,
            { is_custom_forge: isCustomForge },
            (d) => `AWB assigned: ${d?.awb_code || 'OK'}`,
            onRefresh
        );
    }
    if (pickupBtn) {
        pickupBtn.disabled = !srShipmentId || !awb;
        pickupBtn.onclick = () => runAdminOrderAction(
            pickupBtn,
            `${apiPrefix}/shiprocket-pickup`,
            { is_custom_forge: isCustomForge },
            (d) => `Pickup scheduled (${d?.pickup_scheduled_date || 'Requested'})`,
            onRefresh
        );
    }
    if (labelBtn) {
        labelBtn.disabled = !srShipmentId;
        labelBtn.onclick = () => runAdminOrderAction(
            labelBtn,
            `${apiPrefix}/shiprocket-label`,
            { is_custom_forge: isCustomForge },
            (d) => d?.label_url ? 'Shipping label generated' : 'Label request completed',
            onRefresh
        );
    }
    if (manifestBtn) {
        manifestBtn.disabled = !srShipmentId;
        manifestBtn.onclick = () => runAdminOrderAction(
            manifestBtn,
            `${apiPrefix}/shiprocket-manifest`,
            { is_custom_forge: isCustomForge },
            (d) => d?.manifest_url ? 'Manifest generated' : 'Manifest request completed',
            onRefresh
        );
    }
    if (trackBtn) {
        trackBtn.disabled = !awb;
        trackBtn.onclick = () => runAdminOrderAction(
            trackBtn,
            `${apiPrefix}/shiprocket-track`,
            { is_custom_forge: isCustomForge },
            (d) => `Tracking reconciled: ${d?.current_status || 'Updated'}`,
            onRefresh
        );
    }
    if (cancelBtn) {
        cancelBtn.disabled = !srOrderId || srStatus === 'CANCELLED' || srStatus === 'DELIVERED';
        cancelBtn.onclick = () => {
            showConfirmModal(
                'Cancel Shiprocket Shipment?',
                `Cancel Shiprocket shipment #${srOrderId} for ${orderLabel}?`,
                async () => {
                    await runAdminOrderAction(
                        cancelBtn,
                        `${apiPrefix}/shiprocket-cancel`,
                        { is_custom_forge: isCustomForge, shiprocket_order_id: srOrderId },
                        () => `Shiprocket shipment cancelled for ${orderLabel}`,
                        onRefresh
                    );
                }
            );
        };
    }

    if (labelLink) {
        if (order.label_url) {
            labelLink.style.display = 'inline-block';
            labelLink.href = order.label_url;
        } else {
            labelLink.style.display = 'none';
        }
    }
    if (manifestLink) {
        if (order.manifest_url) {
            manifestLink.style.display = 'inline-block';
            manifestLink.href = order.manifest_url;
        } else {
            manifestLink.style.display = 'none';
        }
    }
}

function renderOrderDetailModalContent(o) {
    const activeStoreId = parseInt(apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1, 10) || 1;
    const resolvedStoreId = resolveOrderStoreId(o, activeStoreId);
    if (o && o.store_id !== undefined && o.store_id !== null && resolvedStoreId !== activeStoreId) {
        const modal = document.getElementById('order-detail-modal');
        if (modal) modal.style.display = 'none';
        activeOrderViewing = null;
        return;
    }
    document.getElementById('ord-detail-title').textContent = `[ORDER DETAILS: ${o.order_id}]`;
    document.getElementById('ord-detail-date').textContent = `Placed on: ${new Date(o.created_at).toLocaleString()}`;

    const rawAddr = o.shipping_address;
    let addr = rawAddr;
    if (typeof addr === 'string') {
        try { addr = JSON.parse(addr); } catch (_) {}
    }
    if (typeof addr === 'string') {
        try { addr = JSON.parse(addr); } catch (_) {}
    }

    const recipientName = (addr && typeof addr === 'object' && (addr.name || addr.recipient_name)) || o.recipient_name || o.customer_name || 'Customer';
    const recipientPhone = (addr && typeof addr === 'object' && (addr.phone || addr.recipient_phone)) || o.recipient_phone || o.phone || '';

    const custName = o.customer_name || recipientName || 'Customer';
    const custEmail = o.email || (addr && typeof addr === 'object' && addr.email) || '-';
    const custPhone = o.phone || recipientPhone || '-';

    document.getElementById('ord-detail-cust-name').textContent = custName;
    document.getElementById('ord-detail-cust-email').textContent = custEmail;
    document.getElementById('ord-detail-cust-phone').textContent = custPhone;

    const addrEl = document.getElementById('ord-detail-cust-address');
    if (addrEl) {
        if (addr && typeof addr === 'object') {
            const line1 = addr.address_line1 || addr.address || '';
            const line2 = addr.address_line2 || '';
            const street = [line1, line2].filter(Boolean).join(', ');
            const cityStatePin = [
                addr.city,
                [addr.state, addr.pincode || addr.postal_code || addr.zip].filter(Boolean).join(' - ')
            ].filter(Boolean).join(', ');
            const country = addr.country || 'India';
            const deliveryPhone = addr.phone || addr.recipient_phone || o.phone || '';

            addrEl.innerHTML = `
                <div><strong>Recipient:</strong> <span style="font-weight:900; color:#0f172a;">${escapeHtml(recipientName)}</span></div>
                <div style="margin-top:2px;">${escapeHtml(street)}</div>
                <div>${escapeHtml(cityStatePin)}</div>
                <div>${escapeHtml(country)}</div>
                <div style="margin-top:4px; font-weight:bold; color:#1e293b;">📞 Delivery Contact: <span style="font-family:monospace;">${escapeHtml(deliveryPhone || 'N/A')}</span></div>
            `;
        } else {
            addrEl.textContent = escapeHtml(String(o.address || 'No address provided.'));
        }
    }

    // Detailed price breakdown
    const subtotal = o.subtotal_rupees !== undefined ? o.subtotal_rupees : o.total_price;
    const shipping = o.shipping_charge_rupees !== undefined ? o.shipping_charge_rupees : 0;
    const codFee = o.cod_fee_rupees !== undefined ? o.cod_fee_rupees : 0;
    const discount = o.discount_total_rupees !== undefined ? o.discount_total_rupees : 0;
    const couponInfo = o.coupon_code ? ` [Coupon: ${o.coupon_code}]` : '';
    const codFeeSegment = codFee > 0 ? ` | COD Fee: ₹${codFee}` : '';

    // Inclusive GST breakdown
    const tax = o.tax_amount_rupees !== undefined ? o.tax_amount_rupees : (o.tax_amount ? Math.round(o.tax_amount / 100) : 0);
    const cgst = o.cgst_amount_rupees !== undefined ? o.cgst_amount_rupees : (o.cgst_amount ? Math.round(o.cgst_amount / 100) : 0);
    const sgst = o.sgst_amount_rupees !== undefined ? o.sgst_amount_rupees : (o.sgst_amount ? Math.round(o.sgst_amount / 100) : 0);
    const igst = o.igst_amount_rupees !== undefined ? o.igst_amount_rupees : (o.igst_amount ? Math.round(o.igst_amount / 100) : 0);
    const shipMethod = o.shipping_method ? ` (${o.shipping_method})` : '';
    const taxText = igst > 0 ? `IGST: ₹${igst}` : `CGST: ₹${cgst} + SGST: ₹${sgst}`;

    document.getElementById('ord-detail-total').innerHTML = `
        ₹${o.total_price}
        <div style="font-size:0.75rem; color:#555; font-weight:normal; margin-top:3px;">
            Subtotal: ₹${subtotal} | Shipping: ₹${shipping}${shipMethod}${codFeeSegment} | Discount: -₹${discount}${couponInfo}
        </div>
        ${tax > 0 ? `
        <div style="font-size:0.75rem; color:#047857; font-weight:600; margin-top:3px;">
            Included 18% GST: ₹${tax} (${taxText})
        </div>` : ''}
    `;

    const payBadge = document.getElementById('ord-detail-pay-status');
    payBadge.textContent = o.payment_status;
    payBadge.className = `status-badge ${o.payment_status === 'Paid' ? 'status-live' : 'status-upcoming'}`;

    const payMeta = document.getElementById('ord-detail-pay-meta');
    if (payMeta) {
        const methodStr = o.payment_method ? `Method: <strong>${escapeHtml(o.payment_method)}</strong>` : '';
        const gwStr = o.gateway_order_id ? `Ref: <span style="font-family:monospace;">${escapeHtml(o.gateway_order_id)}</span>` : '';
        const metaText = [methodStr, gwStr].filter(Boolean).join(' | ');
        payMeta.innerHTML = metaText;
        payMeta.style.display = metaText ? 'block' : 'none';
    }

    renderOrderTimeline(o);

    const viewCustBtn = document.getElementById('ord-view-cust-btn');
    const viewCustLink = document.getElementById('ord-detail-cust-name-link');
    const viewCustAction = (e) => {
        if (e) e.preventDefault();
        document.getElementById('order-detail-modal').style.display = 'none';
        openCustomerModal(o);
    };
    if (viewCustBtn) viewCustBtn.onclick = viewCustAction;
    if (viewCustLink) viewCustLink.onclick = viewCustAction;

    const statusSelect = document.getElementById('ord-detail-status-select');
    statusSelect.innerHTML = CANONICAL_ORDER_STATUSES.map(s => `<option value="${s}" ${s === o.status ? 'selected' : ''}>${s}</option>`).join('');

    const itemsTbody = document.getElementById('ord-detail-items-tbody');
    itemsTbody.innerHTML = (o.items || []).map((item, idx) => {
        const prodStage = item.production_status || 'Ready to Print';
        const hasArtwork = item.custom_designs && item.custom_designs.length > 0;
        return `
            <tr>
                <td><img src="${item.img || ADMIN_IMAGE_PLACEHOLDER}" onerror="if(!this.dataset.failed){this.dataset.failed='1';this.onerror=null;this.src='${ADMIN_IMAGE_PLACEHOLDER}';}" style="width:40px; height:40px; object-fit:cover; border:1px solid #000;"></td>
                <td><span class="admin-id-highlight">${item.admin_id || 'CK-001'}</span></td>
                <td>
                    <strong>${item.title}</strong>
                    <br><small style="color:#666;">${item.variant || 'Standard 3x3"'}</small>
                    ${hasArtwork ? `<div style="margin-top:2px;"><span class="status-badge" style="background:#7c3aed; color:#fff; font-size:0.65rem;">🎨 CUSTOM ARTWORK (${item.custom_designs.length})</span></div>` : ''}
                </td>
                <td><strong>x${item.qty}</strong></td>
                <td>₹${item.unit_price}</td>
                <td>
                    <select class="retro-input item-prod-select" data-itemid="${item.item_id || item.order_item_id}" style="padding:2px 4px; font-size:0.75rem;">
                        ${PRODUCTION_STAGES.map(st => `<option value="${st}" ${st === prodStage ? 'selected' : ''}>${st}</option>`).join('')}
                    </select>
                </td>
                <td>
                    <button class="retro-btn adv-item-btn" data-itemid="${item.item_id || item.order_item_id}" style="padding:2px 6px; font-size:0.7rem; background:#2563eb; color:#fff;">NEXT STAGE</button>
                </td>
            </tr>
        `;
    }).join('') || '<tr><td colspan="7">No items recorded for this order.</td></tr>';

    itemsTbody.querySelectorAll('.item-prod-select').forEach(sel => {
        sel.addEventListener('change', async (e) => {
            const itemId = sel.getAttribute('data-itemid');
            const newUIStage = e.target.value;
            const machineStatus = UI_TO_BACKEND_PROD_STATUS[newUIStage] || newUIStage.toUpperCase();
            try {
                await apiClient.put(`/admin/production/queue/items/${itemId}/status`, { status: machineStatus });
                showToast(`Production stage updated to ${newUIStage}`);
                await Promise.all([refreshProductionQueueFromAPI(), refreshOrdersFromAPI()]);
            } catch (err) {
                showToast(`Error updating stage: ${err.message}`, 'error');
            }
        });
    });

    itemsTbody.querySelectorAll('.adv-item-btn').forEach(btn => {
        btn.addEventListener('click', () => advanceProductionItemStage(btn.getAttribute('data-itemid')));
    });

    document.getElementById('ord-ship-courier').value = o.courier_name || o.courier || '';
    document.getElementById('ord-ship-tracking-no').value = o.awb_code || o.tracking_no || '';
    document.getElementById('ord-ship-date').value = o.ship_date || '';
    document.getElementById('ord-ship-notes').value = o.ship_notes || '';

    const extTrackBtn = document.getElementById('track-shipment-external-btn');
    const resolvedAwb = o.awb_code || o.tracking_no;
    if (resolvedAwb) {
        extTrackBtn.style.display = 'inline-block';
        extTrackBtn.href = resolvedStoreId === 2
            ? `https://shiprocket.co/tracking/${encodeURIComponent(String(resolvedAwb).trim())}`
            : `https://www.google.com/search?q=${encodeURIComponent((o.courier || '') + ' tracking ' + resolvedAwb)}`;
    } else {
        extTrackBtn.style.display = 'none';
    }

    bindShiprocketAndRefundControls({
        prefix: 'ord',
        order: o,
        isCustomForge: false,
        activeStoreId: resolvedStoreId,
        onRefresh: async () => {
            await Promise.allSettled([refreshOrdersFromAPI(), openOrderDetailModal(o.order_id || o.id)]);
        }
    });
}

function renderOrderTimeline(order) {
    const container = document.getElementById('ord-timeline-container');
    if (!container) return;

    const history = (order.status_history && order.status_history.length > 0)
        ? order.status_history
        : [{ status: order.status || 'ORDER PLACED', timestamp: order.created_at, actor: "System", note: "Order placed" }];

    container.innerHTML = history.map(h => {
        const timeStr = h.timestamp || h.created_at ? new Date(h.timestamp || h.created_at).toLocaleString() : 'Just now';
        const actorStr = h.actor || h.changed_by || 'System';
        return `
            <div class="timeline-item">
                <span class="timeline-dot"></span>
                <strong>${h.status}</strong> — <small>${timeStr} (${actorStr})</small>
                ${h.note ? `<div style="font-size:0.75rem; color:#666; margin-top:2px;">${h.note}</div>` : ''}
            </div>
        `;
    }).join('');
}

// =============================================================================
// 6. CUSTOMERS & LOYALTY DATABASE MANAGEMENT
// =============================================================================

function renderCustomersTable() {
    const tbody = document.getElementById('customers-tbody');
    if (!tbody) return;

    const searchQuery = (document.getElementById('cust-search-input')?.value || '').toLowerCase().trim();
    const statusFilter = document.getElementById('cust-filter-status')?.value || '';

    const filtered = customers.filter(c => {
        const matchesSearch = !searchQuery || c.name.toLowerCase().includes(searchQuery) || c.email.toLowerCase().includes(searchQuery) || (c.phone || '').includes(searchQuery);
        const matchesStatus = !statusFilter || c.status === statusFilter || c.loyalty_tier === statusFilter;
        return matchesSearch && matchesStatus;
    });

    tbody.innerHTML = filtered.map(c => `
        <tr>
            <td><strong>${c.name}</strong><br><small style="color:#666;">${c.email}</small></td>
            <td><small>${c.phone || '-'}</small></td>
            <td><strong>${c.total_orders || 0}</strong></td>
            <td><span class="status-badge" style="background:#eee; color:#000;">${c.completed_orders !== undefined ? c.completed_orders : (c.delivered_orders || 0)}</span></td>
            <td><strong>₹${c.total_spent !== undefined ? c.total_spent : (c.total_spend || 0)}</strong></td>
            <td><small>${c.last_order && c.last_order !== 'N/A' ? (new Date(c.last_order).toLocaleDateString()) : 'N/A'}</small></td>
            <td><span class="status-badge ${c.status === 'ELITE' ? 'status-live' : (c.status === 'VIP' ? 'status-shipped' : 'status-upcoming')}">${c.status || c.loyalty_tier || 'NEW'}</span></td>
            <td>
                <button class="retro-btn view-cust-btn" data-id="${c.id}" style="padding:2px 8px; font-size:0.75rem;">VIEW PROFILE →</button>
            </td>
        </tr>
    `).join('') || '<tr><td colspan="8">No customers found.</td></tr>';

    tbody.querySelectorAll('.view-cust-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const cust = customers.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (cust) openCustomerModal(cust);
        });
    });
}

function openCustomerModal(custOrOrder) {
    const modal = document.getElementById('customer-detail-modal');
    if (!modal) return;

    let cust = null;
    const lookupId = custOrOrder.customer_id || custOrOrder.id;
    const lookupEmail = (custOrOrder.email || custOrOrder.customer_email || '').toLowerCase().trim();
    const lookupPhoneDigits = String(custOrOrder.phone || custOrOrder.customer_phone || '').replace(/\D/g, '').slice(-10);
    const lookupName = (custOrOrder.customer_name || custOrOrder.name || '').toLowerCase().trim();

    if (lookupId && customers.some(c => String(c.id) === String(lookupId))) {
        cust = customers.find(c => String(c.id) === String(lookupId));
    } else if (lookupPhoneDigits && customers.some(c => String(c.phone || '').replace(/\D/g, '').slice(-10) === lookupPhoneDigits)) {
        cust = customers.find(c => String(c.phone || '').replace(/\D/g, '').slice(-10) === lookupPhoneDigits);
    } else if (lookupEmail && customers.some(c => (c.email || '').toLowerCase().trim() === lookupEmail)) {
        cust = customers.find(c => (c.email || '').toLowerCase().trim() === lookupEmail);
    } else if (lookupName && lookupName !== 'customer' && customers.some(c => (c.name || '').toLowerCase().trim() === lookupName)) {
        cust = customers.find(c => (c.name || '').toLowerCase().trim() === lookupName);
    }

    if (!cust) {
        cust = {
            id: lookupId || Date.now(),
            name: custOrOrder.customer_name || custOrOrder.name || "Customer",
            email: custOrOrder.email || custOrOrder.customer_email || "No email",
            phone: custOrOrder.phone || custOrOrder.customer_phone || "No phone",
            address: custOrOrder.address || "No address provided",
            total_orders: 1,
            delivered_orders: custOrOrder.status === 'Delivered' ? 1 : 0,
            total_spent: custOrOrder.total_price || 0,
            status: calculateCustomerTier(custOrOrder.status === 'Delivered' ? 1 : 0)
        };
    }

    document.getElementById('cust-modal-name').textContent = `[CUSTOMER PROFILE: ${cust.name}]`;

    const normalizePhoneDigits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
    const targetPhoneDigits = normalizePhoneDigits(cust.phone);
    const targetEmail = (cust.email || '').toLowerCase().trim();
    const targetName = (cust.name || '').toLowerCase().trim();

    const isOrderMatch = (ord) => {
        const oEmail = (ord.email || ord.customer_email || '').toLowerCase().trim();
        if (targetEmail && oEmail && targetEmail === oEmail) return true;
        const oPhone = normalizePhoneDigits(ord.phone || ord.customer_phone);
        if (targetPhoneDigits && oPhone && targetPhoneDigits === oPhone) return true;
        const oName = (ord.customer_name || ord.name || '').toLowerCase().trim();
        if (targetName && oName && targetName === oName && targetName !== 'customer') return true;
        return false;
    };

    let custOrders = [];
    for (const o of orders) {
        if (isOrderMatch(o)) custOrders.push(o);
    }
    if (Array.isArray(customForgeOrders)) {
        for (const cfo of customForgeOrders) {
            if (isOrderMatch(cfo)) {
                const alreadyAdded = custOrders.some(co => co.order_id === cfo.order_number || String(co.id) === String(cfo.id));
                if (!alreadyAdded) {
                    custOrders.push({
                        id: cfo.id,
                        order_id: cfo.order_number || `CF-${cfo.id}`,
                        customer_name: cfo.customer_name,
                        email: cfo.customer_email,
                        phone: cfo.customer_phone,
                        total_price: cfo.total_price_rupees !== undefined ? cfo.total_price_rupees : Math.round((cfo.total_price || cfo.total_amount_paise || 0) / 100),
                        payment_status: (cfo.payment_status || 'pending').charAt(0).toUpperCase() + (cfo.payment_status || 'pending').slice(1).toLowerCase(),
                        status: (cfo.production_status || 'order_placed').replace(/_/g, ' ').toUpperCase(),
                        created_at: cfo.created_at,
                        is_custom_forge: true
                    });
                }
            }
        }
    }
    custOrders.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

    const deliveredCount = custOrders.filter(o => ['Delivered', 'DELIVERED', 'COMPLETED'].includes(o.status)).length;
    const tier = calculateCustomerTier(deliveredCount);

    const renderModalContent = (orderList, currentCust) => {
        const dCount = orderList.filter(o => ['Delivered', 'DELIVERED', 'COMPLETED'].includes(o.status)).length;
        const dTier = calculateCustomerTier(dCount);
        const content = document.getElementById('cust-modal-content');
        if (!content) return;
        content.innerHTML = `
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:15px; margin-bottom:15px; font-size:0.85rem;">
                <div>
                    <p style="margin:4px 0;"><strong>EMAIL:</strong> ${escapeHtml(currentCust.email || '-')}</p>
                    <p style="margin:4px 0;"><strong>PHONE:</strong> ${escapeHtml(currentCust.phone || '-')}</p>
                    <p style="margin:4px 0;"><strong>DELIVERED SPEND:</strong> <strong style="color:#059669;">₹${currentCust.total_spent || 0}</strong></p>
                </div>
                <div>
                    <p style="margin:4px 0;"><strong>DELIVERED ORDERS:</strong> ${dCount}</p>
                    <p style="margin:4px 0;"><strong>LOYALTY TIER:</strong> <span class="status-badge status-live">${dTier}</span></p>
                    <p style="margin:4px 0;"><strong>ADDRESS:</strong> ${escapeHtml(currentCust.address || '-')}</p>
                </div>
            </div>

            <h4 style="font-weight:900; margin-bottom:8px; border-bottom:1.5px solid #000; padding-bottom:4px;">PURCHASE HISTORY (${orderList.length})</h4>
            <div style="max-height:220px; overflow-y:auto;">
                <table class="retro-table" style="font-size:0.8rem;">
                    <thead>
                        <tr>
                            <th>ORDER ID</th>
                            <th>TOTAL</th>
                            <th>PAYMENT</th>
                            <th>FULFILLMENT</th>
                            <th>DATE</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${orderList.map(o => `
                            <tr>
                                <td><strong class="admin-id-highlight">${escapeHtml(o.order_id || '')}</strong></td>
                                <td>₹${o.total_price}</td>
                                <td><span class="status-badge status-live">${escapeHtml(o.payment_status || '')}</span></td>
                                <td><span class="status-badge status-upcoming">${escapeHtml(o.status || '')}</span></td>
                                <td><small>${o.created_at ? new Date(o.created_at).toLocaleDateString() : '-'}</small></td>
                            </tr>
                        `).join('') || '<tr><td colspan="5">No orders found for this customer profile.</td></tr>'}
                    </tbody>
                </table>
            </div>
        `;
    };

    renderModalContent(custOrders, cust);
    modal.style.display = 'flex';

    // Asynchronously enrich from backend if customer has a valid ID
    if (cust.id && !String(cust.id).startsWith('guest_') && !isNaN(Number(cust.id))) {
        apiClient.get(`/admin/customers/${cust.id}`).then(res => {
            const apiCust = res?.data || res;
            if (apiCust && apiCust.recent_orders && Array.isArray(apiCust.recent_orders)) {
                const enriched = apiCust.recent_orders.map(ro => ({
                    id: ro.id,
                    order_id: ro.order_number || `ORD-${ro.id}`,
                    customer_name: ro.customer_name || apiCust.name,
                    email: ro.customer_email || apiCust.email,
                    phone: ro.customer_phone || apiCust.phone,
                    total_price: ro.total_price_rupees !== undefined ? ro.total_price_rupees : ro.total_price,
                    payment_status: (ro.payment_status || 'pending').charAt(0).toUpperCase() + (ro.payment_status || 'pending').slice(1).toLowerCase(),
                    status: (ro.fulfillment_status || 'pending').replace(/_/g, ' ').toUpperCase(),
                    created_at: ro.created_at,
                    is_custom_forge: Boolean(ro.is_custom_forge)
                }));
                const updatedCust = {
                    ...cust,
                    total_spent: apiCust.total_spent || cust.total_spent,
                    phone: apiCust.phone || cust.phone,
                    email: apiCust.email || cust.email,
                    name: apiCust.name || cust.name
                };
                renderModalContent(enriched, updatedCust);
            }
        }).catch(() => {});
    }
}

// =============================================================================
// 7. PROMOTIONAL EVENTS & SALES DROPS MANAGEMENT
// =============================================================================

function renderEventsTable() {
    const tbody = document.getElementById('events-tbody');
    if (!tbody) return;

    tbody.innerHTML = events.map(e => `
        <tr>
            <td><strong>${e.event_name}</strong><br><small style="color:#666;">${e.subtitle || ''}</small></td>
            <td><strong style="color:#7c3aed;">${e.discount_value}${e.discount_type === 'percent' ? '%' : '₹'} OFF</strong></td>
            <td><small>${new Date(e.start_time).toLocaleString()}</small></td>
            <td><small>${new Date(e.end_time).toLocaleString()}</small></td>
            <td><span class="status-badge" style="background:#eee; color:#000;">${(e.target_product_ids || []).length} products</span></td>
            <td><span class="status-badge ${e.active ? 'status-live' : 'status-inactive'}">${e.active ? 'ON' : 'OFF'}</span></td>
            <td><span class="status-badge ${e.active ? 'status-live' : 'status-ended'}">${e.active ? 'RUNNING' : 'INACTIVE'}</span></td>
            <td>
                <div style="display:flex; gap:4px;">
                    <button class="retro-btn edit-evt-btn" data-id="${e.id}" style="padding:2px 6px; font-size:0.75rem;">EDIT</button>
                    <button class="retro-btn toggle-evt-btn" data-id="${e.id}" style="padding:2px 6px; font-size:0.75rem;">TOGGLE</button>
                    <button class="retro-btn del-evt-btn" data-id="${e.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">DEL</button>
                </div>
            </td>
        </tr>
    `).join('') || '<tr><td colspan="8">No sales events scheduled.</td></tr>';

    tbody.querySelectorAll('.edit-evt-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const evt = events.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (evt) openEventForm(evt);
        });
    });

    tbody.querySelectorAll('.toggle-evt-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const evt = events.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (evt) {
                try {
                    await apiClient.put(`/admin/events/${evt.id}`, { ...evt, active: !evt.active ? 1 : 0 });
                    showToast(`Event promotion ${evt.event_name || evt.name} updated.`);
                    await refreshEventsFromAPI();
                } catch (err) {
                    showToast(`Error toggling event: ${err.message}`, 'error');
                }
            }
        });
    });

    tbody.querySelectorAll('.del-evt-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteEvent(btn.getAttribute('data-id')));
    });
}

function openEventForm(evt = null) {
    const container = document.getElementById('event-form-container');
    if (!container) return;

    editingEventId = evt ? evt.id : null;
    const evtName = evt ? (evt.event_name || evt.name || '') : '';
    document.getElementById('evt-form-title').textContent = evt ? `[EDIT EVENT PROMOTION: ${evtName}]` : '[SCHEDULE EVENT PROMOTION]';
    document.getElementById('evt-name').value = evtName;
    document.getElementById('evt-title').value = evt ? (evt.subtitle || evt.description || '') : '';
    document.getElementById('evt-discount-type').value = evt ? evt.discount_type : 'percent';
    document.getElementById('evt-discount-value').value = evt ? (evt.discount_value !== undefined ? evt.discount_value : (evt.discount_percent || 20)) : 20;
    document.getElementById('evt-start').value = evt ? (evt.start_time || evt.start_date || new Date().toISOString().slice(0, 16)) : new Date().toISOString().slice(0, 16);
    document.getElementById('evt-end').value = evt ? (evt.end_time || evt.end_date || new Date(Date.now() + 86400000 * 7).toISOString().slice(0, 16)) : new Date(Date.now() + 86400000 * 7).toISOString().slice(0, 16);
    document.getElementById('evt-active').value = evt ? String(evt.active !== undefined ? (evt.active === 1 || evt.active === true) : true) : 'true';
    document.getElementById('evt-storefront-hero').value = evt ? String(evt.hero_banner || false) : 'true';

    const targetProds = evt && (evt.target_product_ids || evt.product_ids || evt.target_products);
    selectedEvtProductIds = targetProds ? [...targetProds] : products.map(p => p.admin_id || p.sku);
    renderEvtProductChecklist();

    container.style.display = 'block';
    container.scrollIntoView({ behavior: 'smooth' });
}

function renderEvtProductChecklist() {
    const checklist = document.getElementById('evt-product-checklist');
    const chipsContainer = document.getElementById('evt-selected-chips');
    const selectedCountSpan = document.getElementById('evt-selected-count');
    if (!checklist || !chipsContainer) return;

    const catFilter = document.getElementById('evt-filter-cat')?.value || '';
    const searchVal = (document.getElementById('evt-filter-search')?.value || '').toLowerCase().trim();

    const filteredProds = products.filter(p => {
        const matchesCat = !catFilter || p.category === catFilter;
        const matchesSearch = !searchVal || (p.admin_id || p.sku || '').toLowerCase().includes(searchVal) || p.title.toLowerCase().includes(searchVal);
        return matchesCat && matchesSearch;
    });

    checklist.innerHTML = filteredProds.map(p => {
        const pId = p.admin_id || p.sku;
        const isChecked = selectedEvtProductIds.includes(pId);
        return `
            <div class="product-select-item">
                <label style="display:flex; align-items:center; gap:8px; width:100%; cursor:pointer; font-size:0.8rem;">
                    <input type="checkbox" class="evt-prod-chk" data-id="${pId}" ${isChecked ? 'checked' : ''}>
                    <span class="admin-id-highlight">${pId}</span>
                    <strong>${p.title}</strong>
                    <span style="margin-left:auto; color:#059669; font-weight:bold;">₹${p.price}</span>
                </label>
            </div>
        `;
    }).join('');

    checklist.querySelectorAll('.evt-prod-chk').forEach(chk => {
        chk.addEventListener('change', () => {
            const pId = chk.getAttribute('data-id');
            if (chk.checked) {
                if (!selectedEvtProductIds.includes(pId)) selectedEvtProductIds.push(pId);
            } else {
                selectedEvtProductIds = selectedEvtProductIds.filter(id => id !== pId);
            }
            renderEvtProductChecklist();
        });
    });

    if (selectedCountSpan) selectedCountSpan.textContent = selectedEvtProductIds.length;

    chipsContainer.innerHTML = selectedEvtProductIds.map(id => `
        <span class="chip-item">
            ${id} <span class="chip-remove-btn" data-id="${id}">×</span>
        </span>
    `).join('');

    chipsContainer.querySelectorAll('.chip-remove-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const idToRemove = btn.getAttribute('data-id');
            selectedEvtProductIds = selectedEvtProductIds.filter(id => id !== idToRemove);
            renderEvtProductChecklist();
        });
    });
}

async function saveEventForm() {
    const name = document.getElementById('evt-name').value.trim();
    const value = Number(document.getElementById('evt-discount-value').value);

    if (!name || isNaN(value)) {
        showToast("Please fill in event name and discount value!", "error");
        return;
    }

    const saveBtn = document.getElementById('save-event-btn');
    const originalText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SCHEDULING..."; }

    const payload = {
        name,
        subtitle: document.getElementById('evt-title').value.trim(),
        discount_type: document.getElementById('evt-discount-type').value,
        discount_value: value,
        discount_percent: value,
        start_time: document.getElementById('evt-start').value,
        end_time: document.getElementById('evt-end').value,
        active: document.getElementById('evt-active').value === 'true' ? 1 : 0,
        hero_banner: document.getElementById('evt-storefront-hero').value === 'true' ? 1 : 0,
        target_product_ids: [...selectedEvtProductIds],
        target_products: [...selectedEvtProductIds]
    };

    try {
        if (editingEventId) {
            await apiClient.put(`/admin/events/${editingEventId}`, payload);
            showToast(`Event promotion '${name}' updated.`);
        } else {
            await apiClient.post('/admin/events', payload);
            showToast(`Event promotion '${name}' scheduled.`);
        }
        document.getElementById('event-form-container').style.display = 'none';
        await refreshEventsFromAPI();
    } catch (err) {
        showToast(`Error saving event: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = originalText || "SCHEDULE PROMOTION DROP"; }
    }
}

async function deleteEvent(eventId) {
    const evt = events.find(e => String(e.id) === String(eventId));
    if (!evt) return;

    showConfirmModal("DELETE EVENT", `Delete sale event '${evt.event_name}'?`, async () => {
        try {
            await apiClient.delete(`/admin/events/${eventId}`);
            showToast(`Event deleted.`);
            await refreshEventsFromAPI();
        } catch (err) {
            showToast(`Error deleting event: ${err.message}`, 'error');
        }
    });
}

// =============================================================================
// 8. COUPONS ENGINE MANAGEMENT
// =============================================================================

function renderCouponsTable() {
    const tbody = document.getElementById('coupons-tbody');
    if (!tbody) return;

    tbody.innerHTML = coupons.map(c => {
        const isPercent = c.discount_type === 'percent';
        const displayVal = isPercent
            ? `${c.discount_value}% OFF`
            : `₹${Number(c.discount_value).toLocaleString('en-IN')} OFF`;
        const minSpendFormatted = `₹${Number(c.min_spend || 0).toLocaleString('en-IN')}`;

        return `
        <tr>
            <td><strong style="font-family:monospace; font-size:0.95rem; background:#fef08a; padding:2px 6px; border:1px solid #000;">${c.code}</strong></td>
            <td>${isPercent ? 'Percentage (%)' : 'Fixed Amount (₹)'}</td>
            <td><strong style="color:#059669;">${displayVal}</strong></td>
            <td>${minSpendFormatted}</td>
            <td><span class="status-badge ${c.active ? 'status-live' : 'status-inactive'}">${c.active ? 'ACTIVE' : 'INACTIVE'}</span></td>
            <td>
                <div style="display:flex; gap:4px;">
                    <button class="retro-btn edit-cpn-btn" data-id="${c.id}" style="padding:2px 6px; font-size:0.75rem;">EDIT</button>
                    <button class="retro-btn toggle-cpn-btn" data-id="${c.id}" style="padding:2px 6px; font-size:0.75rem;">TOGGLE</button>
                    <button class="retro-btn del-cpn-btn" data-id="${c.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">DEL</button>
                </div>
            </td>
        </tr>
    `;
    }).join('') || '<tr><td colspan="6">No coupons created.</td></tr>';

    tbody.querySelectorAll('.edit-cpn-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const cpn = coupons.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (cpn) openCouponForm(cpn);
        });
    });

    tbody.querySelectorAll('.toggle-cpn-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const cpn = coupons.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (cpn) {
                try {
                    await apiClient.put(`/admin/coupons/${cpn.id}`, { active: !cpn.active ? 1 : 0 });
                    showToast(`Coupon code ${cpn.code} set to ${!cpn.active ? 'Active' : 'Inactive'}`);
                    await refreshCouponsFromAPI();
                } catch (err) {
                    showToast(`Error toggling coupon: ${err.message}`, 'error');
                }
            }
        });
    });

    tbody.querySelectorAll('.del-cpn-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteCoupon(btn.getAttribute('data-id')));
    });
}

function updateCouponFormLabels() {
    const typeSelect = document.getElementById('cpn-type');
    const amountLabel = document.getElementById('cpn-amount-label');
    const amountHint = document.getElementById('cpn-amount-hint');
    const amountInput = document.getElementById('cpn-amount');
    if (!typeSelect || !amountInput) return;

    const isFixed = typeSelect.value === 'fixed';
    if (amountLabel) {
        amountLabel.innerHTML = isFixed
            ? 'Discount Amount (₹) <span style="color:red;">*</span>'
            : 'Discount Percentage (%) <span style="color:red;">*</span>';
    }
    if (amountHint) {
        amountHint.textContent = isFixed
            ? 'The exact rupee amount (₹) deducted from the eligible order.'
            : 'Percentage (1% - 100%) deducted from the eligible order.';
    }
    if (isFixed) {
        amountInput.min = '1';
        amountInput.removeAttribute('max');
        amountInput.step = 'any';
    } else {
        amountInput.min = '1';
        amountInput.max = '100';
        amountInput.step = '1';
    }
}

function openCouponForm(cpn = null) {
    const container = document.getElementById('coupon-form-container');
    if (!container) return;

    editingCouponId = cpn ? cpn.id : null;
    const titleEl = document.getElementById('cpn-form-title');
    if (titleEl) {
        titleEl.textContent = cpn ? `[EDIT COUPON CODE: ${cpn.code}]` : '[CREATE NEW COUPON CODE]';
    }
    document.getElementById('cpn-code').value = cpn ? cpn.code : '';
    document.getElementById('cpn-type').value = cpn ? cpn.discount_type : 'percent';
    updateCouponFormLabels();

    document.getElementById('cpn-amount').value = cpn
        ? (cpn.discount_type === 'fixed' && cpn.discount_value_rupees !== undefined && cpn.discount_value_rupees !== null
            ? cpn.discount_value_rupees
            : cpn.discount_value)
        : (document.getElementById('cpn-type').value === 'percent' ? 10 : 500);

    const minSpend = cpn ? (cpn.min_spend !== undefined ? cpn.min_spend : (cpn.min_order_value_rupees !== undefined ? cpn.min_order_value_rupees : (cpn.min_order_value !== undefined ? cpn.min_order_value : 200))) : 200;
    document.getElementById('cpn-min').value = minSpend;
    document.getElementById('cpn-active').value = cpn ? String(cpn.active !== undefined ? (cpn.active === 1 || cpn.active === true) : true) : 'true';
    const custLimitEl = document.getElementById('cpn-per-customer-limit');
    if (custLimitEl) {
        custLimitEl.value = cpn ? (cpn.per_customer_limit || 1) : 1;
    }

    container.style.display = 'block';
    container.scrollIntoView({ behavior: 'smooth' });
}

async function saveCouponForm() {
    const codeInput = document.getElementById('cpn-code');
    const code = (codeInput ? codeInput.value : '').trim().toUpperCase();
    const type = document.getElementById('cpn-type').value;
    const value = Number(document.getElementById('cpn-amount').value);
    const minSpendInput = Number(document.getElementById('cpn-min').value);
    const custLimitEl = document.getElementById('cpn-per-customer-limit');
    const perCustomerLimit = custLimitEl ? (parseInt(custLimitEl.value, 10) || 1) : 1;

    // Strict validation
    if (!code) {
        showToast("Coupon code is required!", "error");
        return;
    }
    if (!/^[A-Z0-9_-]+$/.test(code)) {
        showToast("Coupon code must contain only uppercase letters, numbers, and dashes with no spaces.", "error");
        return;
    }
    if (isNaN(value) || value <= 0) {
        showToast("Discount value must be a positive number greater than 0.", "error");
        return;
    }
    if (type === 'percent' && (value < 1 || value > 100)) {
        showToast("Percentage discount must be between 1% and 100%.", "error");
        return;
    }
    if (isNaN(minSpendInput) || minSpendInput < 0) {
        showToast("Minimum order required cannot be negative.", "error");
        return;
    }
    if (perCustomerLimit < 1) {
        showToast("Per-customer limit must be at least 1.", "error");
        return;
    }

    const saveBtn = document.getElementById('save-coupon-btn');
    const originalText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }

    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const minOrderVal = activeStoreId === 1 ? Math.round(minSpendInput) : Math.round(minSpendInput * 100);

    const payload = {
        code,
        discount_type: type,
        discount_value: value,
        discount_value_rupees: type === 'fixed' ? value : undefined,
        min_order_value: minOrderVal,
        per_customer_limit: perCustomerLimit,
        active: document.getElementById('cpn-active').value === 'true' ? 1 : 0
    };

    try {
        if (editingCouponId) {
            await apiClient.put(`/admin/coupons/${editingCouponId}`, payload);
            showToast(`Coupon code '${code}' updated.`);
        } else {
            await apiClient.post('/admin/coupons', payload);
            showToast(`Coupon code '${code}' created.`);
        }
        document.getElementById('coupon-form-container').style.display = 'none';
        await refreshCouponsFromAPI();
    } catch (err) {
        showToast(`Error saving coupon: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = originalText || "CREATE PROMO CODE"; }
    }
}

async function deleteCoupon(couponId) {
    const cpn = coupons.find(c => String(c.id) === String(couponId));
    if (!cpn) return;

    showConfirmModal("DELETE COUPON", `Delete coupon code '${cpn.code}'?`, async () => {
        try {
            await apiClient.delete(`/admin/coupons/${couponId}`);
            showToast(`Coupon deleted.`);
            await refreshCouponsFromAPI();
        } catch (err) {
            showToast(`Error deleting coupon: ${err.message}`, 'error');
        }
    });
}

// =============================================================================
// 9. SHIPPING RULES ENGINE
// =============================================================================

function renderShippingRulesTable() {
    const tbody = document.getElementById('shipping-tbody');
    if (!tbody) return;

    tbody.innerHTML = shippingRules.map(r => `
        <tr>
            <td><strong>${r.rule_name}</strong></td>
            <td>₹${r.min_order} - ${r.max_order > 900000 ? 'No Limit' : '₹' + r.max_order}</td>
            <td><span class="status-badge" style="background:#eee; color:#000;">${r.region}</span></td>
            <td><strong style="color:${r.fee === 0 ? '#059669' : '#000'};">${r.fee === 0 ? 'FREE' : '₹' + r.fee}</strong></td>
            <td><span class="status-badge ${r.active ? 'status-live' : 'status-inactive'}">${r.active ? 'ACTIVE' : 'INACTIVE'}</span></td>
            <td>
                <div style="display:flex; gap:4px;">
                    <button class="retro-btn edit-ship-btn" data-id="${r.id}" style="padding:2px 6px; font-size:0.75rem;">EDIT</button>
                    <button class="retro-btn toggle-ship-btn" data-id="${r.id}" style="padding:2px 6px; font-size:0.75rem;">TOGGLE</button>
                    <button class="retro-btn del-ship-btn" data-id="${r.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">DEL</button>
                </div>
            </td>
        </tr>
    `).join('') || '<tr><td colspan="6">No shipping rules configured.</td></tr>';

    tbody.querySelectorAll('.edit-ship-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const rule = shippingRules.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (rule) openShippingRuleForm(rule);
        });
    });

    tbody.querySelectorAll('.toggle-ship-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const rule = shippingRules.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (rule) {
                try {
                    await apiClient.put(`/admin/shipping-rules/${rule.id}`, { is_enabled: !rule.active ? 1 : 0 });
                    showToast(`Shipping rule ${rule.rule_name} toggled.`);
                    await refreshShippingRulesFromAPI();
                } catch (err) {
                    showToast(`Error toggling shipping rule: ${err.message}`, 'error');
                }
            }
        });
    });

    tbody.querySelectorAll('.del-ship-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteShippingRule(btn.getAttribute('data-id')));
    });
}

function openShippingRuleForm(rule = null) {
    const container = document.getElementById('shipping-form-container');
    if (!container) return;

    editingShippingId = rule ? rule.id : null;
    const titleEl = document.getElementById('ship-form-title');
    if (titleEl) {
        titleEl.textContent = rule ? `[EDIT SHIPPING RULE: ${rule.rule_name}]` : '[ADD SHIPPING RULE]';
    }
    const nameEl = document.getElementById('ship-name');
    const feeEl = document.getElementById('ship-fee');
    const minEl = document.getElementById('ship-min');
    const regionEl = document.getElementById('ship-region');
    const activeEl = document.getElementById('ship-active');

    if (nameEl) nameEl.value = rule ? rule.rule_name : '';
    if (feeEl) feeEl.value = rule ? rule.fee : 50;
    if (minEl) minEl.value = rule ? rule.min_order : 0;
    if (regionEl) regionEl.value = rule ? rule.region : 'India (All States)';
    if (activeEl) activeEl.value = rule ? String(rule.active) : 'true';

    container.style.display = 'block';
}

async function saveShippingRuleForm() {
    const nameEl = document.getElementById('ship-name');
    const feeEl = document.getElementById('ship-fee');
    const minEl = document.getElementById('ship-min');

    const name = nameEl ? nameEl.value.trim() : '';
    const fee = Number(feeEl ? feeEl.value : 0);
    const minVal = Number(minEl ? minEl.value : 0) || 0;

    if (!name || isNaN(fee)) {
        showToast("Please enter rule name and shipping fee!", "error");
        return;
    }

    const saveBtn = document.getElementById('save-ship-btn');
    const originalText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }

    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const payload = {
        name,
        standard_fee: activeStoreId === 1 ? Math.round(fee) : Math.round(fee * 100),
        free_shipping_threshold: activeStoreId === 1 ? Math.round(minVal) : Math.round(minVal * 100),
        is_enabled: document.getElementById('ship-active').value === 'true' ? 1 : 0,
        regional_overrides: { region: document.getElementById('ship-region').value }
    };

    try {
        if (editingShippingId) {
            await apiClient.put(`/admin/shipping-rules/${editingShippingId}`, payload);
            showToast(`Shipping rule '${name}' updated.`);
        } else {
            await apiClient.post('/admin/shipping-rules', payload);
            showToast(`Shipping rule '${name}' created.`);
        }
        document.getElementById('shipping-form-container').style.display = 'none';
        await refreshShippingRulesFromAPI();
    } catch (err) {
        showToast(`Error saving shipping rule: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = originalText || "SAVE SHIPPING RULE"; }
    }
}

async function deleteShippingRule(ruleId) {
    const rule = shippingRules.find(r => String(r.id) === String(ruleId));
    if (!rule) return;

    showConfirmModal("DELETE SHIPPING RULE", `Delete shipping rule '${rule.rule_name}'?`, async () => {
        try {
            await apiClient.delete(`/admin/shipping-rules/${ruleId}`);
            showToast(`Shipping rule deleted.`);
            await refreshShippingRulesFromAPI();
        } catch (err) {
            showToast(`Error deleting shipping rule: ${err.message}`, 'error');
        }
    });
}

function renderShippingCalculatorPreview() {
    const previewDiv = document.getElementById('calc-result');
    if (!previewDiv) return;

    const cartVal = Number(document.getElementById('calc-order-val')?.value || 250);
    const region = document.getElementById('calc-region')?.value || 'India (All States)';

    let matchedFee = 50;
    let applicableRuleName = "Standard Shipping";

    const activeRules = shippingRules.filter(r => r.active);

    const freeRule = activeRules.find(r => r.fee === 0 && cartVal >= r.min_order);
    if (freeRule) {
        matchedFee = 0;
        applicableRuleName = freeRule.rule_name;
    } else {
        const flatRule = activeRules.find(r => r.fee > 0 && cartVal >= r.min_order && cartVal <= r.max_order);
        if (flatRule) {
            matchedFee = flatRule.fee;
            applicableRuleName = flatRule.rule_name;
        }
    }

    previewDiv.innerHTML = `
        <div style="font-size:0.85rem;">
            <p style="margin:4px 0;"><strong>CALCULATED FEE:</strong> <strong style="color:${matchedFee === 0 ? '#059669' : '#000'}; font-size:1.1rem;">${matchedFee === 0 ? 'FREE' : '₹' + matchedFee}</strong></p>
            <p style="margin:4px 0;"><strong>APPLIED RULE:</strong> ${applicableRuleName}</p>
            <p style="margin:4px 0; color:#666;"><small>Subtotal: ₹${cartVal} | Region: ${region}</small></p>
        </div>
    `;
}

// =============================================================================
// 10. THE MARSHANS: MATERIALS, INVENTORY, FINISHING, PRODUCTION, CUSTOM REQUESTS
// =============================================================================

// --- MATERIALS ---
function renderMaterialsTable() {
    const tbody = document.getElementById('materials-tbody');
    if (!tbody) return;

    const query = (document.getElementById('material-search-input')?.value || '').toLowerCase().trim();
    const filterType = document.getElementById('material-filter-type')?.value || '';

    // Populate type dropdown if needed
    const typeSelect = document.getElementById('material-filter-type');
    if (typeSelect && materials.length > 0) {
        const uniqueTypes = [...new Set(materials.map(m => m.material_type).filter(Boolean))];
        const currentVal = typeSelect.value;
        typeSelect.innerHTML = '<option value="">All Material Types</option>' + uniqueTypes.map(t => `<option value="${t}">${t}</option>`).join('');
        typeSelect.value = currentVal;
    }

    const filtered = materials.filter(m => {
        const matchQ = !query || (m.name || '').toLowerCase().includes(query) || (m.material_type || '').toLowerCase().includes(query) || (m.color_name || '').toLowerCase().includes(query);
        const matchT = !filterType || m.material_type === filterType;
        return matchQ && matchT;
    });

    if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:15px; color:#666;">No materials found. Click "+ ADD MATERIAL" to create one.</td></tr>';
        return;
    }

    tbody.innerHTML = filtered.map(m => {
        const stockQty = Number(m.stock_quantity) || 0;
        const minThreshold = Number(m.min_stock_threshold) || 0;
        const isLow = stockQty <= minThreshold;
        const colorBadge = m.color_hex ? `<span style="display:inline-block; width:12px; height:12px; border:1px solid #000; background:${m.color_hex}; vertical-align:middle; margin-right:4px;"></span>` : '';
        const costVal = (Number(m.cost_per_unit) || 0).toFixed(2);

        return `
            <tr>
                <td><strong>${m.name}</strong></td>
                <td><span class="status-badge" style="background:#7c3aed; color:#fff;">${m.material_type}</span></td>
                <td>${colorBadge} ${m.color_name || 'Standard'}</td>
                <td><code style="background:#eee; padding:2px 6px;">${m.unit || 'grams'}</code></td>
                <td>₹${costVal}</td>
                <td><span style="font-weight:bold; color:${isLow ? '#dc2626' : '#059669'};">${stockQty.toLocaleString()} ${m.unit || 'g'}</span></td>
                <td><span class="status-badge ${isLow ? 'status-inactive' : 'status-live'}">${isLow ? 'LOW STOCK' : 'IN STOCK'}</span></td>
                <td>
                    <div style="display:flex; gap:4px;">
                        <button class="retro-btn edit-mat-btn" data-id="${m.id}" style="padding:2px 6px; font-size:0.75rem;">EDIT</button>
                        <button class="retro-btn del-mat-btn" data-id="${m.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">DEL</button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.edit-mat-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const m = materials.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (m) openMaterialForm(m);
        });
    });

    tbody.querySelectorAll('.del-mat-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteMaterial(btn.getAttribute('data-id')));
    });
}

function openMaterialForm(material = null) {
    const container = document.getElementById('material-form-container');
    if (!container) return;

    editingMaterialId = material ? material.id : null;
    const titleEl = document.getElementById('mat-form-title');
    if (titleEl) titleEl.textContent = material ? `[EDIT MATERIAL: ${material.name}]` : '[ADD NEW MATERIAL]';

    document.getElementById('mat-edit-id').value = material ? material.id : '';
    document.getElementById('mat-name').value = material ? material.name : '';
    document.getElementById('mat-type').value = material ? material.material_type : 'PLA';
    document.getElementById('mat-color-name').value = material ? material.color_name : '';
    document.getElementById('mat-color-hex').value = material ? (material.color_hex || '#000000') : '#000000';
    document.getElementById('mat-color-picker').value = material ? (material.color_hex || '#000000') : '#000000';
    document.getElementById('mat-stock-quantity').value = material ? material.stock_quantity : 1000;
    document.getElementById('mat-unit').value = material ? (material.unit || 'grams') : 'grams';
    document.getElementById('mat-cost-per-unit').value = material ? material.cost_per_unit : 2.5;
    document.getElementById('mat-density').value = material ? (material.density_g_cm3 || 1.24) : 1.24;
    document.getElementById('mat-min-threshold').value = material ? (material.min_stock_threshold || 500) : 500;
    document.getElementById('mat-active').value = material ? String(material.is_active !== 0 && material.is_active !== false) : 'true';

    container.style.display = 'block';
    container.scrollIntoView({ behavior: 'smooth' });
}

async function saveMaterialForm() {
    const name = document.getElementById('mat-name')?.value.trim();
    const type = document.getElementById('mat-type')?.value.trim();
    const colorName = document.getElementById('mat-color-name')?.value.trim();
    const colorHex = document.getElementById('mat-color-hex')?.value.trim();
    const stockQty = Number(document.getElementById('mat-stock-quantity')?.value) || 0;
    const unit = document.getElementById('mat-unit')?.value || 'grams';
    const costPerUnit = Number(document.getElementById('mat-cost-per-unit')?.value) || 0;
    const density = Number(document.getElementById('mat-density')?.value) || 1.24;
    const minThreshold = Number(document.getElementById('mat-min-threshold')?.value) || 0;
    const isActive = document.getElementById('mat-active')?.value === 'true' ? 1 : 0;

    if (!name || !type) {
        showToast("Material name and category/type are required!", "error");
        return;
    }

    const saveBtn = document.getElementById('save-material-btn');
    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }

    const payload = {
        name,
        material_type: type,
        color_name: colorName,
        color_hex: colorHex,
        stock_quantity: stockQty,
        unit,
        cost_per_unit: costPerUnit,
        density_g_cm3: density,
        min_stock_threshold: minThreshold,
        is_active: isActive
    };

    try {
        if (editingMaterialId) {
            await apiClient.put(`/admin/materials/${editingMaterialId}`, payload);
            showToast(`Material '${name}' updated.`);
        } else {
            await apiClient.post('/admin/materials', payload);
            showToast(`Material '${name}' created.`);
        }
        document.getElementById('material-form-container').style.display = 'none';
        await refreshMaterialsFromAPI();
    } catch (err) {
        showToast(`Error saving material: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = origText || "SAVE MATERIAL"; }
    }
}

async function deleteMaterial(materialId) {
    const m = materials.find(item => String(item.id) === String(materialId));
    if (!m) return;

    showConfirmModal("DELETE MATERIAL", `Delete material '${m.name}'?`, async () => {
        try {
            await apiClient.delete(`/admin/materials/${materialId}`);
            showToast(`Material '${m.name}' deleted.`);
            await refreshMaterialsFromAPI();
        } catch (err) {
            showToast(`Error deleting material: ${err.message}`, 'error');
        }
    });
}

// --- INVENTORY & STOCK CONTROL ---
function renderInventoryTable() {
    const tbody = document.getElementById('inventory-tbody');
    if (!tbody) return;

    if (materials.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:15px; color:#666;">No inventory items recorded. Materials added in the Materials tab will appear here.</td></tr>';
        return;
    }

    tbody.innerHTML = materials.map(m => {
        const stockQty = Number(m.stock_quantity) || 0;
        const minThreshold = Number(m.min_stock_threshold) || 0;
        const isLow = stockQty <= minThreshold;
        const colorBadge = m.color_hex ? `<span style="display:inline-block; width:12px; height:12px; border:1px solid #000; background:${m.color_hex}; vertical-align:middle; margin-right:4px;"></span>` : '';
        const costVal = (Number(m.cost_per_unit) || 0).toFixed(2);

        return `
            <tr>
                <td><code>MAT-${String(m.id).padStart(3, '0')}</code></td>
                <td><strong>${m.name}</strong></td>
                <td><span class="status-badge" style="background:#7c3aed; color:#fff;">${m.material_type}</span></td>
                <td>${colorBadge} ${m.color_name || 'Standard'}</td>
                <td><strong style="font-size:1rem; color:${isLow ? '#dc2626' : '#059669'};">${stockQty.toLocaleString()} ${m.unit || 'g'}</strong></td>
                <td>${minThreshold.toLocaleString()} ${m.unit || 'g'}</td>
                <td>₹${costVal} / ${m.unit || 'unit'}</td>
                <td><span class="status-badge ${isLow ? 'status-inactive' : 'status-live'}">${isLow ? 'CRITICAL LOW' : 'HEALTHY'}</span></td>
                <td>
                    <button class="retro-btn quick-adjust-btn" data-id="${m.id}" style="padding:2px 8px; font-size:0.75rem; background:#0ea5e9; color:#fff;">ADJUST STOCK</button>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.quick-adjust-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const matId = btn.getAttribute('data-id');
            const selectEl = document.getElementById('inv-material-select');
            if (selectEl) selectEl.value = matId;
            const formContainer = document.getElementById('inventory-form-container');
            if (formContainer) {
                formContainer.style.display = 'block';
                formContainer.scrollIntoView({ behavior: 'smooth' });
            }
        });
    });
}

function populateInventoryMaterialSelect() {
    const select = document.getElementById('inv-material-select');
    if (!select) return;

    select.innerHTML = materials.map(m => `
        <option value="${m.id}">${m.name} (${m.material_type} - ${m.color_name || 'Standard'}) [Current: ${m.stock_quantity} ${m.unit || 'g'}]</option>
    `).join('') || '<option value="">No materials available</option>';

    select.addEventListener('change', () => {
        const m = materials.find(item => String(item.id) === select.value);
        const unitLabel = document.getElementById('inv-unit-label');
        if (unitLabel && m) unitLabel.textContent = m.unit || 'grams / ml';
    });
}

async function saveInventoryAdjust() {
    const select = document.getElementById('inv-material-select');
    const materialId = select ? select.value : null;
    const adjustType = document.getElementById('inv-adjust-type')?.value;
    const amount = Number(document.getElementById('inv-adjust-amount')?.value);
    const reason = document.getElementById('inv-adjust-reason')?.value.trim() || 'Manual Admin Stock Adjustment';

    if (!materialId) {
        showToast("Please select a material to adjust!", "error");
        return;
    }
    if (isNaN(amount) || amount < 0) {
        showToast("Please enter a valid non-negative adjustment amount!", "error");
        return;
    }

    const saveBtn = document.getElementById('save-inventory-adjust-btn');
    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "RECORDING..."; }

    try {
        await apiClient.patch(`/admin/materials/${materialId}/stock`, {
            adjustment_type: adjustType,
            amount,
            reason
        });
        showToast("Stock adjustment successfully recorded in inventory.");
        document.getElementById('inventory-form-container').style.display = 'none';
        document.getElementById('inv-adjust-amount').value = '';
        document.getElementById('inv-adjust-reason').value = '';
        await refreshMaterialsFromAPI();
    } catch (err) {
        showToast(`Error recording adjustment: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = origText || "CONFIRM ADJUSTMENT"; }
    }
}

// --- FINISHING OPTIONS ---
function renderFinishingTable() {
    const tbody = document.getElementById('finishing-tbody');
    if (!tbody) return;

    if (finishingOptions.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:15px; color:#666;">No finishing options configured. Click "+ ADD FINISHING OPTION" to create one.</td></tr>';
        return;
    }

    tbody.innerHTML = finishingOptions.map(f => {
        const extraPrice = Number(f.extra_price) || 0;
        const leadDays = Number(f.lead_time_days) || 0;
        const isActive = f.is_active !== 0 && f.is_active !== false;

        return `
            <tr>
                <td><strong>${f.name}</strong></td>
                <td><small style="color:#555;">${f.description || 'Standard post-processing'}</small></td>
                <td><strong style="color:${extraPrice > 0 ? '#059669' : '#555'};">${extraPrice > 0 ? '+₹' + extraPrice : 'FREE / INCLUDED'}</strong></td>
                <td>${leadDays > 0 ? `+${leadDays} days` : 'Same day'}</td>
                <td><span class="status-badge ${isActive ? 'status-live' : 'status-inactive'}">${isActive ? 'ACTIVE' : 'INACTIVE'}</span></td>
                <td>
                    <div style="display:flex; gap:4px;">
                        <button class="retro-btn edit-finish-btn" data-id="${f.id}" style="padding:2px 6px; font-size:0.75rem;">EDIT</button>
                        <button class="retro-btn del-finish-btn" data-id="${f.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">DEL</button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.edit-finish-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const f = finishingOptions.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (f) openFinishingForm(f);
        });
    });

    tbody.querySelectorAll('.del-finish-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteFinishingOption(btn.getAttribute('data-id')));
    });
}

function openFinishingForm(opt = null) {
    const container = document.getElementById('finishing-form-container');
    if (!container) return;

    editingFinishingId = opt ? opt.id : null;
    const titleEl = document.getElementById('finish-form-title');
    if (titleEl) titleEl.textContent = opt ? `[EDIT FINISHING OPTION: ${opt.name}]` : '[ADD FINISHING OPTION]';

    document.getElementById('finish-edit-id').value = opt ? opt.id : '';
    document.getElementById('finish-name').value = opt ? opt.name : '';
    document.getElementById('finish-extra-price').value = opt ? opt.extra_price : 0;
    document.getElementById('finish-description').value = opt ? (opt.description || '') : '';
    document.getElementById('finish-lead-time').value = opt ? (opt.lead_time_days || 0) : 2;
    document.getElementById('finish-active').value = opt ? String(opt.is_active !== 0 && opt.is_active !== false) : 'true';

    container.style.display = 'block';
    container.scrollIntoView({ behavior: 'smooth' });
}

async function saveFinishingForm() {
    const name = document.getElementById('finish-name')?.value.trim();
    const extraPrice = Number(document.getElementById('finish-extra-price')?.value) || 0;
    const description = document.getElementById('finish-description')?.value.trim();
    const leadTimeDays = Number(document.getElementById('finish-lead-time')?.value) || 0;
    const isActive = document.getElementById('finish-active')?.value === 'true' ? 1 : 0;

    if (!name) {
        showToast("Finishing option name is required!", "error");
        return;
    }

    const saveBtn = document.getElementById('save-finishing-btn');
    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }

    const payload = {
        name,
        extra_price: extraPrice,
        description,
        lead_time_days: leadTimeDays,
        is_active: isActive
    };

    try {
        if (editingFinishingId) {
            await apiClient.put(`/admin/finishing-options/${editingFinishingId}`, payload);
            showToast(`Finishing option '${name}' updated.`);
        } else {
            await apiClient.post('/admin/finishing-options', payload);
            showToast(`Finishing option '${name}' created.`);
        }
        document.getElementById('finishing-form-container').style.display = 'none';
        await refreshFinishingFromAPI();
    } catch (err) {
        showToast(`Error saving finishing option: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = origText || "SAVE FINISHING OPTION"; }
    }
}

async function deleteFinishingOption(id) {
    const f = finishingOptions.find(item => String(item.id) === String(id));
    if (!f) return;

    showConfirmModal("DELETE FINISHING OPTION", `Delete finishing option '${f.name}'?`, async () => {
        try {
            await apiClient.delete(`/admin/finishing-options/${id}`);
            showToast(`Finishing option '${f.name}' deleted.`);
            await refreshFinishingFromAPI();
        } catch (err) {
            showToast(`Error deleting finishing option: ${err.message}`, 'error');
        }
    });
}

// --- 3D PRODUCTION JOBS (7-STAGE WORKFLOW) ---
function renderProductionJobsTable() {
    const tbody = document.getElementById('production-jobs-tbody');
    if (!tbody) return;

    if (productionJobs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:15px; color:#666;">No 3D production jobs in queue. When customer orders with 3D parts are placed, jobs will appear here automatically.</td></tr>';
        return;
    }

    tbody.innerHTML = productionJobs.map(job => {
        const stageColors = {
            'Order Received': '#6b7280',
            'Preparing': '#3b82f6',
            'Printing': '#059669',
            'Finishing': '#8b5cf6',
            'Quality Check': '#f59e0b',
            'Ready': '#10b981',
            'Completed': '#111827',
            'Failed': '#ef4444',
            'Cancelled': '#991b1b'
        };
        const color = stageColors[job.stage] || '#000';
        const updatedDate = job.updated_at ? new Date(job.updated_at).toLocaleDateString('en-IN', { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' }) : '-';

        return `
            <tr>
                <td><strong>#3DJ-${job.id}</strong></td>
                <td><code>#${job.order_number || job.order_id || 'N/A'}</code></td>
                <td><strong>${job.item_name || '3D Printed Part'}</strong></td>
                <td><span class="status-badge" style="background:#7c3aed; color:#fff;">${job.material_name || 'PLA'}</span></td>
                <td>${job.finishing_name || 'Raw Print'}</td>
                <td>${job.assigned_printer ? `🖨️ ${job.assigned_printer}` : '<em style="color:#888;">Unassigned</em>'}</td>
                <td><span class="status-badge" style="background:${color}; color:#fff;">${job.stage}</span></td>
                <td><small style="color:#666;">${updatedDate}</small></td>
                <td>
                    <div style="display:flex; gap:4px;">
                        ${job.stage !== 'Completed' && job.stage !== 'Failed' && job.stage !== 'Cancelled' ? `<button class="retro-btn advance-job-btn" data-id="${job.id}" style="padding:2px 6px; font-size:0.75rem; background:#059669; color:#fff;">NEXT ⏩</button>` : ''}
                        <button class="retro-btn update-job-btn" data-id="${job.id}" style="padding:2px 6px; font-size:0.75rem;">UPDATE</button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.advance-job-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const jobId = btn.getAttribute('data-id');
            try {
                const res = await apiClient.post(`/admin/production-jobs/${jobId}/advance`);
                showToast(`Job #3DJ-${jobId} advanced to stage: ${res.data?.stage || 'Next Stage'}`);
                await refreshProductionJobsFromAPI(activeProdJobStage);
            } catch (err) {
                showToast(`Failed to advance job: ${err.message}`, 'error');
            }
        });
    });

    tbody.querySelectorAll('.update-job-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const jobId = btn.getAttribute('data-id');
            openProductionJobModal(jobId);
        });
    });
}

function openProductionJobModal(jobId) {
    const job = productionJobs.find(j => String(j.id) === String(jobId));
    if (!job) return;

    const modal = document.getElementById('production-job-modal');
    if (!modal) return;

    document.getElementById('job-modal-id').value = job.id;
    document.getElementById('job-modal-title').textContent = `[UPDATE 3D JOB #3DJ-${job.id}: ${job.item_name || ''}]`;
    document.getElementById('job-modal-stage').value = job.stage || 'Order Received';
    document.getElementById('job-modal-machine').value = job.assigned_printer || '';
    document.getElementById('job-modal-time').value = job.print_time_minutes || '';
    document.getElementById('job-modal-weight').value = job.weight_grams || '';
    document.getElementById('job-modal-notes').value = job.notes || '';

    modal.style.display = 'block';
    modal.scrollIntoView({ behavior: 'smooth' });
}

async function saveProductionJobModal() {
    const jobId = document.getElementById('job-modal-id')?.value;
    const stage = document.getElementById('job-modal-stage')?.value;
    const machine = document.getElementById('job-modal-machine')?.value.trim();
    const timeMins = Number(document.getElementById('job-modal-time')?.value) || null;
    const weightGrams = Number(document.getElementById('job-modal-weight')?.value) || null;
    const notes = document.getElementById('job-modal-notes')?.value.trim();

    if (!jobId || !stage) return;

    const saveBtn = document.getElementById('save-job-modal-btn');
    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "UPDATING..."; }

    try {
        await apiClient.put(`/admin/production-jobs/${jobId}/stage`, {
            stage,
            assigned_printer: machine,
            print_time_minutes: timeMins,
            weight_grams: weightGrams,
            notes
        });
        showToast(`Job #3DJ-${jobId} updated to ${stage}.`);
        document.getElementById('production-job-modal').style.display = 'none';
        await refreshProductionJobsFromAPI(activeProdJobStage);
    } catch (err) {
        showToast(`Error updating job: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = origText || "UPDATE JOB"; }
    }
}

// --- CUSTOM 3D REQUESTS (5-STAGE WORKFLOW) ---
function renderCustomRequestsTable() {
    const tbody = document.getElementById('custom-requests-tbody');
    if (!tbody) return;

    if (customRequests.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:15px; color:#666;">No custom 3D printing requests in queue.</td></tr>';
        return;
    }

    tbody.innerHTML = customRequests.map(req => {
        const statusColors = {
            'Pending Review': '#f59e0b',
            'In Review': '#3b82f6',
            'Quoted': '#8b5cf6',
            'Approved': '#059669',
            'Order Created': '#111827',
            'Rejected': '#ef4444'
        };
        const badgeColor = statusColors[req.status] || '#555';
        const fileLink = req.model_file_url ? `<a href="${req.model_file_url}" target="_blank" style="color:#2563eb; text-decoration:underline;"><code>${req.model_file_name || 'Download Model'}</code></a>` : (req.model_file_name || 'N/A');
        const quoteText = req.quoted_price ? `<strong>₹${(Number(req.quoted_price) / 100).toFixed(0)}</strong>` : '<em style="color:#888;">Pending</em>';
        const createdDate = req.created_at ? new Date(req.created_at).toISOString().slice(0, 10) : '-';

        return `
            <tr>
                <td><strong>#CR-${req.id}</strong></td>
                <td>${req.customer_name || 'Customer'}<br><small style="color:#666;">${req.customer_email || ''}</small></td>
                <td>${fileLink}</td>
                <td>${req.requested_material || 'PLA'} / ${req.requested_finishing || 'Raw'}</td>
                <td>${req.dimensions_mm || '-'}<br><small style="color:#666;">${req.volume_cm3 ? req.volume_cm3 + ' cm³' : ''}</small></td>
                <td>${quoteText}</td>
                <td><span class="status-badge" style="background:${badgeColor}; color:#fff;">${req.status}</span></td>
                <td><small style="color:#666;">${createdDate}</small></td>
                <td>
                    <button class="retro-btn retro-btn-primary review-req-btn" data-id="${req.id}" style="padding:2px 8px; font-size:0.75rem;">REVIEW & QUOTE</button>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.review-req-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const reqId = btn.getAttribute('data-id');
            openCustomRequestModal(reqId);
        });
    });
}

function openCustomRequestModal(reqId) {
    const req = customRequests.find(r => String(r.id) === String(reqId));
    if (!req) return;

    const modal = document.getElementById('custom-request-modal');
    if (!modal) return;

    document.getElementById('quote-modal-id').value = req.id;
    document.getElementById('quote-modal-title').textContent = `[CUSTOM REQUEST #CR-${req.id}: ${req.customer_name || 'Customer'}]`;

    const infoBox = document.getElementById('quote-modal-info');
    if (infoBox) {
        infoBox.innerHTML = `
            <div><strong>Customer:</strong> ${req.customer_name || ''} (${req.customer_email || ''} | ${req.customer_phone || 'N/A'})</div>
            <div><strong>Requested Specs:</strong> Material: <b>${req.requested_material || 'Any'}</b> | Color: <b>${req.requested_color || 'Standard'}</b> | Infill: <b>${req.infill_pct ? req.infill_pct + '%' : 'Default'}</b> | Finishing: <b>${req.requested_finishing || 'Raw'}</b></div>
            <div><strong>File:</strong> <code>${req.model_file_name || 'No file'}</code> ${req.model_file_url ? `[<a href="${req.model_file_url}" target="_blank">Download Asset</a>]` : ''}</div>
            ${req.notes ? `<div><strong>Customer Notes:</strong> <em>"${req.notes}"</em></div>` : ''}
            <div><strong>Current Workflow Stage:</strong> <span class="status-badge status-live">${req.status}</span></div>
        `;
    }

    document.getElementById('quote-price').value = req.quoted_price ? Math.round(Number(req.quoted_price) / 100) : '';
    document.getElementById('quote-time-hours').value = req.print_time_hours || '';
    document.getElementById('quote-weight').value = req.material_weight_grams || '';
    document.getElementById('quote-lead-days').value = req.lead_time_days || 3;
    document.getElementById('quote-admin-notes').value = req.admin_notes || '';

    modal.style.display = 'block';
    modal.scrollIntoView({ behavior: 'smooth' });
}

async function submitCustomQuotation() {
    const reqId = document.getElementById('quote-modal-id')?.value;
    const priceRupees = Number(document.getElementById('quote-price')?.value);
    const printTimeHours = Number(document.getElementById('quote-time-hours')?.value) || null;
    const materialWeight = Number(document.getElementById('quote-weight')?.value) || null;
    const leadTimeDays = Number(document.getElementById('quote-lead-days')?.value) || 3;
    const adminNotes = document.getElementById('quote-admin-notes')?.value.trim();

    if (!reqId || !priceRupees || priceRupees <= 0) {
        showToast("Please enter a valid quoted price in ₹!", "error");
        return;
    }

    const saveBtn = document.getElementById('submit-quote-btn');
    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SENDING..."; }

    try {
        await apiClient.put(`/admin/custom-requests/${reqId}/quote`, {
            quoted_price: priceRupees * 100, // paise
            print_time_hours: printTimeHours,
            material_weight_grams: materialWeight,
            lead_time_days: leadTimeDays,
            admin_notes: adminNotes
        });
        showToast(`Quotation of ₹${priceRupees} sent for Request #CR-${reqId}.`);
        document.getElementById('custom-request-modal').style.display = 'none';
        await refreshCustomRequestsFromAPI(activeCustomReqStatus);
    } catch (err) {
        showToast(`Error saving quotation: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = origText || "SUBMIT QUOTATION"; }
    }
}

async function convertCustomRequestToOrder() {
    const reqId = document.getElementById('quote-modal-id')?.value;
    if (!reqId) return;

    showConfirmModal("CONVERT TO LIVE ORDER", `Convert Custom Request #CR-${reqId} into an official paid production order?`, async () => {
        try {
            const res = await apiClient.post(`/admin/custom-requests/${reqId}/convert-to-order`);
            showToast(`Custom request converted to Order #${res.data?.order_number || res.data?.order_id || 'OK'}!`);
            document.getElementById('custom-request-modal').style.display = 'none';
            await refreshCustomRequestsFromAPI(activeCustomReqStatus);
            await refreshProductionJobsFromAPI();
            await refreshOrdersFromAPI();
        } catch (err) {
            showToast(`Conversion failed: ${err.message}`, 'error');
        }
    });
}

async function rejectCustomRequest() {
    const reqId = document.getElementById('quote-modal-id')?.value;
    if (!reqId) return;

    showConfirmModal("REJECT REQUEST", `Reject Custom Request #CR-${reqId}?`, async () => {
        try {
            await apiClient.patch(`/admin/custom-requests/${reqId}/status`, { status: 'Rejected' });
            showToast(`Request #CR-${reqId} rejected.`);
            document.getElementById('custom-request-modal').style.display = 'none';
            await refreshCustomRequestsFromAPI(activeCustomReqStatus);
        } catch (err) {
            showToast(`Error rejecting request: ${err.message}`, 'error');
        }
    });
}

// =============================================================================
// 10A-2. THE MARSHANS: CUSTOM FORGE ORDERS & MANUFACTURING WORKFLOW (STORE 2 ONLY)
// =============================================================================

function renderCustomForgeTable() {
    const tbody = document.getElementById('custom-forge-orders-tbody');
    if (!tbody) return;

    if (!customForgeOrders || customForgeOrders.length === 0) {
        tbody.innerHTML = '<tr><td colspan="12" style="text-align:center; padding:20px; color:#666;">No Custom Forge orders found.</td></tr>';
        return;
    }

    const statusBadgeStyles = {
        'order_placed': 'background: #fef3c7; color: #92400e; border: 1px solid #f59e0b;',
        '3d_printing': 'background: #dbeafe; color: #1e40af; border: 1px solid #3b82f6;',
        'post_processing': 'background: #e0e7ff; color: #3730a3; border: 1px solid #6366f1;',
        'nameplate_fabrication': 'background: #f3e8ff; color: #6b21a8; border: 1px solid #a855f7;',
        'quality_check': 'background: #fef08a; color: #854d0e; border: 1px solid #eab308;',
        'ready_to_ship': 'background: #dcfce7; color: #166534; border: 1px solid #22c55e;',
        'shipped': 'background: #ccfbf1; color: #115e59; border: 1px solid #14b8a6;',
        'delivered': 'background: #10b981; color: #ffffff; border: 1px solid #059669;',
        'cancelled': 'background: #fee2e2; color: #991b1b; border: 1px solid #ef4444;'
    };

    const statusLabels = {
        'order_placed': 'ORDER PLACED',
        '3d_printing': '3D PRINTING',
        'post_processing': 'POST-PROCESSING',
        'nameplate_fabrication': 'NAMEPLATE FAB',
        'quality_check': 'QUALITY CHECK',
        'ready_to_ship': 'READY TO SHIP',
        'shipped': 'SHIPPED',
        'delivered': 'DELIVERED',
        'cancelled': 'CANCELLED'
    };

    tbody.innerHTML = customForgeOrders.map(o => {
        const totalRupees = Math.round((o.total_amount_paise || o.total_price || 0) / 100).toLocaleString('en-IN');
        const badgeStyle = statusBadgeStyles[o.production_status] || 'background: #f1f5f9; color: #334155;';
        const label = statusLabels[o.production_status] || (o.production_status || 'UNKNOWN').toUpperCase();
        const dateStr = o.created_at ? new Date(o.created_at).toLocaleDateString('en-IN') : '-';
        const isCustom = o.custom_mode === 1 || o.custom_mode === true || o.custom_mode_enabled === 1 || o.custom_mode_enabled === true;
        const customBadge = isCustom
            ? '<span class="status-badge" style="background: #e0f2fe; color: #0369a1; font-weight: bold;">ENABLED</span>'
            : '<span class="status-badge" style="background: #f1f5f9; color: #64748b;">OFF</span>';
        const matBadge = o.nameplate_material
            ? `<span class="status-badge" style="background: #e0e7ff; color: #3730a3; font-weight: bold;">${escapeHtml(o.nameplate_material)}</span>`
            : '<span style="color:#888;">-</span>';
        const secondPersonText = (o.customization?.second_name || o.second_customer_name)
            ? `<div style="margin-top:2px; font-size:0.75rem; color:#475569;">+ <strong>${escapeHtml(o.customization?.second_name || o.second_customer_name)}</strong> <small>(${escapeHtml(o.customization?.second_designation || o.second_customer_designation || 'NIL')})</small></div>`
            : '';
        const engravedInfo = o.engraved_name
            ? `<strong>${escapeHtml(o.engraved_name)}</strong><br><small style="color:#555;">${escapeHtml(o.designation || o.engraved_designation || 'NIL')}</small>${secondPersonText}`
            : '<span style="color:#888;">None</span>';

        const custName = o.customer_name || (o.shipping_address && o.shipping_address.name) || 'Customer';
        const custEmail = o.customer_email || (o.shipping_address && o.shipping_address.email) || '';
        const custPhone = o.customer_phone || (o.shipping_address && o.shipping_address.phone) || '-';

        return `
            <tr>
                <td><strong>${escapeHtml(o.order_number)}</strong></td>
                <td>${escapeHtml(custName)}<br><small style="color:#666;">${escapeHtml(custEmail)}</small></td>
                <td>${escapeHtml(custPhone)}</td>
                <td><strong>${escapeHtml(o.variant_name || o.size_label_snapshot || 'Lady Justice')}</strong></td>
                <td>${customBadge}</td>
                <td>${matBadge}</td>
                <td>${engravedInfo}</td>
                <td><strong>₹${totalRupees}</strong></td>
                <td><span class="status-badge" style="background:#ecfdf5; color:#065f46; font-weight:bold;">${escapeHtml((o.payment_status || 'captured').toUpperCase())}</span></td>
                <td><span class="status-badge" style="${badgeStyle}; font-weight:bold;">${label}</span></td>
                <td><small style="color:#666;">${dateStr}</small></td>
                <td>
                    <button class="retro-btn view-cf-order-btn" data-id="${o.id}" style="padding: 2px 8px; font-size: 0.75rem; font-weight: bold;">VIEW DETAILS →</button>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.view-cf-order-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-id');
            openCustomForgeDetailModal(id);
        });
    });
}

async function openCustomForgeDetailModal(orderId) {
    try {
        const requestStoreId = parseInt(apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 2, 10) || 2;
        const reqSeq = ++activeCfDetailRequestSeq;
        const reqSwitchSeq = activeStoreSwitchSeq;
        if (requestStoreId !== 2) {
            showToast('Custom Forge belongs to Store 2 (THE MARSHANS)', 'error');
            return;
        }
        let order = null;
        if (isLocalDevPreviewActive && isLocalDevHost()) {
            const match = (customForgeOrders || []).find(
                (c) => String(c.id) === String(orderId) || String(c.order_number) === String(orderId)
            );
            if (match) {
                order = {
                    ...match,
                    customer_email: match.customer_email || 'collector@example.com',
                    payment_method: match.payment_method || 'PREPAID',
                    subtotal: match.total_amount_paise || 289900,
                    shipping_charge: 8000,
                    total_price: (match.total_amount_paise || 289900) + 8000,
                    shipping_address: match.shipping_address || {
                        recipient_name: match.customer_name,
                        recipient_phone: match.customer_phone,
                        address_line1: '14 Banjara Hills',
                        city: 'Hyderabad',
                        state: 'Telangana',
                        pincode: '500034'
                    },
                    items: [{
                        variant_name: match.size_label,
                        size_label_snapshot: match.size_label,
                        height_mm: String(match.size_label || '').includes('2') ? 610 : 457,
                        custom_mode: match.custom_mode_enabled ? 1 : 0,
                        customization: {
                            engraved_name: match.engraved_name || '',
                            second_name: match.engraved_second_name || '',
                            finish_name: match.nameplate_material || 'Brass Gold'
                        }
                    }]
                };
            }
        } else {
            const res = await apiClient.get(`/admin/custom-forge/orders/${orderId}`);
            order = res?.data?.order || (res?.data?.id ? res.data : null) || res?.order || (res?.id ? res : null);
        }
        if (!order) {
            showToast("Custom Forge order not found", "error");
            return;
        }
        const currentStoreId = parseInt(apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 2, 10) || 2;
        if (reqSeq !== activeCfDetailRequestSeq || reqSwitchSeq !== activeStoreSwitchSeq || currentStoreId !== requestStoreId) {
            return;
        }
        const resolvedCfStoreId = resolveOrderStoreId(order, 2);
        if (resolvedCfStoreId !== 2) {
            showToast('Order does not belong to Store 2 (THE MARSHANS)', 'error');
            return;
        }

        activeCfOrderViewing = order;
        if (!isLocalDevPreviewActive && (order.payment_status || '').toLowerCase() === 'paid' && (order.production_status || '').toLowerCase() === 'order_placed') {
            apiClient.post('/admin/custom-forge/orders/acknowledge', { order_ids: [order.id] })
                .then(() => checkCustomForgeUnreadCount())
                .catch(() => {});
        }
        const modal = document.getElementById('custom-forge-order-modal');
        if (!modal) return;

        // Header
        const titleEl = document.getElementById('cf-detail-title');
        if (titleEl) titleEl.textContent = `[CUSTOM FORGE ORDER: ${order.order_number}]`;
        const dateEl = document.getElementById('cf-detail-date');
        if (dateEl) dateEl.textContent = `Placed on ${new Date(order.created_at).toLocaleString('en-IN')}`;

        // Lifecycle Status Select with Payment-to-Production Enforcement (supports Paid online + Confirmed COD)
        const statusSelect = document.getElementById('cf-detail-status-select');
        const payStatLower = (order.payment_status || '').toLowerCase();
        const isConfirmedCod = String(order.payment_method || '').toUpperCase() === 'COD' && payStatLower !== 'failed' && payStatLower !== 'refunded';
        const isPaidOrCod = payStatLower === 'paid' || isConfirmedCod;
        if (statusSelect) {
            statusSelect.value = order.production_status || 'order_placed';
            const prodStages = ['3d_printing', 'post_processing', 'nameplate_fabrication', 'quality_check', 'ready_to_ship', 'shipped', 'delivered'];
            Array.from(statusSelect.options).forEach(opt => {
                if (prodStages.includes(opt.value)) {
                    opt.disabled = !isPaidOrCod;
                    opt.textContent = opt.value.replace(/_/g, ' ').toUpperCase() + (!isPaidOrCod ? ' (LOCKED: UNPAID)' : '');
                } else {
                    opt.disabled = false;
                    opt.textContent = opt.value.replace(/_/g, ' ').toUpperCase();
                }
            });
        }

        // 3D Model Specs & Customization
        const item = (order.items && order.items[0]) || {};
        const prodNameEl = document.getElementById('cf-detail-prod-name');
        if (prodNameEl) prodNameEl.textContent = 'Lady Justice';
        const sizeVariantEl = document.getElementById('cf-detail-size-variant');
        if (sizeVariantEl) sizeVariantEl.textContent = item.variant_name || item.size_label_snapshot || '-';
        const heightEl = document.getElementById('cf-detail-height-mm');
        if (heightEl) heightEl.textContent = item.height_mm ? `${item.height_mm} mm` : (item.height_mm_snapshot ? `${item.height_mm_snapshot} mm` : '-');

        const isCustom = item.custom_mode === 1 || item.custom_mode === true || item.custom_mode_enabled === 1 || item.custom_mode_enabled === true || order.custom_mode === 1 || order.custom_mode === true;
        const customBadge = document.getElementById('cf-detail-custom-mode-badge');
        const customSec = document.getElementById('cf-detail-customization-section');
        if (customBadge) {
            customBadge.textContent = isCustom ? 'ENABLED' : 'DISABLED';
            customBadge.style.background = isCustom ? '#e0f2fe' : '#f1f5f9';
            customBadge.style.color = isCustom ? '#0369a1' : '#64748b';
        }

        if (customSec) {
            const custData = item.customization || order.customization || {
                engraved_name: order.engraved_name,
                designation: order.designation || order.engraved_designation,
                second_name: order.second_customer_name || order.second_name,
                second_designation: order.second_customer_designation || order.second_designation,
                nameplate_material: order.nameplate_material
            };
            const engName = custData.engraved_name || custData.name;
            if (isCustom && custData && engName) {
                customSec.style.display = 'block';
                const engravedNameEl = document.getElementById('cf-detail-engraved-name');
                if (engravedNameEl) engravedNameEl.textContent = engName || 'N/A';
                const engravedDesigEl = document.getElementById('cf-detail-engraved-desig');
                if (engravedDesigEl) engravedDesigEl.textContent = custData.designation || custData.engraved_designation || 'NIL';

                const secondName = custData.second_name || custData.second_customer_name;
                const secondDesig = custData.second_designation || custData.second_customer_designation;
                const p2Fields = document.getElementById('cf-detail-person2-fields');
                const p2NotAdded = document.getElementById('cf-detail-person2-not-added');
                const secondNameEl = document.getElementById('cf-detail-engraved-second-name');
                const secondDesigEl = document.getElementById('cf-detail-engraved-second-desig');

                if (secondName && String(secondName).trim()) {
                    if (p2Fields) p2Fields.style.display = 'block';
                    if (p2NotAdded) p2NotAdded.style.display = 'none';
                    if (secondNameEl) secondNameEl.textContent = String(secondName).trim();
                    if (secondDesigEl) secondDesigEl.textContent = secondDesig ? String(secondDesig).trim() : 'NIL';
                } else {
                    if (p2Fields) p2Fields.style.display = 'none';
                    if (p2NotAdded) p2NotAdded.style.display = 'block';
                }

                const matEl = document.getElementById('cf-detail-nameplate-mat');
                if (matEl) matEl.textContent = custData.nameplate_material || custData.material || 'N/A';
            } else {
                customSec.style.display = 'none';
            }
        }

        let addr = order.shipping_address;
        if (typeof addr === 'string') {
            try { addr = JSON.parse(addr); } catch (_) {}
        }
        if (typeof addr === 'string') {
            try { addr = JSON.parse(addr); } catch (_) {}
        }

        const recipientName = (addr && typeof addr === 'object' && (addr.name || addr.recipient_name)) || order.customer_name || 'Customer';
        const recipientPhone = (addr && typeof addr === 'object' && (addr.phone || addr.recipient_phone)) || order.customer_phone || '';

        const custName = order.customer_name || recipientName || 'Customer';
        const custEmail = order.customer_email || (addr && typeof addr === 'object' && addr.email) || '-';
        const custPhone = order.customer_phone || recipientPhone || '-';

        // Customer & Order Breakdown
        const custNameEl = document.getElementById('cf-detail-cust-name');
        if (custNameEl) custNameEl.textContent = custName;
        const custEmailEl = document.getElementById('cf-detail-cust-email');
        if (custEmailEl) custEmailEl.textContent = custEmail;
        const custPhoneEl = document.getElementById('cf-detail-cust-phone');
        if (custPhoneEl) custPhoneEl.textContent = custPhone;

        const addrEl = document.getElementById('cf-detail-cust-address');
        if (addrEl) {
            if (addr && typeof addr === 'object') {
                const line1 = addr.address_line1 || addr.address || '';
                const line2 = addr.address_line2 || '';
                const street = [line1, line2].filter(Boolean).join(', ');
                const cityStatePin = [
                    addr.city,
                    [addr.state, addr.postal_code || addr.pincode || addr.zip].filter(Boolean).join(' - ')
                ].filter(Boolean).join(', ');
                const country = addr.country || 'India';
                const deliveryPhone = addr.phone || addr.recipient_phone || order.customer_phone || '';

                addrEl.innerHTML = `
                    <div><strong>Recipient:</strong> <span style="font-weight:900; color:#0f172a;">${escapeHtml(recipientName)}</span></div>
                    <div style="margin-top:2px;">${escapeHtml(street)}</div>
                    <div>${escapeHtml(cityStatePin)}</div>
                    <div>${escapeHtml(country)}</div>
                    <div style="margin-top:4px; font-weight:bold; color:#1e293b;">📞 Delivery Contact: <span style="font-family:monospace;">${escapeHtml(deliveryPhone || 'N/A')}</span></div>
                `;
            } else {
                addrEl.textContent = escapeHtml(String(addr || 'No address provided.'));
            }
        }

        const subtotalPaise = order.subtotal_paise !== undefined ? order.subtotal_paise : order.subtotal;
        const subtotalEl = document.getElementById('cf-detail-subtotal');
        if (subtotalEl) subtotalEl.textContent = `₹${Math.round((subtotalPaise || 0) / 100).toLocaleString('en-IN')}`;

        const shipFee = order.shipping_fee_paise !== undefined ? order.shipping_fee_paise : (order.shipping_charge || 0);
        const totalPaise = order.total_amount_paise !== undefined ? order.total_amount_paise : order.total_price;
        const discountPaise = order.discount_total !== undefined ? order.discount_total : (order.discount_amount || (order.discount_total_rupees ? order.discount_total_rupees * 100 : Math.max(0, ((subtotalPaise || 0) + shipFee) - (totalPaise || 0))));

        const discountRowEl = document.getElementById('cf-detail-discount-row');
        const discountEl = document.getElementById('cf-detail-discount');
        const couponEl = document.getElementById('cf-detail-coupon-code');
        if (discountPaise > 0) {
            if (discountRowEl) discountRowEl.style.display = 'block';
            if (discountEl) discountEl.textContent = `-₹${Math.round(discountPaise / 100).toLocaleString('en-IN')}`;
            if (couponEl) {
                couponEl.textContent = order.coupon_code ? `(${order.coupon_code})` : '';
                couponEl.style.display = order.coupon_code ? 'inline' : 'none';
            }
        } else {
            if (discountRowEl) discountRowEl.style.display = 'none';
        }

        const shipEl = document.getElementById('cf-detail-shipping');
        if (shipEl) {
            shipEl.textContent = shipFee > 0 ? `₹${Math.round(shipFee / 100).toLocaleString('en-IN')}` : 'FREE';
        }
        const codFeePaise = order.cod_fee !== undefined ? Number(order.cod_fee || 0) : (order.cod_fee_rupees ? Number(order.cod_fee_rupees) * 100 : 0);
        const codRowEl = document.getElementById('cf-detail-cod-row');
        const codFeeEl = document.getElementById('cf-detail-cod-fee');
        if (codRowEl && codFeeEl) {
            if (codFeePaise > 0) {
                codRowEl.style.display = 'block';
                codFeeEl.textContent = `₹${Math.round(codFeePaise / 100).toLocaleString('en-IN')}`;
            } else {
                codRowEl.style.display = 'none';
            }
        }
        const totalEl = document.getElementById('cf-detail-total');
        if (totalEl) totalEl.textContent = `₹${Math.round((totalPaise || 0) / 100).toLocaleString('en-IN')}`;
        const payStatusEl = document.getElementById('cf-detail-pay-status');
        if (payStatusEl) {
            const pStat = String(order.payment_status || 'pending').toUpperCase();
            payStatusEl.textContent = pStat;
            payStatusEl.className = `status-badge ${pStat === 'PAID' ? 'status-live' : (pStat === 'REFUNDED' ? 'status-cancelled' : 'status-upcoming')}`;
        }
        const cfPayMetaEl = document.getElementById('cf-detail-pay-meta');
        if (cfPayMetaEl) {
            const mStr = order.payment_method ? `Method: <strong>${escapeHtml(order.payment_method)}</strong>` : '';
            const gwStr = order.gateway_order_id ? `Ref: <span style="font-family:monospace;">${escapeHtml(order.gateway_order_id)}</span>` : '';
            const metaText = [mStr, gwStr].filter(Boolean).join(' | ');
            cfPayMetaEl.innerHTML = metaText;
            cfPayMetaEl.style.display = metaText ? 'block' : 'none';
        }

        bindShiprocketAndRefundControls({
            prefix: 'cf',
            order,
            isCustomForge: true,
            activeStoreId: resolvedCfStoreId,
            onRefresh: async () => {
                await Promise.allSettled([refreshCustomForgeOrdersFromAPI(), openCustomForgeDetailModal(order.id)]);
            }
        });

        // Production Audit Trail
        const timelineEl = document.getElementById('cf-timeline-container');
        if (timelineEl) {
            const history = Array.isArray(order.status_history) ? order.status_history : [];
            if (history.length === 0) {
                timelineEl.innerHTML = '<div style="color:#888;">No history records available.</div>';
            } else {
                timelineEl.innerHTML = history.map(h => {
                    const timeStr = h.created_at ? new Date(h.created_at).toLocaleString('en-IN') : '-';
                    const statusText = (h.new_status || h.status || '').toUpperCase();
                    const noteText = h.note || h.notes || '';
                    const actorText = h.changed_by ? ` (by ${escapeHtml(h.changed_by)})` : '';
                    return `
                        <div style="padding: 6px 0; border-bottom: 1px solid #f1f5f9; display: flex; justify-content: space-between; align-items: center;">
                            <div>
                                <span class="status-badge" style="background:#e2e8f0; color:#1e293b; font-weight:bold; font-size:0.75rem;">${escapeHtml(statusText)}</span>
                                ${noteText ? `<span style="margin-left: 8px; color: #475569;">${escapeHtml(noteText)}</span>` : ''}
                                <small style="color: #64748b; margin-left: 4px;">${actorText}</small>
                            </div>
                            <small style="color: #94a3b8;">${timeStr}</small>
                        </div>
                    `;
                }).join('');
            }
        }

        modal.style.display = 'flex';
    } catch (err) {
        showToast(`Error loading order details: ${err.message}`, 'error');
    }
}

async function updateCustomForgeStatus() {
    if (!activeCfOrderViewing || !activeCfOrderViewing.id) {
        showToast("No active Custom Forge order selected", "error");
        return;
    }

    const selectEl = document.getElementById('cf-detail-status-select');
    const targetStatus = selectEl ? selectEl.value : null;
    if (!targetStatus) return;

    const prodStages = ['3d_printing', 'post_processing', 'nameplate_fabrication', 'quality_check', 'ready_to_ship', 'shipped', 'delivered'];
    const pLower = (activeCfOrderViewing.payment_status || '').toLowerCase();
    const isCodConfirmed = String(activeCfOrderViewing.payment_method || '').toUpperCase() === 'COD' && pLower !== 'failed' && pLower !== 'refunded';
    const isPaidOrCod = pLower === 'paid' || isCodConfirmed;
    if (prodStages.includes(targetStatus) && !isPaidOrCod) {
        showToast(`Cannot enter production: Order #${activeCfOrderViewing.order_number} is unpaid (payment_status: ${activeCfOrderViewing.payment_status}). Only verified paid or confirmed COD orders can enter production.`, "error");
        return;
    }

    const btn = document.getElementById('cf-update-status-btn');
    const origText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = "UPDATING..."; }

    try {
        await apiClient.patch(`/admin/custom-forge/orders/${activeCfOrderViewing.id}/status`, {
            status: targetStatus,
            notes: `Status updated via Admin Operations Terminal`
        });
        showToast(`Order #${activeCfOrderViewing.order_number} status updated to ${targetStatus.toUpperCase()}.`);
        await openCustomForgeDetailModal(activeCfOrderViewing.id);
        await refreshCustomForgeOrdersFromAPI();
    } catch (err) {
        showToast(`Failed to update status: ${err.message}`, "error");
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = origText || "UPDATE STATUS"; }
    }
}

// =============================================================================
// 10B. CHIPAKK: PRODUCTION-MATERIAL INVENTORY & STOCK MOVEMENTS (STORE 1 ONLY)
// =============================================================================

async function refreshChipakkMaterialsFromAPI() {
    try {
        const res = await apiClient.get('/admin/production-inventory/materials');
        const raw = res?.data || (Array.isArray(res) ? res : []);
        chipakkMaterials = Array.isArray(raw) ? raw : [];
        renderChipakkMaterialsTable();
        updateChipakkInventoryKPIs();
        populateChipakkMaterialSelects();
    } catch (err) {
        console.warn('[refreshChipakkMaterialsFromAPI]', err.message);
    }
}

function updateChipakkInventoryKPIs() {
    const totalCountEl = document.getElementById('stat-chipakk-mat-count');
    const lowCountEl = document.getElementById('stat-chipakk-mat-low');
    const valueEl = document.getElementById('stat-chipakk-mat-value');
    const banner = document.getElementById('chipakk-mat-alert-banner');
    const bannerText = document.getElementById('chipakk-mat-alert-text');

    if (!totalCountEl) return;

    const totalCount = chipakkMaterials.length;
    const lowStockItems = chipakkMaterials.filter(m => m.is_low_stock && m.is_active);
    const lowCount = lowStockItems.length;

    let totalValuePaise = 0;
    chipakkMaterials.forEach(m => {
        if (m.is_active) {
            totalValuePaise += (Number(m.stock) || 0) * (Number(m.cost) || 0);
        }
    });

    totalCountEl.textContent = totalCount;
    lowCountEl.textContent = lowCount;
    if (valueEl) valueEl.textContent = '₹' + Math.round(totalValuePaise / 100).toLocaleString('en-IN');

    if (lowCount > 0 && banner && bannerText) {
        banner.style.display = 'block';
        bannerText.textContent = `${lowCount} material(s) at or below safety reorder threshold: ${lowStockItems.map(m => `${m.name} (${m.stock} ${m.unit})`).join(', ')}`;
    } else if (banner) {
        banner.style.display = 'none';
    }
}

function populateChipakkMaterialSelects() {
    // 1. Types filter
    const typeSelect = document.getElementById('chipakk-mat-type-filter');
    if (typeSelect) {
        const currentVal = typeSelect.value;
        const types = [...new Set(chipakkMaterials.map(m => m.type).filter(Boolean))];
        typeSelect.innerHTML = '<option value="">All Material Types</option>' + types.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
        typeSelect.value = currentVal;
    }

    // 2. Movement material dropdown
    const movSelect = document.getElementById('chipakk-mov-material');
    if (movSelect) {
        const cur = movSelect.value;
        movSelect.innerHTML = '<option value="">-- Choose Material --</option>' + chipakkMaterials.filter(m => m.is_active).map(m => {
            return `<option value="${m.id}" data-unit="${escapeHtml(m.unit)}" data-stock="${m.stock}" data-safety="${m.safety_stock}" data-cost="${(m.cost / 100).toFixed(2)}">${escapeHtml(m.name)} (${escapeHtml(m.sku || 'No SKU')}) - ${m.stock} ${escapeHtml(m.unit)}</option>`;
        }).join('');
        if (cur) movSelect.value = cur;
    }

    // 3. History filter dropdown
    const histSelect = document.getElementById('chipakk-hist-mat-filter');
    if (histSelect) {
        const cur = histSelect.value;
        histSelect.innerHTML = '<option value="">All Materials</option>' + chipakkMaterials.map(m => {
            return `<option value="${m.id}">${escapeHtml(m.name)} (${escapeHtml(m.sku || 'No SKU')})</option>`;
        }).join('');
        if (cur) histSelect.value = cur;
    }
}

function renderChipakkMaterialsTable() {
    const tbody = document.getElementById('chipakk-materials-tbody');
    if (!tbody) return;

    const query = (document.getElementById('chipakk-mat-search')?.value || '').toLowerCase().trim();
    const filterType = document.getElementById('chipakk-mat-type-filter')?.value || '';
    const lowOnly = document.getElementById('chipakk-mat-low-filter')?.checked || false;

    const filtered = chipakkMaterials.filter(m => {
        const matchQ = !query ||
            (m.name || '').toLowerCase().includes(query) ||
            (m.sku || '').toLowerCase().includes(query) ||
            (m.type || '').toLowerCase().includes(query) ||
            (m.supplier || '').toLowerCase().includes(query);
        const matchT = !filterType || m.type === filterType;
        const matchL = !lowOnly || m.is_low_stock;
        return matchQ && matchT && matchL;
    });

    if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; padding: 25px; color: #666;">No production materials match your filters. Click "+ ADD MATERIAL" to create one.</td></tr>';
        return;
    }

    tbody.innerHTML = filtered.map(m => {
        const isLow = m.is_low_stock;
        const isAct = m.is_active;
        const costDisp = m.cost_rupees || (m.cost ? (m.cost / 100).toFixed(2) : '0.00');

        return `
            <tr style="${!isAct ? 'opacity: 0.6; background: #fafafa;' : ''}">
                <td><code style="font-weight: 700; background: #f3f4f6; padding: 2px 6px; border: 1px solid #ddd;">${escapeHtml(m.sku || '—')}</code></td>
                <td>
                    <strong>${escapeHtml(m.name)}</strong>
                </td>
                <td><span class="status-badge" style="background: #3b82f6; color: #fff;">${escapeHtml(m.type)}</span></td>
                <td>${escapeHtml(m.color || '—')}</td>
                <td>
                    <span style="font-weight: 900; font-size: 1rem; color: ${isLow ? '#dc2626' : '#059669'};">
                        ${Number(m.stock).toLocaleString()} ${escapeHtml(m.unit)}
                    </span>
                    ${isLow ? '<span class="status-badge status-inactive" style="margin-left: 4px; font-size: 0.68rem;">LOW</span>' : ''}
                </td>
                <td>${Number(m.safety_stock).toLocaleString()} ${escapeHtml(m.unit)}</td>
                <td>${Number(m.reorder_quantity).toLocaleString()} ${escapeHtml(m.unit)}</td>
                <td>₹${costDisp}</td>
                <td>${escapeHtml(m.supplier || '—')}</td>
                <td>
                    <span class="status-badge ${isAct ? 'status-live' : 'status-inactive'}">
                        ${isAct ? 'ACTIVE' : 'INACTIVE'}
                    </span>
                </td>
                <td style="text-align: right;">
                    <div style="display: flex; gap: 4px; justify-content: flex-end; flex-wrap: wrap;">
                        <button class="retro-btn chipakk-record-mov-btn" data-id="${m.id}" title="Record Stock Movement" style="padding: 2px 8px; font-size: 0.72rem; background: #f59e0b; color: #000; font-weight: bold;">⚡ MOVE</button>
                        <button class="retro-btn chipakk-edit-mat-btn" data-id="${m.id}" title="Edit Material" style="padding: 2px 8px; font-size: 0.72rem;">✏️ EDIT</button>
                        <button class="retro-btn chipakk-toggle-mat-btn" data-id="${m.id}" data-active="${isAct ? '1' : '0'}" title="${isAct ? 'Deactivate' : 'Activate'}" style="padding: 2px 6px; font-size: 0.72rem; background: ${isAct ? '#fee2e2' : '#dcfce7'}; color: ${isAct ? '#991b1b' : '#166534'};">
                            ${isAct ? 'DEACT' : 'ACT'}
                        </button>
                        <button class="retro-btn chipakk-view-hist-btn" data-id="${m.id}" title="View Movement History" style="padding: 2px 6px; font-size: 0.72rem;">📜</button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    // Wire up row buttons
    tbody.querySelectorAll('.chipakk-record-mov-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const m = chipakkMaterials.find(x => String(x.id) === btn.getAttribute('data-id'));
            openChipakkMovementModal(m);
        });
    });

    tbody.querySelectorAll('.chipakk-edit-mat-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const m = chipakkMaterials.find(x => String(x.id) === btn.getAttribute('data-id'));
            openChipakkMaterialModal(m);
        });
    });

    tbody.querySelectorAll('.chipakk-toggle-mat-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const id = btn.getAttribute('data-id');
            const currentActive = btn.getAttribute('data-active') === '1';
            const m = chipakkMaterials.find(x => String(x.id) === String(id));
            const confirmMsg = currentActive
                ? `Deactivate material "${m?.name || id}"? It will not appear in production stock forms.`
                : `Reactivate material "${m?.name || id}"?`;
            if (!confirm(confirmMsg)) return;

            try {
                if (currentActive) {
                    await apiClient.delete(`/admin/production-inventory/materials/${id}`);
                } else {
                    await apiClient.put(`/admin/production-inventory/materials/${id}`, { active: true });
                }
                showToast(`Material status updated successfully`);
                await refreshChipakkMaterialsFromAPI();
            } catch (err) {
                showToast(`Failed to update material: ${err.message}`, 'error');
            }
        });
    });

    tbody.querySelectorAll('.chipakk-view-hist-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-id');
            openChipakkHistoryModal(id);
        });
    });
}

function openChipakkMaterialModal(material = null) {
    const modal = document.getElementById('modal-chipakk-material');
    const title = document.getElementById('chipakk-mat-modal-title');
    const idInput = document.getElementById('chipakk-mat-id');
    const nameInput = document.getElementById('chipakk-mat-name');
    const skuInput = document.getElementById('chipakk-mat-sku');
    const typeInput = document.getElementById('chipakk-mat-type');
    const colorInput = document.getElementById('chipakk-mat-color');
    const unitSelect = document.getElementById('chipakk-mat-unit');
    const stockInput = document.getElementById('chipakk-mat-stock');
    const stockWrap = document.getElementById('chipakk-mat-initial-stock-wrap');
    const costInput = document.getElementById('chipakk-mat-cost');
    const safetyInput = document.getElementById('chipakk-mat-safety-stock');
    const reorderInput = document.getElementById('chipakk-mat-reorder-qty');
    const supplierInput = document.getElementById('chipakk-mat-supplier');
    const activeCheck = document.getElementById('chipakk-mat-active');

    if (!modal) return;

    if (material) {
        title.textContent = `[EDIT PRODUCTION MATERIAL: ${material.sku || material.name}]`;
        idInput.value = material.id;
        nameInput.value = material.name || '';
        skuInput.value = material.sku || '';
        typeInput.value = material.type || 'Vinyl';
        colorInput.value = material.color || '';
        unitSelect.value = material.unit || 'meters';
        if (stockWrap) stockWrap.style.display = 'none';
        costInput.value = material.cost ? (Number(material.cost) / 100).toFixed(2) : '0.00';
        safetyInput.value = material.safety_stock || 0;
        reorderInput.value = material.reorder_quantity || 0;
        supplierInput.value = material.supplier || '';
        activeCheck.checked = material.is_active;
    } else {
        title.textContent = '[ADD NEW PRODUCTION MATERIAL]';
        idInput.value = '';
        nameInput.value = '';
        skuInput.value = '';
        typeInput.value = 'Vinyl';
        colorInput.value = '';
        unitSelect.value = 'meters';
        if (stockWrap) stockWrap.style.display = 'block';
        if (stockInput) stockInput.value = '0.00';
        costInput.value = '0.00';
        safetyInput.value = '50';
        reorderInput.value = '100';
        supplierInput.value = '';
        activeCheck.checked = true;
    }

    modal.style.display = 'flex';
}

function closeChipakkMaterialModal() {
    const modal = document.getElementById('modal-chipakk-material');
    if (modal) modal.style.display = 'none';
}

async function saveChipakkMaterial(e) {
    if (e && e.preventDefault) e.preventDefault();
    const id = document.getElementById('chipakk-mat-id')?.value;
    const name = document.getElementById('chipakk-mat-name')?.value.trim();
    const sku = document.getElementById('chipakk-mat-sku')?.value.trim();
    const type = document.getElementById('chipakk-mat-type')?.value.trim();
    const color = document.getElementById('chipakk-mat-color')?.value.trim();
    const unit = document.getElementById('chipakk-mat-unit')?.value;
    const costRupees = parseFloat(document.getElementById('chipakk-mat-cost')?.value || '0');
    const safetyStock = parseFloat(document.getElementById('chipakk-mat-safety-stock')?.value || '0');
    const reorderQuantity = parseFloat(document.getElementById('chipakk-mat-reorder-qty')?.value || '0');
    const supplier = document.getElementById('chipakk-mat-supplier')?.value.trim();
    const active = document.getElementById('chipakk-mat-active')?.checked;

    if (!name || !type || !unit) {
        showToast('Name, type, and unit are required fields', 'error');
        return;
    }

    const payload = {
        name,
        sku: sku || undefined,
        type,
        color: color || null,
        unit,
        cost: Math.round(costRupees * 100),
        safety_stock: safetyStock,
        reorder_quantity: reorderQuantity,
        supplier: supplier || null,
        active: active ? 1 : 0
    };

    const saveBtn = document.getElementById('btn-save-chipakk-mat');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'SAVING...'; }

    try {
        if (id) {
            await apiClient.put(`/admin/production-inventory/materials/${id}`, payload);
            showToast(`Material "${name}" updated successfully`);
        } else {
            const initialStock = parseFloat(document.getElementById('chipakk-mat-stock')?.value || '0');
            payload.stock = initialStock;
            await apiClient.post('/admin/production-inventory/materials', payload);
            showToast(`Material "${name}" created successfully`);
        }
        closeChipakkMaterialModal();
        await refreshChipakkMaterialsFromAPI();
    } catch (err) {
        showToast(`Failed to save material: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'SAVE MATERIAL'; }
    }
}

function openChipakkMovementModal(material = null) {
    const modal = document.getElementById('modal-chipakk-movement');
    const matSelect = document.getElementById('chipakk-mov-material');
    const typeSelect = document.getElementById('chipakk-mov-type');
    const dirWrap = document.getElementById('chipakk-mov-direction-wrap');
    const qtyInput = document.getElementById('chipakk-mov-qty');
    const costInput = document.getElementById('chipakk-mov-cost');
    const refInput = document.getElementById('chipakk-mov-ref');
    const notesInput = document.getElementById('chipakk-mov-notes');
    const infoBox = document.getElementById('chipakk-mov-current-info');
    const curStockEl = document.getElementById('chipakk-mov-cur-stock');
    const curSafetyEl = document.getElementById('chipakk-mov-cur-safety');
    const unitLabel = document.getElementById('chipakk-mov-unit-label');

    if (!modal) return;

    populateChipakkMaterialSelects();

    if (material) {
        matSelect.value = material.id;
        if (infoBox) {
            infoBox.style.display = 'block';
            if (curStockEl) curStockEl.textContent = `${material.stock} ${material.unit}`;
            if (curSafetyEl) curSafetyEl.textContent = `${material.safety_stock} ${material.unit}`;
        }
        if (unitLabel) unitLabel.textContent = `(${material.unit})`;
        if (costInput && material.cost) costInput.value = (material.cost / 100).toFixed(2);
    } else {
        matSelect.value = '';
        if (infoBox) infoBox.style.display = 'none';
        if (unitLabel) unitLabel.textContent = '';
        if (costInput) costInput.value = '';
    }

    typeSelect.value = 'PURCHASE';
    if (dirWrap) dirWrap.style.display = 'none';
    qtyInput.value = '';
    refInput.value = '';
    notesInput.value = '';

    modal.style.display = 'flex';
}

function closeChipakkMovementModal() {
    const modal = document.getElementById('modal-chipakk-movement');
    if (modal) modal.style.display = 'none';
}

async function saveChipakkMovement(e) {
    if (e && e.preventDefault) e.preventDefault();
    const materialId = document.getElementById('chipakk-mov-material')?.value;
    const type = document.getElementById('chipakk-mov-type')?.value;
    const direction = document.getElementById('chipakk-mov-direction')?.value || 'add';
    const quantity = parseFloat(document.getElementById('chipakk-mov-qty')?.value || '0');
    const costRupees = parseFloat(document.getElementById('chipakk-mov-cost')?.value || '0');
    const referenceId = document.getElementById('chipakk-mov-ref')?.value.trim();
    const notes = document.getElementById('chipakk-mov-notes')?.value.trim();

    if (!materialId) {
        showToast('Please select a material', 'error');
        return;
    }
    if (!quantity || isNaN(quantity) || quantity <= 0) {
        showToast('Quantity must be greater than 0', 'error');
        return;
    }

    const payload = {
        materialId: parseInt(materialId, 10),
        type,
        quantity,
        direction: type === 'ADJUSTMENT' ? direction : undefined,
        costPerUnit: costRupees > 0 ? Math.round(costRupees * 100) : undefined,
        referenceId: referenceId || undefined,
        notes: notes || undefined
    };

    const saveBtn = document.getElementById('btn-save-chipakk-mov');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'RECORDING...'; }

    try {
        const res = await apiClient.post('/admin/production-inventory/movements', payload);
        const resultingStock = res?.data?.movement?.resulting_stock ?? res?.data?.material?.stock;
        showToast(`Stock updated! New balance: ${resultingStock}`);
        closeChipakkMovementModal();
        await refreshChipakkMaterialsFromAPI();
    } catch (err) {
        showToast(`Stock movement failed: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'RECORD MOVEMENT'; }
    }
}

async function openChipakkHistoryModal(materialId = null) {
    const modal = document.getElementById('modal-chipakk-movement-history');
    if (!modal) return;

    populateChipakkMaterialSelects();

    const matFilter = document.getElementById('chipakk-hist-mat-filter');
    if (matFilter) {
        matFilter.value = materialId ? String(materialId) : '';
    }

    modal.style.display = 'flex';
    await refreshChipakkMovements();
}

function closeChipakkHistoryModal() {
    const modal = document.getElementById('modal-chipakk-movement-history');
    if (modal) modal.style.display = 'none';
}

async function refreshChipakkMovements() {
    const tbody = document.getElementById('chipakk-history-tbody');
    if (!tbody) return;

    const materialId = document.getElementById('chipakk-hist-mat-filter')?.value || '';
    const type = document.getElementById('chipakk-hist-type-filter')?.value || '';

    tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 20px; color: #666;">Loading movement history...</td></tr>';

    try {
        const queryParams = { limit: 100 };
        if (materialId) queryParams.materialId = materialId;
        if (type) queryParams.type = type;

        const res = await apiClient.get('/admin/production-inventory/movements', queryParams);
        const data = res?.data || res;
        const movements = data?.movements || [];

        const countEl = document.getElementById('stat-chipakk-movements-count');
        if (countEl && data?.total !== undefined) {
            countEl.textContent = data.total;
        }

        if (movements.length === 0) {
            tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 25px; color: #666;">No stock movements recorded yet.</td></tr>';
            return;
        }

        const typeColors = {
            PURCHASE: '#059669',
            CONSUMPTION: '#2563eb',
            WASTE: '#dc2626',
            ADJUSTMENT: '#d97706',
            RETURN: '#7c3aed'
        };

        tbody.innerHTML = movements.map(mv => {
            const isAddition = mv.type === 'PURCHASE' || mv.type === 'RETURN' || (mv.resulting_stock > mv.previous_stock);
            const deltaSign = isAddition ? '+' : '-';
            const deltaColor = isAddition ? '#059669' : '#dc2626';
            const dt = mv.created_at ? new Date(mv.created_at).toLocaleString() : '—';

            return `
                <tr>
                    <td style="font-size: 0.8rem; white-space: nowrap;">${dt}</td>
                    <td>
                        <strong>${escapeHtml(mv.material_name || 'Material #' + mv.material_id)}</strong>
                        ${mv.material_sku ? `<br><small style="color: #666;">${escapeHtml(mv.material_sku)}</small>` : ''}
                    </td>
                    <td>
                        <span class="status-badge" style="background: ${typeColors[mv.type] || '#666'}; color: #fff;">
                            ${escapeHtml(mv.type)}
                        </span>
                    </td>
                    <td>
                        <span style="font-weight: 700; color: ${deltaColor};">
                            ${deltaSign}${Number(mv.quantity).toLocaleString()} ${escapeHtml(mv.material_unit || '')}
                        </span>
                    </td>
                    <td style="font-size: 0.82rem;">
                        ${Number(mv.previous_stock).toLocaleString()} ➔ <strong>${Number(mv.resulting_stock).toLocaleString()}</strong>
                    </td>
                    <td><code style="font-size: 0.78rem;">${escapeHtml(mv.reference_id || '—')}</code></td>
                    <td style="font-size: 0.8rem; color: #555;">${escapeHtml(mv.created_by || 'admin')}</td>
                    <td style="font-size: 0.8rem; max-width: 200px; word-break: break-word;">${escapeHtml(mv.notes || '—')}</td>
                </tr>
            `;
        }).join('');
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 20px; color: #dc2626;">Failed to load history: ${escapeHtml(err.message)}</td></tr>`;
    }
}

// =============================================================================
// 11. VISUAL STORE BUILDER MANAGEMENT (LEGACY)
// =============================================================================

function renderStoreBuilder() {
    // 1. Populate Announcement Bar controls
    // Use the store-scoped settings flow (siteSettings) as the primary source of truth so that
    // an asynchronous or stale announcementBarConfig from a previous store never overwrites the active toggle.
    if (announcementBarConfig) {
        const textInput = document.getElementById('set-announcement');
        const activeSelect = document.getElementById('set-announcement-active');
        if (textInput && announcementBarConfig.text !== undefined && !textInput.value) {
            textInput.value = announcementBarConfig.text;
        }
        if (activeSelect) {
            if (siteSettings && siteSettings.announcement_active !== undefined) {
                activeSelect.value = String(siteSettings.announcement_active === true || siteSettings.announcement_active === 'true' || siteSettings.announcement_active === 1);
            } else if (announcementBarConfig.enabled !== undefined) {
                activeSelect.value = String(announcementBarConfig.enabled);
            }
        }
    }

    // 2. Populate Hero Mode & Fixed Banner controls
    const activeHeroMode = heroConfig?.mode || 'fixed';
    if (typeof window.__chipakk_toggle_hero_mode === 'function') {
        window.__chipakk_toggle_hero_mode(activeHeroMode);
    }

    if (heroConfig?.fixed_banner) {
        const fb = heroConfig.fixed_banner;
        const eyebrowEnable = document.getElementById('hero-opt-eyebrow-enable');
        const eyebrowText = document.getElementById('hero-opt-eyebrow-text');
        const titleEnable = document.getElementById('hero-opt-title-enable');
        const titleText = document.getElementById('hero-opt-title-text');
        const descEnable = document.getElementById('hero-opt-desc-enable');
        const descText = document.getElementById('hero-opt-desc-text');
        const btn1Enable = document.getElementById('hero-opt-btn1-enable');
        const btn1Text = document.getElementById('hero-opt-btn1-text');
        const btn1Url = document.getElementById('hero-opt-btn1-url');
        const btn2Enable = document.getElementById('hero-opt-btn2-enable');
        const btn2Text = document.getElementById('hero-opt-btn2-text');
        const btn2Url = document.getElementById('hero-opt-btn2-url');
        const imgUrl = document.getElementById('hero-fixed-image-url');
        const prevImg = document.getElementById('hero-fixed-preview-img');
        const noImg = document.getElementById('hero-fixed-no-img');

        if (eyebrowEnable && fb.show_eyebrow !== undefined) eyebrowEnable.checked = Boolean(fb.show_eyebrow);
        if (eyebrowText && fb.eyebrow !== undefined) eyebrowText.value = fb.eyebrow;
        if (titleEnable && fb.show_title !== undefined) titleEnable.checked = Boolean(fb.show_title);
        if (titleText && fb.title !== undefined) titleText.value = fb.title;
        if (descEnable && fb.show_description !== undefined) descEnable.checked = Boolean(fb.show_description);
        if (descText && fb.description !== undefined) descText.value = fb.description;
        if (btn1Enable && fb.show_primary_btn !== undefined) btn1Enable.checked = Boolean(fb.show_primary_btn);
        if (btn1Text && fb.primary_btn_text !== undefined) btn1Text.value = fb.primary_btn_text;
        if (btn1Url && fb.primary_btn_url !== undefined) btn1Url.value = fb.primary_btn_url;
        if (btn2Enable && fb.show_secondary_btn !== undefined) btn2Enable.checked = Boolean(fb.show_secondary_btn);
        if (btn2Text && fb.secondary_btn_text !== undefined) btn2Text.value = fb.secondary_btn_text;
        if (btn2Url && fb.secondary_btn_url !== undefined) btn2Url.value = fb.secondary_btn_url;
        if (imgUrl && fb.image_url !== undefined) {
            imgUrl.value = fb.image_url;
            if (prevImg) {
                prevImg.src = fb.image_url;
                prevImg.style.display = fb.image_url ? 'block' : 'none';
            }
            if (noImg) {
                noImg.style.display = fb.image_url ? 'none' : 'block';
            }
        }
    }

    if (typeof window.__chipakk_update_hero_live_preview === 'function') {
        window.__chipakk_update_hero_live_preview();
    }

    renderHeroGroupsList();
    renderPromoBannersList();
    renderStoreSectionsList();
}

function renderHeroGroupsList() {
    const container = document.getElementById('hero-slides-container');
    if (!container) return;

    container.innerHTML = heroGroups.map(group => `
        <div class="retro-panel" style="background:#fff; margin-bottom:15px;">
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1.5px solid #000; padding-bottom:8px; margin-bottom:10px;">
                <h4 style="margin:0; font-weight:900;">${group.group_name}</h4>
                <div style="display:flex; gap:6px;">
                    <span class="status-badge ${group.active ? 'status-live' : 'status-inactive'}">${group.active ? 'ACTIVE HERO' : 'INACTIVE'}</span>
                    <button class="retro-btn toggle-hero-group-btn" data-id="${group.id}" style="padding:2px 6px; font-size:0.75rem;">ACTIVATE</button>
                </div>
            </div>
            <div class="slides-list" style="display:flex; flex-direction:column; gap:8px;">
                ${(group.slides || []).map(slide => `
                    <div style="display:flex; justify-content:space-between; align-items:center; background:#f9f9f9; padding:8px; border:1px solid #ddd;">
                        <div style="display:flex; align-items:center; gap:10px;">
                            <img src="${slide.image_url}" style="width:40px; height:40px; object-fit:cover; border:1px solid #000;">
                            <div>
                                <strong>${slide.title}</strong><br>
                                <small style="color:#666;">${slide.subtitle || ''}</small>
                            </div>
                        </div>
                        <span class="status-badge status-live">${slide.cta_text || 'CTA'}</span>
                    </div>
                `).join('') || '<small>No slides in this hero group.</small>'}
            </div>
        </div>
    `).join('') || '<p>No hero groups created.</p>';

    container.querySelectorAll('.toggle-hero-group-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const gId = Number(btn.getAttribute('data-id'));
            heroGroups.forEach(g => g.active = (g.id === gId));
            renderHeroGroupsList();
            try {
                await apiClient.put('/admin/store-builder', { hero_groups: heroGroups, promo_banners: promoBanners, sections: storeSections });
                showToast("Active hero banner group updated.");
            } catch (err) {
                showToast(`Error updating store builder: ${err.message}`, 'error');
            }
        });
    });
}

function openHeroSlideForm(groupId) {
    const container = document.getElementById('hero-slide-form-container');
    if (!container) return;
    container.style.display = 'block';
    container.scrollIntoView({ behavior: 'smooth' });
}

function saveHeroSlideForm() {
    const title = document.getElementById('hero-slide-title')?.value.trim();
    const subtitle = document.getElementById('hero-slide-sub')?.value.trim();
    const imgUrl = document.getElementById('hero-slide-img')?.value.trim();
    const ctaText = document.getElementById('hero-slide-cta')?.value.trim();
    const ctaLink = document.getElementById('hero-slide-link')?.value.trim();

    if (!title) {
        showToast("Hero slide title is required!", "error");
        return;
    }

    const activeGroup = heroGroups.find(g => g.active) || heroGroups[0];
    if (activeGroup) {
        activeGroup.slides = activeGroup.slides || [];
        activeGroup.slides.push({
            id: `slide-${Date.now()}`,
            title,
            subtitle,
            image_url: imgUrl || ADMIN_IMAGE_PLACEHOLDER,
            cta_text: ctaText || "SHOP NOW",
            cta_link: ctaLink || "#catalog",
            active: true,
            order: activeGroup.slides.length + 1
        });
    }

    document.getElementById('hero-slide-form-container').style.display = 'none';
    saveStoreBuilder();
}

function renderPromoBannersList() {
    const container = document.getElementById('promo-banners-container');
    if (!container) return;

    container.innerHTML = promoBanners.map(b => `
        <div style="display:flex; justify-content:space-between; align-items:center; background:#fff; padding:10px; border:2px solid #000; margin-bottom:10px;">
            <div style="display:flex; align-items:center; gap:12px;">
                <img src="${b.image_url}" onerror="if(!this.dataset.failed){this.dataset.failed='1';this.onerror=null;this.src='${ADMIN_IMAGE_PLACEHOLDER}';}" style="width:50px; height:50px; object-fit:cover; border:1px solid #000;">
                <div>
                    <strong style="font-size:0.9rem;">${b.headline}</strong><br>
                    <small style="color:#666;">${b.subtitle} | Placement: ${b.placement}</small>
                </div>
            </div>
            <span class="status-badge ${b.active ? 'status-live' : 'status-inactive'}">${b.active ? 'LIVE' : 'OFF'}</span>
        </div>
    `).join('') || '<p>No promotional banners configured.</p>';
}

function savePromoBannerForm() {
    const headline = document.getElementById('banner-title')?.value.trim();
    const subtitle = document.getElementById('banner-sub')?.value.trim();
    const imgUrl = document.getElementById('banner-img')?.value.trim();

    if (!headline) {
        showToast("Banner headline is required!", "error");
        return;
    }

    promoBanners.push({
        id: Date.now(),
        headline,
        subtitle: subtitle || '',
        image_url: imgUrl || ADMIN_IMAGE_PLACEHOLDER,
        cta_text: "SHOP NOW",
        cta_link: "#catalog",
        placement: "Homepage Top",
        active: true
    });

    document.getElementById('banner-form-container').style.display = 'none';
    saveStoreBuilder();
}

function renderStoreSectionsList() {
    const container = document.getElementById('store-blocks-container');
    if (!container) return;

    container.innerHTML = storeSections.map((sec, idx) => `
        <div style="display:flex; justify-content:space-between; align-items:center; background:#fff; padding:10px; border:2px solid #000; margin-bottom:8px;">
            <div>
                <strong>#${sec.order || idx + 1} — ${sec.name}</strong>
            </div>
            <span class="status-badge ${sec.active ? 'status-live' : 'status-inactive'}">${sec.active ? 'ENABLED' : 'DISABLED'}</span>
        </div>
    `).join('');
}

async function saveStoreBuilder() {
    try {
        await apiClient.put('/admin/store-builder', {
            hero_groups: heroGroups,
            promo_banners: promoBanners,
            sections: storeSections
        });
        showToast("Store Builder layout published successfully.");
        await refreshStoreBuilderFromAPI();
    } catch (err) {
        showToast(`Error publishing Store Builder layout: ${err.message}`, 'error');
    }
}

// =============================================================================
// 11. REVIEWS & COMMUNITY MODERATION
// =============================================================================

function renderReviewsTable() {
    const tbody = document.getElementById('reviews-tbody');
    if (!tbody) return;

    tbody.innerHTML = reviews.map(r => `
        <tr>
            <td><span class="admin-id-highlight">${r.admin_id}</span></td>
            <td><strong>${r.product_name}</strong></td>
            <td>${r.customer_name}</td>
            <td>${formatRatingDisplay(r.rating)}</td>
            <td><small>"${r.comment}"</small></td>
            <td><small>${r.date}</small></td>
            <td><span class="status-badge ${r.status === 'Approved' ? 'status-live' : (r.status === 'Rejected' ? 'status-inactive' : 'status-upcoming')}">${r.status.toUpperCase()}</span></td>
            <td>
                <div style="display:flex; gap:4px;">
                    ${r.status !== 'Approved' ? `<button class="retro-btn approve-rev-btn" data-id="${r.id}" style="padding:2px 6px; font-size:0.75rem; background:#059669; color:#fff;">APPROVE</button>` : ''}
                    ${r.status !== 'Rejected' ? `<button class="retro-btn reject-rev-btn" data-id="${r.id}" style="padding:2px 6px; font-size:0.75rem; background:#ef4444; color:#fff;">REJECT</button>` : ''}
                </div>
            </td>
        </tr>
    `).join('') || '<tr><td colspan="8">No customer reviews to display.</td></tr>';

    tbody.querySelectorAll('.approve-rev-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const revId = btn.getAttribute('data-id');
            try {
                await apiClient.put(`/admin/reviews/${revId}`, { status: 'approved' });
                showToast(`Review Approved! Product rating recalculated.`);
                await refreshReviewsFromAPI();
            } catch (err) {
                showToast(`Error approving review: ${err.message}`, 'error');
            }
        });
    });

    tbody.querySelectorAll('.reject-rev-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const revId = btn.getAttribute('data-id');
            try {
                await apiClient.put(`/admin/reviews/${revId}`, { status: 'rejected' });
                showToast(`Review Hidden.`);
                await refreshReviewsFromAPI();
            } catch (err) {
                showToast(`Error rejecting review: ${err.message}`, 'error');
            }
        });
    });
}

// =============================================================================
// 12. TEAM MEMBERS MANAGEMENT
// =============================================================================

function renderTeamMembersTable() {
    const tbody = document.getElementById('team-tbody');
    if (!tbody) return;

    tbody.innerHTML = teamMembers.map(m => `
        <tr>
            <td><strong>${m.name || m.email.split('@')[0]}</strong></td>
            <td>${m.email}</td>
            <td><span class="status-badge" style="background:#7c3aed; color:#fff;">${m.role}</span></td>
            <td><small>${(m.permissions || ['Catalog', 'Orders', 'Production']).join(', ')}</small></td>
            <td><span class="status-badge ${m.active ? 'status-live' : 'status-inactive'}">${m.active ? 'ACTIVE' : 'INACTIVE'}</span></td>
            <td>
                <button class="retro-btn toggle-team-btn" data-id="${m.id}" style="padding:2px 6px; font-size:0.75rem;">TOGGLE</button>
            </td>
        </tr>
    `).join('') || '<tr><td colspan="6">No team members found in database.</td></tr>';

    tbody.querySelectorAll('.toggle-team-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const m = teamMembers.find(item => String(item.id) === btn.getAttribute('data-id'));
            if (!m) return;
            const newActive = !m.active;
            try {
                await apiClient.put(`/admin/team/${m.id}/status`, { active: newActive });
                m.active = newActive;
                renderTeamMembersTable();
                showToast(`Team member ${m.email} set to ${newActive ? 'Active' : 'Inactive'}`);
                await refreshAuditLogsFromAPI();
            } catch (err) {
                showToast(`Error updating team member: ${err.message}`, 'error');
            }
        });
    });
}

async function refreshTeamFromAPI() {
    if (isLocalDevPreviewActive) return;
    try {
        const res = await apiClient.get('/admin/team');
        const rawTeam = res?.data?.team || res?.team || (Array.isArray(res?.data) ? res.data : []);
        if (Array.isArray(rawTeam)) {
            teamMembers = rawTeam;
            renderTeamMembersTable();
        }
    } catch (err) {
        console.warn('[refreshTeamFromAPI error]', err.message);
    }
}

async function saveTeamMemberForm() {
    const email = document.getElementById('team-email')?.value.trim();
    const role = document.getElementById('team-role')?.value;

    if (!email) {
        showToast("Valid email address is required!", "error");
        return;
    }

    const saveBtn = document.getElementById('save-team-btn');
    const origText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'SAVING...'; }

    try {
        await apiClient.post('/admin/team', { email, role });
        showToast(`Team member '${email}' added to database.`);
        document.getElementById('team-form-container').style.display = 'none';
        await refreshTeamFromAPI();
        await refreshAuditLogsFromAPI();
    } catch (err) {
        showToast(`Error adding team member: ${err.message}`, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = origText || 'SAVE MEMBER'; }
    }
}

// =============================================================================
// ACTIVE SESSIONS & LIVE LOGIN MANAGEMENT
// =============================================================================

function renderActiveSessionsTable() {
    const tbody = document.getElementById('active-sessions-tbody');
    const badge = document.getElementById('active-sessions-count-badge');
    const pills = document.getElementById('audit-active-sessions-pills');

    if (badge) {
        badge.textContent = `${activeSessions.length} ACTIVE`;
        badge.className = `status-badge ${activeSessions.length > 0 ? 'status-live' : 'status-inactive'}`;
    }

    if (pills) {
        if (activeSessions.length === 0) {
            pills.innerHTML = '<span style="color:#888;">No active sessions currently online</span>';
        } else {
            pills.innerHTML = activeSessions.map(s => `
                <span class="status-badge status-live" style="margin-right: 6px; font-size: 0.75rem;">
                    🟢 ${s.name || s.email} (${s.role || 'ADMIN'})
                </span>
            `).join('');
        }
    }

    if (!tbody) return;

    if (activeSessions.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: #888; padding: 18px;">No active sessions found in database. All administrators are currently logged out or expired.</td></tr>';
        return;
    }

    tbody.innerHTML = activeSessions.map(s => {
        const isSelf = s.is_current || (auth?.currentUser && auth.currentUser.uid === s.firebase_uid);
        const loginStr = s.login_time ? new Date(s.login_time).toLocaleString() : 'N/A';
        const lastActStr = s.last_activity ? new Date(s.last_activity).toLocaleTimeString() : 'N/A';
        const expiresStr = s.expires_at ? new Date(s.expires_at).toLocaleTimeString() : '1 hour inactivity';

        return `
            <tr style="${isSelf ? 'background: #f0fdf4;' : ''}">
                <td>
                    <strong>${s.name || s.email.split('@')[0]}</strong>
                    ${isSelf ? '<span class="status-badge" style="background:#000; color:#fff; font-size:0.65rem; margin-left:6px;">YOU (CURRENT)</span>' : ''}
                </td>
                <td>${s.email}</td>
                <td><span class="status-badge" style="background:#7c3aed; color:#fff;">${s.role || 'ADMIN'}</span></td>
                <td><small>${loginStr}</small></td>
                <td><small style="font-weight:bold; color:#2563eb;">${lastActStr}</small></td>
                <td><span class="status-badge status-live">ACTIVE</span></td>
                <td><small style="color:#d97706;">${expiresStr}</small></td>
                <td>
                    <button class="retro-btn terminate-session-btn" data-id="${s.id}" data-email="${s.email}" style="padding:2px 8px; font-size:0.75rem; background:#ef4444; color:#fff; border-color:#000;">
                        ${isSelf ? 'LOGOUT' : 'FORCE LOGOUT'}
                    </button>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.terminate-session-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const sid = btn.getAttribute('data-id');
            const email = btn.getAttribute('data-email');
            const isSelf = btn.textContent.includes('LOGOUT') && !btn.textContent.includes('FORCE');

            showConfirmModal(
                'TERMINATE ADMIN SESSION',
                `Are you sure you want to terminate session #${sid} for ${email}?`,
                async () => {
                    try {
                        await apiClient.post(`/admin/active-sessions/${sid}/terminate`);
                        showToast(`Session #${sid} terminated.`);
                        await refreshActiveSessionsFromAPI();
                        await refreshAuditLogsFromAPI();
                        if (isSelf) {
                            signOut(auth);
                        }
                    } catch (err) {
                        showToast(`Failed to terminate session: ${err.message}`, 'error');
                    }
                }
            );
        });
    });
}

async function refreshActiveSessionsFromAPI() {
    if (isLocalDevPreviewActive) return;
    try {
        const res = await apiClient.get('/admin/active-sessions');
        const rawSessions = res?.data?.sessions || res?.sessions || (Array.isArray(res?.data) ? res.data : []);
        if (Array.isArray(rawSessions)) {
            activeSessions = rawSessions;
            renderActiveSessionsTable();
        }
    } catch (err) {
        console.warn('[refreshActiveSessionsFromAPI error]', err.message);
    }
}

// =============================================================================
// 13. AUDIT LOGS RETRIEVAL
// =============================================================================

function renderAuditLogs() {
    const container = document.getElementById('audit-logs-container');
    if (!container) return;

    container.innerHTML = auditLogs.map(l => {
        const dateStr = l.timestamp ? new Date(l.timestamp).toLocaleString() : 'N/A';
        let actionBadge = '';
        const act = String(l.action || '').toLowerCase();
        if (act.includes('admin.login')) {
            actionBadge = '<span class="status-badge status-live" style="font-size:0.68rem; margin-right:4px;">LOGIN</span>';
        } else if (act.includes('admin.logout')) {
            actionBadge = '<span class="status-badge" style="background:#6b7280; color:#fff; font-size:0.68rem; margin-right:4px;">LOGOUT</span>';
        } else if (act.includes('session_expired')) {
            actionBadge = '<span class="status-badge" style="background:#f59e0b; color:#000; font-size:0.68rem; margin-right:4px;">SESSION EXPIRED</span>';
        } else if (act.includes('session_terminated')) {
            actionBadge = '<span class="status-badge status-inactive" style="font-size:0.68rem; margin-right:4px;">TERMINATED</span>';
        }

        return `
            <div style="font-family:monospace; font-size:0.82rem; border-bottom:1px solid #eee; padding:6px 0; display:flex; align-items:center; flex-wrap:wrap; gap:6px;">
                <span style="color:#666; font-size:0.75rem;">[${dateStr}]</span>
                ${actionBadge}
                <strong style="color:#2563eb;">${l.actor}:</strong>
                <span>${l.action}</span>
            </div>
        `;
    }).join('') || '<div style="font-family:monospace; font-size:0.8rem; color:#888;">No system audit logs recorded.</div>';
}

async function refreshAuditLogsFromAPI() {
    if (isLocalDevPreviewActive) return;
    try {
        const res = await apiClient.get('/admin/audit-logs');
        const rawLogs = res?.data?.auditLogs || res?.auditLogs || res?.data?.logs || (Array.isArray(res?.data) ? res.data : []);
        if (Array.isArray(rawLogs)) {
            auditLogs = rawLogs.map(a => ({
                timestamp: a.created_at || a.timestamp || new Date().toISOString(),
                actor: a.actor_email || a.admin_email || a.actor_id || a.actor || 'SYSTEM',
                action: `${a.action || ''} ${a.entity_type ? '(' + a.entity_type + ' #' + (a.entity_id || '') + ')' : ''}`.trim()
            }));
            renderAuditLogs();
        }
    } catch (err) {
        console.warn('[refreshAuditLogs Error]', err.message);
    }
}

function writeAuditLog(actor, action) {
    auditLogs.unshift({ timestamp: new Date().toISOString(), actor, action });
}

function showToast(message, type = 'success') {
    const toast = document.getElementById('admin-toast');
    const toastText = document.getElementById('admin-toast-text');
    if (!toast || !toastText) return;

    let text = message;
    if (message instanceof Error) {
        text = message.message;
    } else if (typeof message === 'object' && message !== null) {
        text = message.message || message.error || JSON.stringify(message);
    }
    toastText.textContent = String(text || 'Action completed');
    toast.style.borderLeft = type === 'error' ? '6px solid var(--error-color)' : '6px solid var(--success-color)';
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 3500);
}

function showConfirmModal(title, msg, onConfirm) {
    const modal = document.getElementById('confirm-modal');
    if (!modal) return;

    document.getElementById('confirm-modal-title').textContent = `[${title}]`;
    document.getElementById('confirm-modal-msg').textContent = msg;
    modal.style.display = 'flex';

    const yesBtn = document.getElementById('confirm-modal-yes-btn');
    const noBtn = document.getElementById('confirm-modal-no-btn');

    const cleanUp = () => {
        modal.style.display = 'none';
        yesBtn.replaceWith(yesBtn.cloneNode(true));
        noBtn.replaceWith(noBtn.cloneNode(true));
    };

    document.getElementById('confirm-modal-yes-btn').onclick = () => { cleanUp(); onConfirm(); };
    document.getElementById('confirm-modal-no-btn').onclick = () => { cleanUp(); };
}

// =============================================================================
// GLOBAL SEARCH & EVENT LISTENERS
// =============================================================================

function handleGlobalSearch(query) {
    const q = (query || '').toLowerCase().trim();
    if (!q) return;

    const matchingOrders = orders.filter(o => o.order_id.toLowerCase().includes(q) || o.customer_name.toLowerCase().includes(q) || (o.tracking_no || '').toLowerCase().includes(q));
    const matchingCusts = customers.filter(c => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q));

    showToast(`Search for '${q}' returned ${matchingOrders.length} orders, ${matchingCusts.length} customers.`);
}

function loadSystemSettings() {
    if (document.getElementById('set-store-name')) document.getElementById('set-store-name').value = siteSettings.store_name || '';
    if (document.getElementById('set-support-email')) document.getElementById('set-support-email').value = siteSettings.business_email || siteSettings.support_email || '';
    if (document.getElementById('set-support-phone')) document.getElementById('set-support-phone').value = siteSettings.support_phone || '';
    if (document.getElementById('set-trade-name')) document.getElementById('set-trade-name').value = siteSettings.trade_name || '';
    if (document.getElementById('set-gst-enabled')) document.getElementById('set-gst-enabled').value = String(siteSettings.gst_enabled !== false);
    if (document.getElementById('set-invoice-prefix')) document.getElementById('set-invoice-prefix').value = siteSettings.invoice_prefix || '';
    if (document.getElementById('set-custom-hsn')) document.getElementById('set-custom-hsn').value = siteSettings.custom_sticker_hsn_code || '';
    if (document.getElementById('set-custom-gst-rate')) document.getElementById('set-custom-gst-rate').value = siteSettings.custom_sticker_gst_rate === undefined || siteSettings.custom_sticker_gst_rate === null ? '' : siteSettings.custom_sticker_gst_rate;
    loadLegalSupplierPanel();
    if (document.getElementById('set-gst-rate')) document.getElementById('set-gst-rate').value = siteSettings.gst_pct !== undefined ? siteSettings.gst_pct : (siteSettings.gst_rate || 18);
    if (document.getElementById('set-currency')) document.getElementById('set-currency').value = siteSettings.currency_symbol || '₹ (INR)';
    if (document.getElementById('set-order-prefix')) document.getElementById('set-order-prefix').value = siteSettings.order_prefix || 'CHP-';
    if (document.getElementById('set-default-rating')) document.getElementById('set-default-rating').value = siteSettings.default_rating || 4.7;

    if (document.getElementById('set-store-status')) document.getElementById('set-store-status').value = siteSettings.store_status || 'OPEN';
    if (document.getElementById('set-maintenance-active')) document.getElementById('set-maintenance-active').value = String(siteSettings.maintenance_active === true || siteSettings.maintenance_active === 'true');
    if (document.getElementById('set-maintenance-msg')) document.getElementById('set-maintenance-msg').value = siteSettings.maintenance_message || siteSettings.maintenance_msg || '';

    const maintImgInput = document.getElementById('set-maintenance-image');
    const maintPrevBox = document.getElementById('set-maintenance-image-preview-box');
    const maintPrevImg = document.getElementById('set-maintenance-image-preview-img');
    const maintImgVal = siteSettings.maintenance_image || '';
    if (maintImgInput) maintImgInput.value = maintImgVal;
    if (maintPrevBox && maintPrevImg) {
        if (maintImgVal) {
            const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
            maintPrevImg.src = maintImgVal.startsWith('http') ? maintImgVal : (apiHost + maintImgVal);
            maintPrevBox.style.display = 'block';
        } else {
            maintPrevBox.style.display = 'none';
        }
    }

    if (document.getElementById('set-orders-accepting')) {
        const accepting = siteSettings.orders_accepting !== undefined
            ? (siteSettings.orders_accepting === true || siteSettings.orders_accepting === 'true')
            : (siteSettings.order_acceptance !== 'PAUSED');
        document.getElementById('set-orders-accepting').value = String(accepting);
    }
    if (document.getElementById('set-orders-paused-msg')) document.getElementById('set-orders-paused-msg').value = siteSettings.orders_paused_msg || '';

    // Store-Specific Shipping Policies
    const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
    const isMarshans = activeStoreId === 2;

    const shippingFeeInput = document.getElementById('set-shipping-fee');
    if (shippingFeeInput) {
        shippingFeeInput.value = siteSettings.shipping_fee !== undefined
            ? (activeStoreId === 1 ? Math.round(Number(siteSettings.shipping_fee)) : Math.round(Number(siteSettings.shipping_fee) / 100))
            : (isMarshans ? 100 : 50);
    }

    const freeShippingSelect = document.getElementById('set-free-shipping-enabled');
    const freeShippingThresholdField = document.getElementById('set-free-shipping-threshold-field');
    const freeShippingThresholdInput = document.getElementById('set-free-shipping-threshold');
    const freeShippingNote = document.getElementById('set-free-shipping-note');

    if (freeShippingSelect) {
        if (isMarshans) {
            freeShippingSelect.value = 'false';
            freeShippingSelect.disabled = true;
            if (freeShippingThresholdField) freeShippingThresholdField.style.display = 'none';
            if (freeShippingNote) freeShippingNote.style.display = 'block';
        } else {
            freeShippingSelect.disabled = false;
            freeShippingSelect.value = String(siteSettings.free_shipping_enabled !== undefined ? siteSettings.free_shipping_enabled : true);
            if (freeShippingThresholdField) freeShippingThresholdField.style.display = 'block';
            if (freeShippingNote) freeShippingNote.style.display = 'none';
            if (freeShippingThresholdInput) {
                freeShippingThresholdInput.value = siteSettings.free_shipping_threshold !== undefined
                    ? (activeStoreId === 1 ? Math.round(Number(siteSettings.free_shipping_threshold)) : Math.round(Number(siteSettings.free_shipping_threshold) / 100))
                    : 300;
            }
        }
    }

    // Announcement Ticker
    const annBadge = document.getElementById('announcement-store-badge');
    if (annBadge) annBadge.textContent = isMarshans ? 'THE MARSHANS' : 'CHIPAKK';
    if (document.getElementById('set-announcement')) {
        document.getElementById('set-announcement').value = siteSettings.announcement_text || '';
    }
    if (document.getElementById('set-announcement-active')) {
        const isActive = siteSettings.announcement_active !== undefined
            ? (siteSettings.announcement_active === true || siteSettings.announcement_active === 'true' || siteSettings.announcement_active === 1)
            : (announcementBarConfig && announcementBarConfig.enabled !== undefined ? Boolean(announcementBarConfig.enabled) : true);
        document.getElementById('set-announcement-active').value = String(isActive);
    }

    // 3D Manufacturing Controls (THE MARSHANS)
    const panel3D = document.getElementById('panel-3d-settings');
    if (panel3D) {
        panel3D.style.display = isMarshans ? 'flex' : 'none';
        if (isMarshans) {
            const matSettings = siteSettings.material_settings || {};
            const prodSettings = siteSettings.production_settings || {};
            const quoteSettings = siteSettings.quotation_settings || {};

            if (document.getElementById('set-3d-default-infill')) {
                document.getElementById('set-3d-default-infill').value = matSettings.default_infill || 20;
            }
            if (document.getElementById('set-3d-auto-assign')) {
                document.getElementById('set-3d-auto-assign').value = String(prodSettings.auto_assign_printers === true);
            }
            if (document.getElementById('set-3d-quote-multiplier')) {
                document.getElementById('set-3d-quote-multiplier').value = quoteSettings.auto_quote_multiplier || 2.5;
            }
            if (document.getElementById('set-3d-quote-validity')) {
                document.getElementById('set-3d-quote-validity').value = quoteSettings.quote_validity_days || 14;
            }
        }
    }
}

function setupEventListeners() {
    // Sales Chart Toggle Pills & Sync
    document.querySelectorAll('.chart-toggle-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const mode = btn.getAttribute('data-mode') || 'all';
            document.querySelectorAll('.chart-toggle-btn').forEach(b => {
                b.classList.remove('is-active');
                b.style.background = '';
                b.style.color = '';
            });
            btn.classList.add('is-active');
            btn.style.background = '';
            btn.style.color = '';
            renderSalesChart(mode);
        });
    });

    document.getElementById('refresh-chart-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('refresh-chart-btn');
        if (btn) btn.textContent = 'SYNCING...';
        try {
            const filterVal = document.getElementById('analytics-date-filter')?.value || 'last_6_months';
            await refreshDashboardFromAPI(filterVal);
            showToast("Sales comparison chart synchronized with real database.");
        } catch (err) {
            showToast(`Refreshed chart error: ${err.message}`, 'error');
        } finally {
            if (btn) btn.textContent = '↻ SYNC';
        }
    });

    window.addEventListener('resize', () => {
        renderSalesChart();
    });

    // Mobile Sidebar Drawer Toggle & Backdrop
    const mobileMenuBtn = document.getElementById('admin-mobile-toggle');
    const sidebarEl = document.querySelector('.admin-sidebar');
    const backdropEl = document.getElementById('admin-sidebar-backdrop');
    const closeSidebarBtn = document.getElementById('close-admin-sidebar-btn');

    if (mobileMenuBtn && sidebarEl) {
        mobileMenuBtn.addEventListener('click', () => {
            sidebarEl.classList.toggle('open');
            if (backdropEl) {
                backdropEl.style.display = sidebarEl.classList.contains('open') ? 'block' : 'none';
            }
        });
    }

    if (backdropEl && sidebarEl) {
        backdropEl.addEventListener('click', () => {
            sidebarEl.classList.remove('open');
            backdropEl.style.display = 'none';
        });
    }

    if (closeSidebarBtn && sidebarEl) {
        closeSidebarBtn.addEventListener('click', () => {
            sidebarEl.classList.remove('open');
            if (backdropEl) backdropEl.style.display = 'none';
        });
    }

    // Store Builder Hero Mode Switcher
    window.__chipakk_toggle_hero_mode = function(mode) {
        const fixedBtn = document.getElementById('hero-toggle-fixed');
        const carouselBtn = document.getElementById('hero-toggle-carousel');
        const fixedPanel = document.getElementById('hero-fixed-panel');
        const carouselPanel = document.getElementById('hero-carousel-panel');
        const fixedBadge = document.getElementById('hero-fixed-status-badge');
        const carouselBadge = document.getElementById('hero-carousel-status-badge');

        if (mode === 'fixed') {
            if (fixedBtn) {
                fixedBtn.classList.add('is-active');
                fixedBtn.style.background = '#000';
                fixedBtn.style.color = '#fff';
                fixedBtn.textContent = '[✓] FIXED BANNER';
            }
            if (carouselBtn) {
                carouselBtn.classList.remove('is-active');
                carouselBtn.style.background = 'transparent';
                carouselBtn.style.color = '#000';
                carouselBtn.textContent = '[ ] CAROUSEL SLIDER';
            }
            if (fixedPanel) fixedPanel.style.display = 'block';
            if (carouselPanel) carouselPanel.style.display = 'none';
            if (fixedBadge) {
                fixedBadge.textContent = 'ACTIVE MODE';
                fixedBadge.className = 'status-badge status-live';
            }
            if (carouselBadge) {
                carouselBadge.textContent = 'INACTIVE MODE';
                carouselBadge.className = 'status-badge status-inactive';
            }
        } else {
            if (carouselBtn) {
                carouselBtn.classList.add('is-active');
                carouselBtn.style.background = '#000';
                carouselBtn.style.color = '#fff';
                carouselBtn.textContent = '[✓] CAROUSEL SLIDER';
            }
            if (fixedBtn) {
                fixedBtn.classList.remove('is-active');
                fixedBtn.style.background = 'transparent';
                fixedBtn.style.color = '#000';
                fixedBtn.textContent = '[ ] FIXED BANNER';
            }
            if (fixedPanel) fixedPanel.style.display = 'none';
            if (carouselPanel) carouselPanel.style.display = 'block';
            if (fixedBadge) {
                fixedBadge.textContent = 'INACTIVE MODE';
                fixedBadge.className = 'status-badge status-inactive';
            }
            if (carouselBadge) {
                carouselBadge.textContent = 'ACTIVE MODE';
                carouselBadge.className = 'status-badge status-live';
            }
        }
        if (typeof window.__chipakk_update_hero_live_preview === 'function') {
            window.__chipakk_update_hero_live_preview();
        }
    };

    document.getElementById('hero-toggle-fixed')?.addEventListener('click', async () => {
        window.__chipakk_toggle_hero_mode('fixed');
        try {
            await apiClient.put('/admin/store-builder', { hero_mode: 'fixed' });
            showToast("Store Hero set to FIXED BANNER mode.");
        } catch (err) {
            console.warn('[Hero Mode Error]', err.message);
        }
    });

    document.getElementById('hero-toggle-carousel')?.addEventListener('click', async () => {
        window.__chipakk_toggle_hero_mode('carousel');
        try {
            await apiClient.put('/admin/store-builder', { hero_mode: 'carousel' });
            showToast("Store Hero set to CAROUSEL SLIDER mode.");
        } catch (err) {
            console.warn('[Hero Mode Error]', err.message);
        }
    });

    // Fixed Hero Live Preview & Input Handlers
    window.__chipakk_update_hero_live_preview = function() {
        const eyebrowEnable = document.getElementById('hero-opt-eyebrow-enable')?.checked ?? true;
        const eyebrowText = document.getElementById('hero-opt-eyebrow-text')?.value || '';
        const titleEnable = document.getElementById('hero-opt-title-enable')?.checked ?? true;
        const titleText = document.getElementById('hero-opt-title-text')?.value || '';
        const descEnable = document.getElementById('hero-opt-desc-enable')?.checked ?? true;
        const descText = document.getElementById('hero-opt-desc-text')?.value || '';
        const btn1Enable = document.getElementById('hero-opt-btn1-enable')?.checked ?? true;
        const btn1Text = document.getElementById('hero-opt-btn1-text')?.value || 'Shop Now →';
        const btn1Url = document.getElementById('hero-opt-btn1-url')?.value || 'shop.html';
        const btn2Enable = document.getElementById('hero-opt-btn2-enable')?.checked ?? true;
        const btn2Text = document.getElementById('hero-opt-btn2-text')?.value || 'Custom Stickers';
        const btn2Url = document.getElementById('hero-opt-btn2-url')?.value || 'custom-stickers.html';
        const imgUrl = document.getElementById('hero-fixed-image-url')?.value.trim() || '/uploads/hero-banner-1.png';

        const prevEyebrow = document.getElementById('preview-hero-eyebrow');
        if (prevEyebrow) {
            prevEyebrow.style.display = eyebrowEnable ? 'inline-block' : 'none';
            prevEyebrow.textContent = eyebrowText;
        }
        const prevTitle = document.getElementById('preview-hero-title');
        if (prevTitle) {
            prevTitle.style.display = titleEnable ? 'block' : 'none';
            prevTitle.textContent = titleText;
        }
        const prevDesc = document.getElementById('preview-hero-desc');
        if (prevDesc) {
            prevDesc.style.display = descEnable ? 'block' : 'none';
            prevDesc.textContent = descText;
        }
        const prevBtn1 = document.getElementById('preview-hero-btn1');
        if (prevBtn1) {
            prevBtn1.style.display = btn1Enable ? 'inline-block' : 'none';
            prevBtn1.textContent = btn1Text;
            prevBtn1.href = btn1Url;
        }
        const prevBtn2 = document.getElementById('preview-hero-btn2');
        if (prevBtn2) {
            prevBtn2.style.display = btn2Enable ? 'inline-block' : 'none';
            prevBtn2.textContent = btn2Text;
            prevBtn2.href = btn2Url;
        }
        const prevImg = document.getElementById('preview-hero-img');
        if (prevImg) {
            prevImg.src = imgUrl;
        }
    };

    [
        'hero-opt-eyebrow-enable', 'hero-opt-eyebrow-text',
        'hero-opt-title-enable', 'hero-opt-title-text',
        'hero-opt-desc-enable', 'hero-opt-desc-text',
        'hero-opt-btn1-enable', 'hero-opt-btn1-text', 'hero-opt-btn1-url',
        'hero-opt-btn2-enable', 'hero-opt-btn2-text', 'hero-opt-btn2-url'
    ].forEach(id => {
        const el = document.getElementById(id);
        el?.addEventListener('input', window.__chipakk_update_hero_live_preview);
        el?.addEventListener('change', window.__chipakk_update_hero_live_preview);
    });

    // Fixed Hero Image Upload
    document.getElementById('hero-fixed-upload-btn')?.addEventListener('click', () => {
        document.getElementById('hero-fixed-image-file')?.click();
    });

    document.getElementById('hero-fixed-image-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const statusEl = document.getElementById('hero-fixed-upload-status');
        if (statusEl) statusEl.textContent = 'Uploading...';

        const fd = new FormData();
        fd.append('file', file);
        try {
            const res = await apiClient.upload('/admin/upload', fd);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                const urlInput = document.getElementById('hero-fixed-image-url');
                const prevImg = document.getElementById('hero-fixed-preview-img');
                const noImg = document.getElementById('hero-fixed-no-img');
                if (urlInput) urlInput.value = uploadedUrl;
                if (prevImg) {
                    prevImg.src = uploadedUrl;
                    prevImg.style.display = 'block';
                }
                if (noImg) noImg.style.display = 'none';
                window.__chipakk_update_hero_live_preview();
                if (statusEl) statusEl.textContent = '✓ Uploaded';
                showToast("Hero banner image uploaded successfully.");
            }
        } catch (err) {
            if (statusEl) statusEl.textContent = 'Upload failed';
            showToast(`Upload failed: ${err.message}`, 'error');
        }
    });

    document.getElementById('hero-fixed-image-url')?.addEventListener('input', (e) => {
        const url = e.target.value.trim();
        const prevImg = document.getElementById('hero-fixed-preview-img');
        const noImg = document.getElementById('hero-fixed-no-img');
        if (url) {
            if (prevImg) { prevImg.src = url; prevImg.style.display = 'block'; }
            if (noImg) noImg.style.display = 'none';
        } else {
            if (prevImg) prevImg.style.display = 'none';
            if (noImg) noImg.style.display = 'block';
        }
        window.__chipakk_update_hero_live_preview();
    });

    // Save Fixed Hero Button
    document.getElementById('save-hero-fixed-btn')?.addEventListener('click', async () => {
        const fixedBanner = {
            image_url: document.getElementById('hero-fixed-image-url')?.value.trim() || '',
            show_eyebrow: document.getElementById('hero-opt-eyebrow-enable')?.checked ?? true,
            eyebrow: document.getElementById('hero-opt-eyebrow-text')?.value.trim() || '',
            show_title: document.getElementById('hero-opt-title-enable')?.checked ?? true,
            title: document.getElementById('hero-opt-title-text')?.value.trim() || '',
            show_description: document.getElementById('hero-opt-desc-enable')?.checked ?? true,
            description: document.getElementById('hero-opt-desc-text')?.value.trim() || '',
            show_primary_btn: document.getElementById('hero-opt-btn1-enable')?.checked ?? true,
            primary_btn_text: document.getElementById('hero-opt-btn1-text')?.value.trim() || '',
            primary_btn_url: document.getElementById('hero-opt-btn1-url')?.value.trim() || '',
            show_secondary_btn: document.getElementById('hero-opt-btn2-enable')?.checked ?? true,
            secondary_btn_text: document.getElementById('hero-opt-btn2-text')?.value.trim() || '',
            secondary_btn_url: document.getElementById('hero-opt-btn2-url')?.value.trim() || ''
        };

        const btn = document.getElementById('save-hero-fixed-btn');
        const origText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'SAVING...'; }
        try {
            await apiClient.put('/admin/store-builder', {
                hero_mode: 'fixed',
                hero_config: {
                    mode: 'fixed',
                    fixed_banner: fixedBanner
                }
            });
            showToast("Fixed Hero Banner saved and published!");
        } catch (err) {
            showToast(`Error saving hero banner: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = origText || '💾 SAVE FIXED HERO BANNER'; }
        }
    });

    // Carousel Slide Image Upload
    document.getElementById('hero-slide-upload-btn')?.addEventListener('click', () => {
        document.getElementById('hero-slide-file-input')?.click();
    });

    document.getElementById('hero-slide-file-input')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const statusEl = document.getElementById('hero-slide-upload-status');
        if (statusEl) statusEl.textContent = 'Uploading...';

        const fd = new FormData();
        fd.append('file', file);
        try {
            const res = await apiClient.upload('/admin/upload', fd);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                const urlInput = document.getElementById('hero-slide-img');
                const prevImg = document.getElementById('hero-slide-preview-img');
                if (urlInput) urlInput.value = uploadedUrl;
                if (prevImg) prevImg.src = uploadedUrl;
                if (statusEl) statusEl.textContent = '✓ Uploaded';
                showToast("Slide image uploaded successfully.");
            }
        } catch (err) {
            if (statusEl) statusEl.textContent = 'Upload failed';
            showToast(`Upload failed: ${err.message}`, 'error');
        }
    });

    document.getElementById('hero-slide-img')?.addEventListener('input', (e) => {
        const prevImg = document.getElementById('hero-slide-preview-img');
        if (prevImg) prevImg.src = e.target.value.trim();
    });

    document.getElementById('apply-analytics-filter-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('apply-analytics-filter-btn');
        const origText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'APPLYING...'; }
        try {
            const filterVal = document.getElementById('analytics-date-filter')?.value || 'last_6_months';
            await refreshDashboardFromAPI(filterVal);
            showToast(`Analytics timeframe filter (${filterVal.replace(/_/g, ' ')}) applied.`);
        } catch (err) {
            showToast(`Failed to apply analytics filter: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = origText || 'APPLY'; }
        }
    });
    document.getElementById('apply-chart-filter-btn')?.addEventListener('click', () => {
        renderSalesChart();
        showToast("Chart range updated.");
    });

    document.getElementById('global-admin-search')?.addEventListener('input', (e) => handleGlobalSearch(e.target.value));
    document.getElementById('prod-search-input')?.addEventListener('input', renderProductsTable);
    document.getElementById('prod-filter-category')?.addEventListener('change', renderProductsTable);
    document.getElementById('prod-filter-drop-status')?.addEventListener('change', renderProductsTable);
    document.getElementById('prod-reset-filter-btn')?.addEventListener('click', () => {
        document.getElementById('prod-search-input').value = '';
        document.getElementById('prod-filter-category').value = '';
        document.getElementById('prod-filter-drop-status').value = '';
        renderProductsTable();
    });

    document.getElementById('prod-queue-search')?.addEventListener('input', renderProductionQueueTable);

    document.getElementById('prod-queue-chk-header')?.addEventListener('change', (e) => {
        const checked = e.target.checked;
        const allChks = document.querySelectorAll('.prod-queue-item-chk');
        selectedProductionItemIds = [];
        allChks.forEach(chk => {
            chk.checked = checked;
            if (checked) selectedProductionItemIds.push(chk.getAttribute('data-id'));
        });
    });

    document.getElementById('prod-queue-select-all-btn')?.addEventListener('click', () => {
        const allChks = document.querySelectorAll('.prod-queue-item-chk');
        selectedProductionItemIds = [];
        allChks.forEach(chk => {
            chk.checked = true;
            selectedProductionItemIds.push(chk.getAttribute('data-id'));
        });
        showToast(`Selected all ${selectedProductionItemIds.length} visible items.`);
    });

    document.getElementById('prod-queue-batch-apply-btn')?.addEventListener('click', () => {
        const targetStatus = document.getElementById('prod-queue-batch-status').value;
        applyBatchProductionStatus(targetStatus);
    });

    document.getElementById('order-search-input')?.addEventListener('input', renderOrdersTable);
    document.getElementById('order-reset-search-btn')?.addEventListener('click', () => {
        document.getElementById('order-search-input').value = '';
        renderOrdersTable();
    });

    document.getElementById('cust-search-input')?.addEventListener('input', renderCustomersTable);
    document.getElementById('cust-filter-status')?.addEventListener('change', renderCustomersTable);

    document.getElementById('evt-filter-cat')?.addEventListener('change', renderEvtProductChecklist);
    document.getElementById('evt-filter-search')?.addEventListener('input', renderEvtProductChecklist);
    document.getElementById('evt-select-all-btn')?.addEventListener('click', () => {
        selectedEvtProductIds = products.map(p => p.admin_id || p.sku);
        renderEvtProductChecklist();
    });
    document.getElementById('evt-deselect-all-btn')?.addEventListener('click', () => {
        selectedEvtProductIds = [];
        renderEvtProductChecklist();
    });

    document.getElementById('new-prod-btn')?.addEventListener('click', () => openProductForm());
    document.getElementById('cancel-prod-btn')?.addEventListener('click', () => {
        document.getElementById('product-form-container').style.display = 'none';
        editingProductId = null;
        currentEditingProduct = null;
    });
    document.getElementById('save-prod-btn')?.addEventListener('click', saveProductForm);

    // Product Options & Variants events
    document.getElementById('add-option-group-btn')?.addEventListener('click', () => {
        tempProdOptions.push({ name: '', values: [] });
        renderProductOptionsBuilder();
    });

    document.getElementById('generate-variants-btn')?.addEventListener('click', () => {
        generateVariantsFromOptions();
    });

    const optSec = document.getElementById('prod-dynamic-options-section');
    if (optSec) {
        optSec.addEventListener('click', (e) => {
            const remOptBtn = e.target.closest('.remove-opt-btn');
            if (remOptBtn) {
                const optIdx = Number(remOptBtn.dataset.optIdx);
                tempProdOptions.splice(optIdx, 1);
                renderProductOptionsBuilder();
                return;
            }

            const addValBtn = e.target.closest('.add-val-btn');
            if (addValBtn) {
                const optIdx = Number(addValBtn.dataset.optIdx);
                const card = addValBtn.closest('.option-builder-card');
                const valInput = card?.querySelector('.new-val-input');
                if (valInput && valInput.value.trim()) {
                    const newVal = valInput.value.trim();
                    if (!tempProdOptions[optIdx].values.includes(newVal)) {
                        tempProdOptions[optIdx].values.push(newVal);
                        renderProductOptionsBuilder();
                    }
                }
                return;
            }

            const remValBtn = e.target.closest('.remove-val-btn');
            if (remValBtn) {
                const optIdx = Number(remValBtn.dataset.optIdx);
                const valIdx = Number(remValBtn.dataset.valIdx);
                if (tempProdOptions[optIdx] && tempProdOptions[optIdx].values) {
                    tempProdOptions[optIdx].values.splice(valIdx, 1);
                    renderProductOptionsBuilder();
                }
                return;
            }

            const remVarBtn = e.target.closest('.remove-var-btn');
            if (remVarBtn) {
                const varIdx = Number(remVarBtn.dataset.varIdx);
                syncVariantsFromUI();
                tempProdVariants.splice(varIdx, 1);
                renderProductVariantsMatrix();
                return;
            }
        });

        optSec.addEventListener('change', (e) => {
            if (e.target.classList.contains('opt-name-input')) {
                const optIdx = Number(e.target.dataset.optIdx);
                if (tempProdOptions[optIdx]) {
                    tempProdOptions[optIdx].name = e.target.value.trim();
                }
            } else if (e.target.closest('#prod-variants-list')) {
                syncVariantsFromUI();
            }
        });

        optSec.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.target.classList.contains('new-val-input')) {
                e.preventDefault();
                const optIdx = Number(e.target.dataset.optIdx);
                const newVal = e.target.value.trim();
                if (newVal && tempProdOptions[optIdx]) {
                    if (!tempProdOptions[optIdx].values.includes(newVal)) {
                        tempProdOptions[optIdx].values.push(newVal);
                        renderProductOptionsBuilder();
                    }
                }
            }
        });
    }

    document.getElementById('add-image-url-btn')?.addEventListener('click', () => {
        const urlInput = document.getElementById('prod-image-url');
        if (urlInput && urlInput.value.trim()) {
            let inputUrl = urlInput.value.trim();
            if (inputUrl.includes('drive.google.com')) {
                const fileIdMatch = inputUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || inputUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
                if (fileIdMatch && fileIdMatch[1]) {
                    inputUrl = `https://drive.google.com/uc?export=view&id=${fileIdMatch[1]}`;
                }
            }
            tempProdImages.push({ id: null, url: inputUrl, is_primary: tempProdImages.length === 0 });
            urlInput.value = '';
            renderProdImageGallery();
        }
    });

    document.getElementById('prod-image-file-input')?.addEventListener('change', async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;

        showToast('Uploading product image...');
        try {
            const formData = new FormData();
            formData.append('image', file);
            const res = await apiClient.upload('/admin/upload', formData);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                tempProdImages.push({ id: null, url: uploadedUrl, is_primary: tempProdImages.length === 0 });
                renderProdImageGallery();
                showToast('Product image uploaded successfully');
            } else {
                showToast('Upload returned empty file path', 'error');
            }
        } catch (err) {
            showToast(`Image upload failed: ${err.message}`, 'error');
        } finally {
            e.target.value = '';
        }
    });

    // LUMO Product Form Dynamic Listeners
    document.getElementById('prod-category')?.addEventListener('change', updateLumoProductSectionVisibility);

    document.getElementById('prod-lumo-dark-image')?.addEventListener('input', (e) => {
        updateLumoProductPreview('dark', e.target.value);
    });

    document.getElementById('prod-lumo-dark-upload-btn')?.addEventListener('click', () => {
        document.getElementById('prod-lumo-dark-file')?.click();
    });

    document.getElementById('prod-lumo-dark-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const uploadBtn = document.getElementById('prod-lumo-dark-upload-btn');
        const origText = uploadBtn ? uploadBtn.textContent : '';
        if (uploadBtn) { uploadBtn.disabled = true; uploadBtn.textContent = '...'; }
        try {
            const formData = new FormData();
            formData.append('image', file);
            const res = await apiClient.upload('/admin/upload', formData);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                const input = document.getElementById('prod-lumo-dark-image');
                if (input) input.value = uploadedUrl;
                updateLumoProductPreview('dark', uploadedUrl);
                showToast('LUMO dark mode image uploaded successfully');
            }
        } catch (err) {
            showToast(`Upload failed: ${err.message}`, 'error');
        } finally {
            if (uploadBtn) { uploadBtn.disabled = false; uploadBtn.textContent = origText || 'UPLOAD'; }
            e.target.value = '';
        }
    });

    document.getElementById('new-cat-btn')?.addEventListener('click', () => openCategoryForm());
    document.getElementById('cancel-cat-btn')?.addEventListener('click', () => {
        document.getElementById('category-form-container').style.display = 'none';
    });
    document.getElementById('save-cat-btn')?.addEventListener('click', saveCategoryForm);

    document.getElementById('new-event-btn')?.addEventListener('click', () => openEventForm());
    document.getElementById('cancel-event-btn')?.addEventListener('click', () => {
        document.getElementById('event-form-container').style.display = 'none';
    });
    document.getElementById('save-event-btn')?.addEventListener('click', saveEventForm);

    document.getElementById('new-coupon-btn')?.addEventListener('click', () => openCouponForm());
    document.getElementById('cancel-coupon-btn')?.addEventListener('click', () => {
        document.getElementById('coupon-form-container').style.display = 'none';
    });
    document.getElementById('save-coupon-btn')?.addEventListener('click', saveCouponForm);
    document.getElementById('cpn-type')?.addEventListener('change', updateCouponFormLabels);

    document.getElementById('new-team-btn')?.addEventListener('click', () => {
        document.getElementById('team-form-container').style.display = 'block';
    });
    document.getElementById('cancel-team-btn')?.addEventListener('click', () => {
        document.getElementById('team-form-container').style.display = 'none';
    });
    document.getElementById('save-team-btn')?.addEventListener('click', saveTeamMemberForm);

    document.getElementById('new-shipping-btn')?.addEventListener('click', () => openShippingRuleForm());
    document.getElementById('cancel-ship-btn')?.addEventListener('click', () => {
        document.getElementById('shipping-form-container').style.display = 'none';
    });
    document.getElementById('save-ship-btn')?.addEventListener('click', saveShippingRuleForm);
    document.getElementById('calc-order-val')?.addEventListener('input', renderShippingCalculatorPreview);
    document.getElementById('calc-region')?.addEventListener('input', renderShippingCalculatorPreview);

    document.getElementById('new-hero-slide-btn')?.addEventListener('click', () => {
        const activeGroup = heroGroups.find(g => g.active) || heroGroups[0];
        if (activeGroup) openHeroSlideForm(activeGroup.id);
    });
    document.getElementById('save-hero-slide-btn')?.addEventListener('click', saveHeroSlideForm);
    document.getElementById('cancel-hero-slide-btn')?.addEventListener('click', () => {
        document.getElementById('hero-slide-form-container').style.display = 'none';
    });

    document.getElementById('new-banner-btn')?.addEventListener('click', () => {
        document.getElementById('banner-form-container').style.display = 'block';
    });
    document.getElementById('save-banner-btn')?.addEventListener('click', savePromoBannerForm);
    document.getElementById('cancel-banner-btn')?.addEventListener('click', () => {
        document.getElementById('banner-form-container').style.display = 'none';
    });

    document.getElementById('close-order-detail-btn')?.addEventListener('click', () => {
        document.getElementById('order-detail-modal').style.display = 'none';
        activeOrderViewing = null;
    });
    document.getElementById('close-cust-detail-btn')?.addEventListener('click', () => {
        document.getElementById('customer-detail-modal').style.display = 'none';
    });

    document.getElementById('ord-detail-status-select')?.addEventListener('change', async (e) => {
        if (!activeOrderViewing) return;
        const newUIStatus = e.target.value;
        const machineStatus = UI_TO_BACKEND_ORDER_STATUS[newUIStatus] || newUIStatus.toUpperCase();
        try {
            await apiClient.put(`/admin/orders/${activeOrderViewing.id}/status`, { status: machineStatus });
            showToast(`Order status updated to ${newUIStatus}`);
            await refreshOrdersFromAPI();
        } catch (err) {
            showToast(`Error updating order status: ${err.message}`, 'error');
        }
    });

    document.getElementById('save-ord-shipment-btn')?.addEventListener('click', async () => {
        if (!activeOrderViewing) return;
        const courier = document.getElementById('ord-ship-courier').value.trim();
        const trackingNo = document.getElementById('ord-ship-tracking-no').value.trim();
        const shipDate = document.getElementById('ord-ship-date').value;
        const notes = document.getElementById('ord-ship-notes').value;

        const saveBtn = document.getElementById('save-ord-shipment-btn');
        const originalText = saveBtn ? saveBtn.textContent : '';
        if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }

        try {
            await apiClient.put(`/admin/orders/${activeOrderViewing.id}/shipping`, {
                courier,
                tracking_no: trackingNo,
                ship_date: shipDate,
                ship_notes: notes
            });
            showToast(`Courier details saved for Order ${activeOrderViewing.order_id}`);
            await refreshOrdersFromAPI();
        } catch (err) {
            showToast(`Error saving shipment details: ${err.message}`, 'error');
        } finally {
            if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = originalText || "SAVE COURIER & SHIPMENT DETAILS"; }
        }
    });

    document.getElementById('save-announcement-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('save-announcement-btn');
        const originalText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = "SAVING..."; }

        const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        const isMarshans = activeStoreId === 2;

        let text = document.getElementById('set-announcement')?.value.trim() || '';
        const active = document.getElementById('set-announcement-active')?.value === 'true';

        // Safe sensible default if enabled without custom message
        if (active && !text) {
            text = isMarshans
                ? 'PRECISION 3D PRINTING & CUSTOM ON-DEMAND MANUFACTURING'
                : 'WELCOME TO CHIPAKK! FREE SHIPPING ON ORDERS ₹300+';
            if (document.getElementById('set-announcement')) {
                document.getElementById('set-announcement').value = text;
            }
        }

        const payload = {
            announcement_text: text,
            announcement_active: active
        };

        try {
            await apiClient.put('/admin/settings', payload);
            try {
                await apiClient.put('/admin/store-builder', {
                    announcement_bar: {
                        enabled: active,
                        text: text,
                        mode: 'MARQUEE',
                        marquee_speed: 'normal'
                    }
                });
            } catch (_) {
                // Secondary sync notice only
            }
            showToast(`Announcement banner saved successfully for ${isMarshans ? 'THE MARSHANS' : 'CHIPAKK'}.`);
            await Promise.allSettled([
                refreshSettingsFromAPI(),
                refreshStoreBuilderFromAPI()
            ]);
        } catch (err) {
            showToast(`Error saving announcement: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = originalText || "SAVE ANNOUNCEMENT BANNER"; }
        }
    });

    document.getElementById('save-business-settings-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('save-business-settings-btn');
        const originalText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = "SAVING..."; }

        const email = document.getElementById('set-support-email').value.trim();
        const gstRaw = document.getElementById('set-gst-rate')?.value || '0';
        const gstVal = gstRaw === '' || isNaN(Number(gstRaw)) ? 0 : Number(gstRaw);

        const payload = {
            store_name: document.getElementById('set-store-name').value.trim(),
            business_email: email,
            support_email: email,
            support_phone: document.getElementById('set-support-phone').value.trim(),
            // the supplier identity (GSTIN, legal name, address) is saved separately: it is ONE record for both stores
            trade_name: document.getElementById('set-trade-name')?.value.trim() || undefined,
            gst_enabled: false,
            gst_pct: gstVal,
            gst_rate: gstVal,
            default_gst_rate: gstVal,
            invoice_prefix: (document.getElementById('set-invoice-prefix')?.value.trim() || '').toUpperCase() || undefined,
            custom_sticker_hsn_code: document.getElementById('set-custom-hsn')?.value.trim() || '',
            custom_sticker_gst_rate: document.getElementById('set-custom-gst-rate')?.value.trim() || '',
            currency_symbol: document.getElementById('set-currency').value.trim(),
            order_prefix: document.getElementById('set-order-prefix').value.trim(),
            default_rating: Number(document.getElementById('set-default-rating').value) || 4.7
        };

        try {
            await apiClient.put('/admin/settings', payload);
            showToast("Business settings saved successfully.");
            await refreshSettingsFromAPI();
        } catch (err) {
            showToast(`Error saving business settings: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = originalText || "SAVE BUSINESS SETTINGS"; }
        }
    });

    document.getElementById('save-store-ops-settings-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('save-store-ops-settings-btn');
        const originalText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = "APPLYING..."; }

        const isAccepting = document.getElementById('set-orders-accepting').value === 'true';
        const maintenanceMsg = document.getElementById('set-maintenance-msg').value.trim();
        const maintenanceImage = document.getElementById('set-maintenance-image')?.value.trim() || '';

        const payload = {
            store_status: document.getElementById('set-store-status').value,
            maintenance_active: document.getElementById('set-maintenance-active').value === 'true',
            maintenance_msg: maintenanceMsg,
            maintenance_message: maintenanceMsg,
            maintenance_image: maintenanceImage,
            orders_accepting: isAccepting,
            order_acceptance: isAccepting ? 'ACCEPTING ORDERS' : 'PAUSED',
            orders_paused_msg: document.getElementById('set-orders-paused-msg').value.trim()
        };

        try {
            await apiClient.put('/admin/settings', payload);
            showToast("Store Operations & Maintenance settings applied.");
            await refreshSettingsFromAPI();
        } catch (err) {
            showToast(`Error applying store operations settings: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = originalText || "APPLY STORE OPERATIONS SETTINGS"; }
        }
    });

    // Save Store-Specific Shipping Policies
    document.getElementById('save-shipping-settings-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('save-shipping-settings-btn');
        const originalText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = "SAVING..."; }

        const activeStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
        const isMarshans = activeStoreId === 2;

        const feeRupees = Math.max(Number(document.getElementById('set-shipping-fee')?.value) || 0, 0);
        const freeEnabled = isMarshans ? false : (document.getElementById('set-free-shipping-enabled')?.value === 'true');
        const thresholdRupees = Math.max(Number(document.getElementById('set-free-shipping-threshold')?.value) || 0, 0);

        const payload = {
            shipping_fee: activeStoreId === 1 ? feeRupees : (feeRupees * 100),
            free_shipping_enabled: freeEnabled,
            free_shipping_threshold: freeEnabled ? (activeStoreId === 1 ? thresholdRupees : (thresholdRupees * 100)) : 0
        };

        try {
            await apiClient.put('/admin/settings', payload);
            showToast(`${isMarshans ? 'THE MARSHANS' : 'CHIPAKK'} shipping policies saved successfully.`);
            await refreshSettingsFromAPI();
        } catch (err) {
            showToast(`Error saving shipping settings: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = originalText || "SAVE STORE SHIPPING SETTINGS"; }
        }
    });

    // Save THE MARSHANS 3D Manufacturing & Quotation Policies
    document.getElementById('save-3d-settings-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('save-3d-settings-btn');
        const originalText = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = "SAVING..."; }

        const payload = {
            material_settings: {
                default_infill: Number(document.getElementById('set-3d-default-infill')?.value) || 20,
                allow_custom_filaments: true,
                min_wall_thickness_mm: 1.2
            },
            production_settings: {
                auto_assign_printers: document.getElementById('set-3d-auto-assign')?.value === 'true',
                qa_inspection_required: true
            },
            quotation_settings: {
                auto_quote_multiplier: Number(document.getElementById('set-3d-quote-multiplier')?.value) || 2.5,
                quote_validity_days: Number(document.getElementById('set-3d-quote-validity')?.value) || 14,
                rush_fee_pct: 30
            }
        };

        try {
            await apiClient.put('/admin/settings', payload);
            showToast("THE MARSHANS 3D manufacturing policies saved successfully.");
            await refreshSettingsFromAPI();
        } catch (err) {
            showToast(`Error saving 3D settings: ${err.message}`, 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = originalText || "SAVE 3D MANUFACTURING POLICIES"; }
        }
    });

    // =========================================================================
    // MULTI-STORE CONTEXT SWITCHER HANDLERS
    // =========================================================================

    document.getElementById('switch-store-chipakk')?.addEventListener('click', () => switchActiveStore(1));
    document.getElementById('switch-store-marshans')?.addEventListener('click', () => switchActiveStore(2));

    // Category Image Live Preview and Upload Listener
    document.getElementById('cat-image')?.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        const prevBox = document.getElementById('cat-image-preview-box');
        const prevImg = document.getElementById('cat-image-preview-img');
        const fallbackImg = ADMIN_IMAGE_PLACEHOLDER;
        if (prevBox && prevImg) {
            if (val) {
                const res = resolveAdminImageUrl(val);
                prevImg.onerror = () => { if (!prevImg.dataset.failed) { prevImg.dataset.failed = '1'; prevImg.onerror = null; prevImg.src = fallbackImg; } };
                prevImg.src = res || fallbackImg;
                prevBox.style.display = 'block';
            } else {
                prevBox.style.display = 'none';
                prevImg.src = '';
            }
        }
    });

    document.getElementById('upload-cat-img-btn')?.addEventListener('click', () => {
        document.getElementById('cat-image-file')?.click();
    });

    document.getElementById('cat-image-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const uploadBtn = document.getElementById('upload-cat-img-btn');
        const origText = uploadBtn ? uploadBtn.textContent : '';
        if (uploadBtn) { uploadBtn.disabled = true; uploadBtn.textContent = '...'; }
        try {
            const formData = new FormData();
            formData.append('image', file);
            const res = await apiClient.upload('/admin/upload', formData);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                const catInput = document.getElementById('cat-image');
                if (catInput) catInput.value = uploadedUrl;
                const prevBox = document.getElementById('cat-image-preview-box');
                const prevImg = document.getElementById('cat-image-preview-img');
                const fallbackImg = ADMIN_IMAGE_PLACEHOLDER;
                if (prevBox && prevImg) {
                    const resolved = resolveAdminImageUrl(uploadedUrl);
                    prevImg.onerror = () => { if (!prevImg.dataset.failed) { prevImg.dataset.failed = '1'; prevImg.onerror = null; prevImg.src = fallbackImg; } };
                    prevImg.src = resolved || fallbackImg;
                    prevBox.style.display = 'block';
                }
                showToast('Category image uploaded successfully');
            }
        } catch (err) {
            showToast(`Upload failed: ${err.message}`, 'error');
        } finally {
            if (uploadBtn) { uploadBtn.disabled = false; uploadBtn.textContent = origText || 'UPLOAD'; }
            e.target.value = '';
        }
    });

    // Category Experience Switcher Listener
    document.getElementById('cat-experience-type')?.addEventListener('change', (e) => {
        const val = (e.target.value || '').toLowerCase();
        const glowBox = document.getElementById('cat-glow-settings-container');
        if (glowBox) {
            glowBox.style.display = val === 'glow' ? 'block' : 'none';
        }
        checkCategoryLumoMode();
    });
    document.getElementById('cat-name')?.addEventListener('input', checkCategoryLumoMode);
    document.getElementById('cat-slug')?.addEventListener('input', checkCategoryLumoMode);

    // Glow Color Picker <-> Text Sync
    document.getElementById('cat-glow-color-picker')?.addEventListener('input', (e) => {
        const textInput = document.getElementById('cat-glow-color');
        if (textInput) textInput.value = e.target.value;
    });
    document.getElementById('cat-glow-color')?.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        if (/^#[0-9A-Fa-f]{6}$/.test(val)) {
            const picker = document.getElementById('cat-glow-color-picker');
            if (picker) picker.value = val;
        }
    });

    // Hero Light Image Upload & Preview Listener
    document.getElementById('cat-hero-light')?.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        const prevBox = document.getElementById('hero-light-prev-box');
        const prevImg = document.getElementById('hero-light-prev-img');
        if (prevBox && prevImg) {
            if (val) {
                const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
                prevImg.src = val.startsWith('http') ? val : (apiHost + val);
                prevBox.style.display = 'block';
            } else {
                prevBox.style.display = 'none';
            }
        }
    });
    document.getElementById('upload-hero-light-btn')?.addEventListener('click', () => {
        document.getElementById('cat-hero-light-file')?.click();
    });
    document.getElementById('cat-hero-light-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const uploadBtn = document.getElementById('upload-hero-light-btn');
        const origText = uploadBtn ? uploadBtn.textContent : '';
        if (uploadBtn) { uploadBtn.disabled = true; uploadBtn.textContent = '...'; }
        try {
            const formData = new FormData();
            formData.append('image', file);
            const res = await apiClient.upload('/admin/upload', formData);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                const input = document.getElementById('cat-hero-light');
                if (input) input.value = uploadedUrl;
                const prevBox = document.getElementById('hero-light-prev-box');
                const prevImg = document.getElementById('hero-light-prev-img');
                if (prevBox && prevImg) {
                    const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
                    prevImg.src = uploadedUrl.startsWith('http') ? uploadedUrl : (apiHost + uploadedUrl);
                    prevBox.style.display = 'block';
                }
                showToast('Hero light image uploaded');
            }
        } catch (err) {
            showToast(`Upload failed: ${err.message}`, 'error');
        } finally {
            if (uploadBtn) { uploadBtn.disabled = false; uploadBtn.textContent = origText || 'UPLOAD'; }
            e.target.value = '';
        }
    });

    // Hero Dark Image Upload & Preview Listener
    document.getElementById('cat-hero-dark')?.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        const prevBox = document.getElementById('hero-dark-prev-box');
        const prevImg = document.getElementById('hero-dark-prev-img');
        if (prevBox && prevImg) {
            if (val) {
                const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
                prevImg.src = val.startsWith('http') ? val : (apiHost + val);
                prevBox.style.display = 'block';
            } else {
                prevBox.style.display = 'none';
            }
        }
    });
    document.getElementById('upload-hero-dark-btn')?.addEventListener('click', () => {
        document.getElementById('cat-hero-dark-file')?.click();
    });
    document.getElementById('cat-hero-dark-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const uploadBtn = document.getElementById('upload-hero-dark-btn');
        const origText = uploadBtn ? uploadBtn.textContent : '';
        if (uploadBtn) { uploadBtn.disabled = true; uploadBtn.textContent = '...'; }
        try {
            const formData = new FormData();
            formData.append('image', file);
            const res = await apiClient.upload('/admin/upload', formData);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                const input = document.getElementById('cat-hero-dark');
                if (input) input.value = uploadedUrl;
                const prevBox = document.getElementById('hero-dark-prev-box');
                const prevImg = document.getElementById('hero-dark-prev-img');
                if (prevBox && prevImg) {
                    const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
                    prevImg.src = uploadedUrl.startsWith('http') ? uploadedUrl : (apiHost + uploadedUrl);
                    prevBox.style.display = 'block';
                }
                showToast('Hero dark image uploaded');
            }
        } catch (err) {
            showToast(`Upload failed: ${err.message}`, 'error');
        } finally {
            if (uploadBtn) { uploadBtn.disabled = false; uploadBtn.textContent = origText || 'UPLOAD'; }
            e.target.value = '';
        }
    });

    // Maintenance Image Live Preview and Upload Listener
    document.getElementById('set-maintenance-image')?.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        const prevBox = document.getElementById('set-maintenance-image-preview-box');
        const prevImg = document.getElementById('set-maintenance-image-preview-img');
        if (prevBox && prevImg) {
            if (val) {
                const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
                prevImg.src = val.startsWith('http') ? val : (apiHost + val);
                prevBox.style.display = 'block';
            } else {
                prevBox.style.display = 'none';
            }
        }
    });

    document.getElementById('upload-maintenance-img-btn')?.addEventListener('click', () => {
        document.getElementById('set-maintenance-image-file')?.click();
    });

    document.getElementById('set-maintenance-image-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const uploadBtn = document.getElementById('upload-maintenance-img-btn');
        const origText = uploadBtn ? uploadBtn.textContent : '';
        if (uploadBtn) { uploadBtn.disabled = true; uploadBtn.textContent = '...'; }
        try {
            const formData = new FormData();
            formData.append('image', file);
            const res = await apiClient.upload('/admin/upload', formData);
            const uploadedUrl = res?.data?.url || res?.url;
            if (uploadedUrl) {
                const maintInput = document.getElementById('set-maintenance-image');
                if (maintInput) maintInput.value = uploadedUrl;
                const prevBox = document.getElementById('set-maintenance-image-preview-box');
                const prevImg = document.getElementById('set-maintenance-image-preview-img');
                if (prevBox && prevImg) {
                    const apiHost = apiClient.baseUrl ? apiClient.baseUrl.replace(/\/api$/, '') : 'https://api.chipakk.shop';
                    prevImg.src = uploadedUrl.startsWith('http') ? uploadedUrl : (apiHost + uploadedUrl);
                    prevBox.style.display = 'block';
                }
                showToast('Maintenance image uploaded successfully');
            }
        } catch (err) {
            showToast(`Upload failed: ${err.message}`, 'error');
        } finally {
            if (uploadBtn) { uploadBtn.disabled = false; uploadBtn.textContent = origText || 'UPLOAD'; }
            e.target.value = '';
        }
    });

    // Auto-refresh audit logs on mutating API actions (POST, PUT, DELETE) only
    let auditDebounce = null;
    window.addEventListener('admin-api-activity', (e) => {
        const method = (e.detail?.method || 'GET').toUpperCase();
        const endpoint = e.detail?.endpoint || '';

        // Ignore read-only GET queries and audit-log fetches to break infinite feedback loops
        if (method === 'GET' || endpoint.includes('audit-logs')) {
            return;
        }

        clearTimeout(auditDebounce);
        auditDebounce = setTimeout(() => {
            refreshAuditLogsFromAPI();
        }, 1200);
    });

    // Refresh controls for active sessions, team members, and audit logs
    document.getElementById('refresh-sessions-btn')?.addEventListener('click', async () => {
        showToast('Refreshing active sessions...');
        await refreshActiveSessionsFromAPI();
    });

    document.getElementById('refresh-team-btn')?.addEventListener('click', async () => {
        showToast('Refreshing team members...');
        await refreshTeamFromAPI();
    });

    document.getElementById('refresh-audit-logs-btn')?.addEventListener('click', async () => {
        showToast('Refreshing audit logs...');
        await refreshAuditLogsFromAPI();
    });

    document.getElementById('audit-goto-sessions-btn')?.addEventListener('click', () => {
        const teamTabLink = document.querySelector('.admin-nav-item[data-tab="tab-team"]');
        if (teamTabLink) teamTabLink.click();
    });

    // --- MARSHANS MODULES EVENT LISTENERS ---
    document.getElementById('new-material-btn')?.addEventListener('click', () => openMaterialForm());
    document.getElementById('save-material-btn')?.addEventListener('click', saveMaterialForm);
    document.getElementById('cancel-material-btn')?.addEventListener('click', () => {
        const c = document.getElementById('material-form-container');
        if (c) c.style.display = 'none';
    });
    document.getElementById('material-search-input')?.addEventListener('input', renderMaterialsTable);
    document.getElementById('material-filter-type')?.addEventListener('change', renderMaterialsTable);
    document.getElementById('mat-color-picker')?.addEventListener('input', (e) => {
        const hex = document.getElementById('mat-color-hex');
        if (hex) hex.value = e.target.value;
    });
    document.getElementById('mat-color-hex')?.addEventListener('input', (e) => {
        const picker = document.getElementById('mat-color-picker');
        if (picker && /^#[0-9A-F]{6}$/i.test(e.target.value)) picker.value = e.target.value;
    });

    document.getElementById('new-inventory-adjust-btn')?.addEventListener('click', () => {
        const c = document.getElementById('inventory-form-container');
        if (c) {
            c.style.display = 'block';
            c.scrollIntoView({ behavior: 'smooth' });
        }
    });
    document.getElementById('save-inventory-adjust-btn')?.addEventListener('click', saveInventoryAdjust);
    document.getElementById('cancel-inventory-adjust-btn')?.addEventListener('click', () => {
        const c = document.getElementById('inventory-form-container');
        if (c) c.style.display = 'none';
    });

    document.getElementById('new-finishing-btn')?.addEventListener('click', () => openFinishingForm());
    document.getElementById('save-finishing-btn')?.addEventListener('click', saveFinishingForm);
    document.getElementById('cancel-finishing-btn')?.addEventListener('click', () => {
        const c = document.getElementById('finishing-form-container');
        if (c) c.style.display = 'none';
    });

    document.querySelectorAll('#prod-jobs-filter-tabs .order-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('#prod-jobs-filter-tabs .order-tab-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            activeProdJobStage = btn.getAttribute('data-job-stage') || '';
            refreshProductionJobsFromAPI(activeProdJobStage);
        });
    });
    document.getElementById('save-job-modal-btn')?.addEventListener('click', saveProductionJobModal);
    document.getElementById('close-job-modal-btn')?.addEventListener('click', () => {
        const m = document.getElementById('production-job-modal');
        if (m) m.style.display = 'none';
    });

    document.querySelectorAll('#custom-req-filter-tabs .order-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('#custom-req-filter-tabs .order-tab-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            activeCustomReqStatus = btn.getAttribute('data-req-status') || '';
            refreshCustomRequestsFromAPI(activeCustomReqStatus);
        });
    });
    document.getElementById('submit-quote-btn')?.addEventListener('click', submitCustomQuotation);
    document.getElementById('convert-order-btn')?.addEventListener('click', convertCustomRequestToOrder);
    document.getElementById('reject-quote-btn')?.addEventListener('click', rejectCustomRequest);
    document.getElementById('close-quote-modal-btn')?.addEventListener('click', () => {
        const m = document.getElementById('custom-request-modal');
        if (m) m.style.display = 'none';
    });

    // --- CHIPAKK PRODUCTION INVENTORY EVENT LISTENERS ---
    document.getElementById('btn-chipakk-add-material')?.addEventListener('click', () => openChipakkMaterialModal());
    document.getElementById('btn-chipakk-record-movement')?.addEventListener('click', () => openChipakkMovementModal());
    document.getElementById('btn-chipakk-history')?.addEventListener('click', () => openChipakkHistoryModal());
    document.getElementById('btn-refresh-chipakk-mat')?.addEventListener('click', refreshChipakkMaterialsFromAPI);
    document.getElementById('chipakk-mat-search')?.addEventListener('input', renderChipakkMaterialsTable);
    document.getElementById('chipakk-mat-type-filter')?.addEventListener('change', renderChipakkMaterialsTable);
    document.getElementById('chipakk-mat-low-filter')?.addEventListener('change', renderChipakkMaterialsTable);
    document.getElementById('btn-reorder-filter')?.addEventListener('click', () => {
        const chk = document.getElementById('chipakk-mat-low-filter');
        if (chk) { chk.checked = true; renderChipakkMaterialsTable(); }
    });

    document.getElementById('close-chipakk-mat-modal-btn')?.addEventListener('click', closeChipakkMaterialModal);
    document.getElementById('btn-cancel-chipakk-mat')?.addEventListener('click', closeChipakkMaterialModal);
    document.getElementById('form-chipakk-material')?.addEventListener('submit', saveChipakkMaterial);

    document.getElementById('close-chipakk-mov-modal-btn')?.addEventListener('click', closeChipakkMovementModal);
    document.getElementById('btn-cancel-chipakk-mov')?.addEventListener('click', closeChipakkMovementModal);
    document.getElementById('form-chipakk-movement')?.addEventListener('submit', saveChipakkMovement);

    document.getElementById('chipakk-mov-material')?.addEventListener('change', (e) => {
        const selectedId = e.target.value;
        const mat = chipakkMaterials.find(x => String(x.id) === String(selectedId));
        const infoBox = document.getElementById('chipakk-mov-current-info');
        const curStockEl = document.getElementById('chipakk-mov-cur-stock');
        const curSafetyEl = document.getElementById('chipakk-mov-cur-safety');
        const unitLabel = document.getElementById('chipakk-mov-unit-label');
        const costInput = document.getElementById('chipakk-mov-cost');

        if (mat) {
            if (infoBox) infoBox.style.display = 'block';
            if (curStockEl) curStockEl.textContent = `${mat.stock} ${mat.unit}`;
            if (curSafetyEl) curSafetyEl.textContent = `${mat.safety_stock} ${mat.unit}`;
            if (unitLabel) unitLabel.textContent = `(${mat.unit})`;
            if (costInput && mat.cost) costInput.value = (mat.cost / 100).toFixed(2);
        } else {
            if (infoBox) infoBox.style.display = 'none';
            if (unitLabel) unitLabel.textContent = '';
        }
    });

    document.getElementById('chipakk-mov-type')?.addEventListener('change', (e) => {
        const dirWrap = document.getElementById('chipakk-mov-direction-wrap');
        const costWrap = document.getElementById('chipakk-mov-cost-wrap');
        if (dirWrap) dirWrap.style.display = e.target.value === 'ADJUSTMENT' ? 'block' : 'none';
        if (costWrap) costWrap.style.display = e.target.value === 'PURCHASE' ? 'block' : 'none';
    });

    document.getElementById('close-chipakk-hist-modal-btn')?.addEventListener('click', closeChipakkHistoryModal);
    document.getElementById('btn-refresh-chipakk-hist')?.addEventListener('click', refreshChipakkMovements);
    document.getElementById('chipakk-hist-mat-filter')?.addEventListener('change', refreshChipakkMovements);
    document.getElementById('chipakk-hist-type-filter')?.addEventListener('change', refreshChipakkMovements);

    // --- THE MARSHANS CUSTOM FORGE EVENT LISTENERS ---
    document.querySelectorAll('#custom-forge-status-tabs .order-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('#custom-forge-status-tabs .order-tab-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            activeCfStatus = btn.getAttribute('data-cf-status') || '';
            const searchVal = (document.getElementById('custom-forge-search-input')?.value || '').trim();
            refreshCustomForgeOrdersFromAPI(activeCfStatus, searchVal);
        });
    });

    let cfSearchDebounce = null;
    document.getElementById('custom-forge-search-input')?.addEventListener('input', (e) => {
        clearTimeout(cfSearchDebounce);
        cfSearchDebounce = setTimeout(() => {
            refreshCustomForgeOrdersFromAPI(activeCfStatus, e.target.value.trim());
        }, 250);
    });

    document.getElementById('custom-forge-reset-search-btn')?.addEventListener('click', () => {
        const input = document.getElementById('custom-forge-search-input');
        if (input) input.value = '';
        refreshCustomForgeOrdersFromAPI(activeCfStatus, '');
    });

    document.getElementById('close-cf-order-modal-btn')?.addEventListener('click', () => {
        const modal = document.getElementById('custom-forge-order-modal');
        if (modal) modal.style.display = 'none';
        activeCfOrderViewing = null;
    });

    document.getElementById('cf-update-status-btn')?.addEventListener('click', updateCustomForgeStatus);
    document.getElementById('cf-refresh-pricing-btn')?.addEventListener('click', () => refreshCustomForgeProductFromAPI());
    document.getElementById('cf-save-pricing-btn')?.addEventListener('click', () => saveCustomForgePricing());

    window.addEventListener('click', (e) => {
        const cfModal = document.getElementById('custom-forge-order-modal');
        if (cfModal && e.target === cfModal) {
            cfModal.style.display = 'none';
            activeCfOrderViewing = null;
        }
    });

    // Single Guarded Periodic Polling (every 30s) for live sessions, team members, and audit logs
    if (!window.__adminPollingInterval) {
        window.__adminPollingInterval = setInterval(() => {
            if (document.visibilityState === 'visible') {
                refreshActiveSessionsFromAPI();
                refreshAuditLogsFromAPI();
                refreshTeamFromAPI();
                if (apiClient.getActiveStoreId() === 2) {
                    checkCustomForgeUnreadCount();
                }
            }
        }, 30000);
    }
}

// Global Export Routine Helpers
window.updateState = updateState;
window.saveState = saveState;
window.showToast = showToast;
window.populateCategoryDropdowns = populateCategoryDropdowns;
window.refreshProductsFromAPI = refreshProductsFromAPI;
window.refreshCategoriesFromAPI = refreshCategoriesFromAPI;
window.updateStoreSwitcherUI = updateStoreSwitcherUI;
window.switchActiveStore = switchActiveStore;
window.refreshCustomForgeProductFromAPI = refreshCustomForgeProductFromAPI;
window.saveCustomForgePricing = saveCustomForgePricing;


/* =========================================================
   LEGAL SUPPLIER (shared by CHIPAKK and THE MARSHANS) + GST READINESS
   ========================================================= */
async function loadLegalSupplierPanel() {
    const box = document.getElementById('supplier-readiness');
    if (!box) return;
    try {
        const [supRes, taxRes] = await Promise.all([apiClient.get('/admin/legal-supplier'), apiClient.get('/admin/tax-profile')]);
        const sup = (supRes && (supRes.data || supRes)).supplier || null;
        const readiness = ((taxRes && (taxRes.data || taxRes)).readiness) || {};
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
        set('set-supplier-name', sup && sup.legal_name);
        set('set-supplier-gstin', sup && sup.gstin);
        set('set-supplier-address', sup && sup.address);
        set('set-supplier-state', sup && sup.state ? `${sup.state} (${sup.state_code})` : '');
        set('set-supplier-pin', sup && sup.pincode);
        const miss = (list) => (list && list.length ? list.join(', ') : 'nothing');
        const okCheckout = readiness.checkout_ready, okInvoice = readiness.invoice_ready;
        box.style.borderColor = okCheckout ? (okInvoice ? '#15803d' : '#b45309') : '#b91c1c';
        box.style.background = okCheckout ? (okInvoice ? '#f0fdf4' : '#fffbeb') : '#fef2f2';
        box.textContent = `Checkout: ${okCheckout ? 'READY' : 'BLOCKED (missing: ' + miss(readiness.missing_for_checkout) + ')'}  |  Invoices: ${okInvoice ? 'READY' : 'NOT READY (missing: ' + miss(readiness.missing_for_invoice) + ')'}`;
    } catch (err) {
        box.textContent = 'Could not load the tax configuration: ' + err.message;
    }
}

document.getElementById('set-supplier-gstin')?.addEventListener('input', (e) => {
    const v = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '');
    e.target.value = v;
    const hint = document.getElementById('set-supplier-gstin-hint');
    if (hint && v.length >= 2) hint.textContent = `State code ${v.slice(0, 2)} is read from the GSTIN; the full number is verified when you save.`;
});

document.getElementById('save-supplier-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('save-supplier-btn');
    const original = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'SAVING...'; }
    try {
        await apiClient.put('/admin/legal-supplier', {
            legal_name: document.getElementById('set-supplier-name').value.trim(),
            gstin: document.getElementById('set-supplier-gstin').value.trim(),
            address: document.getElementById('set-supplier-address').value.trim(),
            pincode: document.getElementById('set-supplier-pin').value.trim()
        });
        showToast('Legal supplier saved. It now applies to both CHIPAKK and THE MARSHANS.');
        await loadLegalSupplierPanel();
    } catch (err) {
        showToast(`Could not save the legal supplier: ${err.message}`, 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = original || 'SAVE LEGAL SUPPLIER'; }
    }
});

// =============================================================================
// 14. UNIFIED LOGISTICS & READY-TO-SHIP WORKSPACE CONTROLLER
// =============================================================================

function buildLocalDevLogisticsOverview(storeId) {
    const sId = Number(storeId) === 2 ? 2 : 1;
    const isMarshans = sId === 2;
    return {
        store_id: sId,
        store_name: isMarshans ? 'THE MARSHANS' : 'CHIPAKK',
        wallet: { ok: isMarshans, configured: true, balance_rupees: isMarshans ? 4250 : null },
        settings: {
            primary_provider: 'shiprocket',
            shiprocket_enabled: isMarshans,
            pickup_location_name: 'Primary',
            pickup_pincode: '500090',
            pickup_cutoff_ist: '14:00:00',
            courier_selection_mode: 'cheapest_eligible',
            preferred_courier_ids: isMarshans ? [42, 11] : [],
            blocked_courier_ids: []
        },
        packaging_profiles: isMarshans
            ? [
                { id: 1, name: 'Standard 1 FT Sculpture Box', weight_grams: 650, length_cm: 20, breadth_cm: 18, height_cm: 15 },
                { id: 2, name: 'Large 2 FT Forge Crate', weight_grams: 1850, length_cm: 45, breadth_cm: 30, height_cm: 28 }
              ]
            : [
                { id: 10, name: 'Rigid Stay-Flat Sticker Mailer', weight_grams: 120, length_cm: 22, breadth_cm: 16, height_cm: 2 }
              ],
        pending_queue: isMarshans
            ? [
                { id: 901, order_number: 'MRSH-1098', is_custom_forge: false, fulfillment_status: 'processing', payment_method: 'PREPAID', payment_status: 'paid', customer_name: 'Priya Nair', customer_phone: '+91 9876543210', ready_to_ship_approved: 0 },
                { id: 702, order_number: 'MRSH-CF-2040', is_custom_forge: true, fulfillment_status: 'ready_to_ship', payment_method: 'COD', payment_status: 'pending', customer_name: 'Meera Iyer', customer_phone: '+91 9822011223', ready_to_ship_approved: 1 }
              ]
            : [
                { id: 401, order_number: 'CHP-2084', is_custom_forge: false, fulfillment_status: 'processing', payment_method: 'RAZORPAY', payment_status: 'paid', customer_name: 'Rohan Kapoor', customer_phone: '+91 9810020030', ready_to_ship_approved: 0 }
              ],
        jobs: [
            { id: isMarshans ? 21 : 11, order_id: isMarshans ? 702 : 401, parcel_index: 1, current_step: 'assign_awb', status: 'queued', last_error: 'Awaiting pickup confirmation before live carrier booking' },
            { id: isMarshans ? 22 : 12, order_id: isMarshans ? 901 : 402, parcel_index: 1, current_step: 'create_order', status: 'uncertain', last_error: 'Network timeout during previous createOrder attempt — remote reconciliation required before retry' }
        ],
        shipments: [
            { id: isMarshans ? 301 : 101, shiprocket_shipment_id: isMarshans ? 88101 : 77101, shiprocket_order_id: isMarshans ? 98101 : 78101, channel_order_id: isMarshans ? 'MRSH-CF-2040' : 'CHP-2083', parcel_index: 1, carrier_provider: 'shiprocket', awb_code: isMarshans ? 'SR774129801' : 'SR664129801', courier_name: 'Delhivery Surface', weight_grams: isMarshans ? 850 : 120, length_cm: isMarshans ? 24 : 22, breadth_cm: isMarshans ? 20 : 16, height_cm: isMarshans ? 18 : 2, shipment_status: 'AWB_ASSIGNED', pickup_scheduled_date: '2026-12-28', label_url: '#preview-label' },
            ...(isMarshans ? [{ id: 302, shiprocket_shipment_id: 88102, shiprocket_order_id: 98102, channel_order_id: 'MRSH-CF-2040-P2', parcel_index: 2, carrier_provider: 'shiprocket', awb_code: 'SR774129802', courier_name: 'Delhivery Surface', weight_grams: 550, length_cm: 20, breadth_cm: 16, height_cm: 12, shipment_status: 'PICKUP_SCHEDULED', pickup_scheduled_date: '2026-12-28', label_url: '#preview-label-p2' }] : [])
        ],
        pickup_batches: isMarshans ? [{ id: 5, shipment_count: 2, pickup_scheduled_date: '2026-12-28', batch_status: 'pickup_scheduled', manifest_url: '#preview-manifest' }] : [],
        exceptions: [
            { id: 1, exception_type: 'NDR_CUSTOMER_UNAVAILABLE', order_number: isMarshans ? 'MRSH-1097' : 'CHP-2083', awb_code: isMarshans ? 'SR774129700' : 'SR664129700', summary: 'Buyer unreachable during first doorstep attempt — ready for Re-Attempt or RTO review.', status: 'open', resolution_action: null }
        ],
        financial_ledger: [
            { order_number: isMarshans ? 'MRSH-CF-2040' : 'CHP-2084', payment_method: isMarshans ? 'COD' : 'PREPAID', customer_shipping_paise: isMarshans ? 8000 : 5000, customer_cod_fee_paise: isMarshans ? 4000 : 0, estimated_freight_paise: isMarshans ? 7400 : 4500, estimated_cod_paise: isMarshans ? 3500 : 0, cod_remittance_status: isMarshans ? 'pending_remittance' : 'not_applicable' }
        ]
    };
}

async function refreshLogisticsWorkspaceFromAPI() {
    const root = document.getElementById('logistics-workspace-root');
    if (!root) return;
    try {
        let data = {};
        if (isLocalDevPreviewActive && isLocalDevHost()) {
            const previewStoreId = apiClient.getActiveStoreId ? apiClient.getActiveStoreId() : 1;
            data = buildLocalDevLogisticsOverview(previewStoreId);
        } else {
            const res = await apiClient.get('/admin/logistics/overview');
            data = res?.data || res || {};
        }
        window.__logisticsPackagingProfiles = Array.isArray(data.packaging_profiles) ? data.packaging_profiles : [];

        const storeBadge = document.getElementById('logistics-store-badge');
        const provBadge = document.getElementById('logistics-provider-badge');
        const walletBadge = document.getElementById('logistics-wallet-badge');
        if (storeBadge) storeBadge.textContent = `STORE ${data.store_id}: ${data.store_name || ''}`;
        if (provBadge) {
            const srState = data.settings?.shiprocket_enabled
                ? (data.settings?.shiprocket_configured ? 'SHIPROCKET ACTIVE' : 'SHIPROCKET ENABLED (CONFIG MISSING)')
                : 'SHIPROCKET STANDBY';
            provBadge.textContent = `${String(data.settings?.primary_provider || '').toUpperCase()} (${srState})`;
        }
        if (walletBadge) {
            walletBadge.textContent = data.wallet?.ok && data.wallet?.balance_rupees !== null
                ? `Shiprocket Wallet: ₹${Number(data.wallet.balance_rupees).toLocaleString('en-IN')}`
                : 'Shiprocket Wallet: Unavailable / Unconfigured';
        }

        // Render Pending Ready-to-Ship Queue
        const qBody = document.getElementById('logistics-queue-tbody');
        if (qBody) {
            const queue = Array.isArray(data.pending_queue) ? data.pending_queue : [];
            qBody.innerHTML = queue.map((o) => `
                <tr>
                    <td><strong>${escapeHtml(o.order_number)}</strong></td>
                    <td>${o.is_custom_forge ? '<span class="status-badge" style="background:#ede9fe;color:#5b21b6;">CUSTOM FORGE</span>' : '<span class="status-badge" style="background:#e0f2fe;color:#0369a1;">RETAIL</span>'} · ${escapeHtml(String(o.fulfillment_status || '').toUpperCase())}</td>
                    <td>${escapeHtml(String(o.payment_method || '').toUpperCase())} (${escapeHtml(String(o.payment_status || '').toUpperCase())})</td>
                    <td>${escapeHtml(o.customer_name || '-')} <small>${escapeHtml(o.customer_phone || '')}</small></td>
                    <td>${Number(o.ready_to_ship_approved) === 1 ? '<span class="status-badge status-live">APPROVED</span>' : '<span class="status-badge status-pending">PENDING VERIFICATION</span>'}</td>
                    <td><button type="button" class="retro-btn log-open-ord-btn" data-id="${escapeHtml(o.id)}" data-cf="${o.is_custom_forge ? '1' : '0'}" style="padding:3px 8px;font-size:0.72rem;">Inspect &amp; Ready-to-Ship</button></td>
                </tr>
            `).join('') || '<tr><td colspan="6">No pending orders in queue.</td></tr>';

            qBody.querySelectorAll('.log-open-ord-btn').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const id = btn.getAttribute('data-id');
                    const isCf = btn.getAttribute('data-cf') === '1';
                    if (isCf && typeof openCustomForgeDetailModal === 'function') openCustomForgeDetailModal(id);
                    else if (typeof openOrderDetailModal === 'function') openOrderDetailModal(id);
                });
            });
        }

        // Render Durable Jobs & Uncertain Reconciliation
        const jBody = document.getElementById('logistics-jobs-tbody');
        if (jBody) {
            const jobs = Array.isArray(data.jobs) ? data.jobs : [];
            jBody.innerHTML = jobs.map((j) => `
                <tr>
                    <td>#${escapeHtml(j.id)}</td>
                    <td>Order ${escapeHtml(j.order_id)} (P${escapeHtml(j.parcel_index)})</td>
                    <td><strong>${escapeHtml(j.current_step)}</strong></td>
                    <td><span class="status-badge">${escapeHtml(String(j.status || '').toUpperCase())}</span></td>
                    <td style="max-width:260px; white-space:normal;">${escapeHtml(j.last_error || '-')}</td>
                    <td>
                        ${j.status === 'uncertain'
                            ? `<button type="button" class="retro-btn log-reconcile-job-btn" data-id="${escapeHtml(j.id)}" style="padding:3px 8px;font-size:0.72rem;background:#b45309;color:#fff;">🔍 Reconcile Remote</button>`
                            : (j.status === 'queued' || j.status === 'retry_wait'
                                ? `<button type="button" class="retro-btn log-run-job-btn" data-id="${escapeHtml(j.id)}" data-step="${escapeHtml(j.current_step)}" style="padding:3px 8px;font-size:0.72rem;">▶ Run Step</button>`
                                : '—')}
                    </td>
                </tr>
            `).join('') || '<tr><td colspan="6">No fulfillment jobs recorded.</td></tr>';

            jBody.querySelectorAll('.log-run-job-btn').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    btn.disabled = true;
                    try {
                        let approval = {};
                        {
                            const courier = window.prompt('Enter the exact approved Shiprocket courier ID from the current physical-dimensions quote:');
                            if (courier === null) { btn.disabled = false; return; }
                            const charge = window.prompt('Enter owner-approved maximum quoted freight + COD charge, in INR (e.g. 150.00). Actual provider adjustments are not capped by this check.');
                            if (charge === null) { btn.disabled = false; return; }
                            if (!/^[1-9]\d*$/.test(courier) || !Number.isSafeInteger(Number(courier)) || !/^\d+(?:\.\d{1,2})?$/.test(charge) || Math.round(Number(charge)*100) <= 0 || !Number.isSafeInteger(Math.round(Number(charge)*100))) {
                                showToast('Invalid courier ID or approved amount', 'error'); btn.disabled = false; return;
                            }
                            if (!window.confirm('This may create a real shipment, assign an AWB, incur charges, and schedule pickup. Continue only for the explicitly authorized order and courier?')) { btn.disabled = false; return; }
                            approval = { approved_courier_id: Number(courier), approved_max_charge_paise: Math.round(Number(charge)*100) };
                        }
                        const outcome = await apiClient.post(`/admin/logistics/jobs/${btn.getAttribute('data-id')}/run`, approval);
                        const result = outcome?.data || outcome;
                        if (!result?.processed) showToast(result?.reason || result?.error || result?.code || 'Fulfillment held; inspect job status', 'error');
                        else showToast('Fulfillment job step processed');
                        refreshLogisticsWorkspaceFromAPI();
                    } catch (e) { showToast(e.message, 'error'); btn.disabled = false; }
                });
            });
            jBody.querySelectorAll('.log-reconcile-job-btn').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    btn.disabled = true;
                    try {
                        const r = await apiClient.post(`/admin/logistics/jobs/${btn.getAttribute('data-id')}/reconcile`, { confirm_retry_if_absent: true });
                        showToast(r?.data?.found ? 'Found remote shipment & synced cleanly!' : 'Confirmed absent remotely; re-queued safely.');
                        refreshLogisticsWorkspaceFromAPI();
                    } catch (e) { showToast(e.message, 'error'); btn.disabled = false; }
                });
            });
        }

        // Render Multi-Parcel Shipments + Docs
        const sBody = document.getElementById('logistics-shipments-tbody');
        if (sBody) {
            const ships = Array.isArray(data.shipments) ? data.shipments : [];
            sBody.innerHTML = ships.map((s) => `
                <tr>
                    <td>${s.shiprocket_shipment_id ? `<input type="checkbox" class="log-ship-checkbox" value="${escapeHtml(s.id)}" />` : '—'}</td>
                    <td><strong>${escapeHtml(s.channel_order_id)}</strong> (P${escapeHtml(s.parcel_index)})</td>
                    <td>${escapeHtml(String(s.carrier_provider || '').toUpperCase())}</td>
                    <td><code>${escapeHtml(s.awb_code || 'Pending AWB')}</code><br /><small>${escapeHtml(s.courier_name || '-')}</small></td>
                    <td>${escapeHtml(s.weight_grams)}g · ${escapeHtml(s.length_cm)}x${escapeHtml(s.breadth_cm)}x${escapeHtml(s.height_cm)}cm</td>
                    <td>${escapeHtml(s.shipment_status)}${s.pickup_scheduled_date ? `<br /><small>Pickup: ${escapeHtml(String(s.pickup_scheduled_date).slice(0, 10))}</small>` : ''}</td>
                    <td>
                        ${s.shiprocket_shipment_id ? `<button type="button" class="retro-btn log-gen-doc-btn" data-id="${escapeHtml(s.id)}" data-doc="label" style="padding:2px 6px;font-size:0.7rem;">🏷 Label</button>` : ''}
                        ${s.shiprocket_order_id ? `<button type="button" class="retro-btn log-gen-doc-btn" data-id="${escapeHtml(s.id)}" data-doc="invoice" style="padding:2px 6px;font-size:0.7rem;">🧾 Inv</button>` : ''}
                        ${s.label_url ? `<a href="${escapeHtml(s.label_url)}" target="_blank" rel="noopener noreferrer" style="font-size:0.7rem;margin-left:4px;">PDF</a>` : ''}
                    </td>
                </tr>
            `).join('') || '<tr><td colspan="7">No shipment parcels yet.</td></tr>';

            sBody.querySelectorAll('.log-gen-doc-btn').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    btn.disabled = true;
                    try {
                        await apiClient.post(`/admin/logistics/shipments/${btn.getAttribute('data-id')}/${btn.getAttribute('data-doc')}`, {});
                        showToast('Document generated');
                        refreshLogisticsWorkspaceFromAPI();
                    } catch (e) { showToast(e.message, 'error'); btn.disabled = false; }
                });
            });
        }

        // Render Pickup Batches
        const bEl = document.getElementById('logistics-batches-list');
        if (bEl) {
            const batches = Array.isArray(data.pickup_batches) ? data.pickup_batches : [];
            bEl.innerHTML = batches.map((b) => `
                <div style="padding:6px 8px; border-bottom:1px solid #e2e8f0; display:flex; justify-content:space-between;">
                    <span>Batch #${escapeHtml(b.id)} · ${escapeHtml(b.shipment_count)} shipment(s) · Pickup Date: ${escapeHtml(b.pickup_scheduled_date ? String(b.pickup_scheduled_date).slice(0, 10) : '-')}</span>
                    <span>${escapeHtml(b.batch_status)} ${b.manifest_url ? `· <a href="${escapeHtml(b.manifest_url)}" target="_blank" rel="noopener noreferrer">Manifest PDF ↗</a>` : ''}</span>
                </div>
            `).join('') || '<div>No pickup batches generated yet.</div>';
        }

        // Render Exceptions / NDR / Returns
        const eBody = document.getElementById('logistics-exceptions-tbody');
        if (eBody) {
            const exs = Array.isArray(data.exceptions) ? data.exceptions : [];
            eBody.innerHTML = exs.map((ex) => `
                <tr>
                    <td><strong>${escapeHtml(ex.exception_type)}</strong></td>
                    <td>${escapeHtml(ex.order_number)}<br /><small>${escapeHtml(ex.awb_code || '-')}</small></td>
                    <td style="max-width:260px;white-space:normal;">${escapeHtml(ex.summary)}</td>
                    <td>${escapeHtml(String(ex.status || '').toUpperCase())}</td>
                    <td>
                        ${ex.status === 'open' && ex.awb_code
                            ? `<button type="button" class="retro-btn log-ndr-act-btn" data-awb="${escapeHtml(ex.awb_code)}" data-exid="${escapeHtml(ex.id)}" data-act="re-attempt" style="padding:2px 6px;font-size:0.7rem;">↻ Re-Attempt</button>
                               <button type="button" class="retro-btn log-ndr-act-btn" data-awb="${escapeHtml(ex.awb_code)}" data-exid="${escapeHtml(ex.id)}" data-act="return" style="padding:2px 6px;font-size:0.7rem;">↩ RTO</button>`
                            : escapeHtml(ex.resolution_action || '—')}
                    </td>
                </tr>
            `).join('') || '<tr><td colspan="5">Zero open exceptions / NDR alerts.</td></tr>';

            eBody.querySelectorAll('.log-ndr-act-btn').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    btn.disabled = true;
                    try {
                        await apiClient.post(`/admin/logistics/ndr/${encodeURIComponent(btn.getAttribute('data-awb'))}/action`, {
                            action: btn.getAttribute('data-act'),
                            exception_id: Number(btn.getAttribute('data-exid'))
                        });
                        showToast('NDR action submitted');
                        refreshLogisticsWorkspaceFromAPI();
                    } catch (e) { showToast(e.message, 'error'); btn.disabled = false; }
                });
            });
        }

        // Populate Settings Form & Ledger
        const st = data.settings || {};
        const pSel = document.getElementById('log-set-provider');
        if (pSel && st.primary_provider) pSel.value = st.primary_provider;
        const pLoc = document.getElementById('log-set-pickup-loc');
        if (pLoc) pLoc.value = st.pickup_location_name || 'Primary';
        const pPin = document.getElementById('log-set-pickup-pin');
        if (pPin) pPin.value = st.pickup_pincode || '';
        const pCut = document.getElementById('log-set-cutoff');
        if (pCut) pCut.value = st.pickup_cutoff_ist || '14:00:00';
        const pMode = document.getElementById('log-set-mode');
        if (pMode && st.courier_selection_mode) pMode.value = st.courier_selection_mode;
        const pPref = document.getElementById('log-set-preferred');
        if (pPref) pPref.value = Array.isArray(st.preferred_courier_ids) ? st.preferred_courier_ids.join(', ') : '';
        const pBlk = document.getElementById('log-set-blocked');
        if (pBlk) pBlk.value = Array.isArray(st.blocked_courier_ids) ? st.blocked_courier_ids.join(', ') : '';

        const lBody = document.getElementById('logistics-ledger-tbody');
        if (lBody) {
            const led = Array.isArray(data.financial_ledger) ? data.financial_ledger : [];
            lBody.innerHTML = led.map((l) => `
                <tr>
                    <td>${escapeHtml(l.order_number)}</td>
                    <td>${escapeHtml(l.payment_method)}</td>
                    <td>₹${Math.round((Number(l.customer_shipping_paise) || 0) / 100)} / ₹${Math.round((Number(l.customer_cod_fee_paise) || 0) / 100)}</td>
                    <td>₹${Math.round((Number(l.estimated_freight_paise) || 0) / 100)} / ₹${Math.round((Number(l.estimated_cod_paise) || 0) / 100)}</td>
                    <td>${escapeHtml(l.cod_remittance_status || '-')}</td>
                </tr>
            `).join('') || '<tr><td colspan="5">No financial reconciliation rows recorded yet.</td></tr>';
        }
    } catch (err) {
        console.warn('[refreshLogisticsWorkspaceFromAPI]', err.message);
    }
}

document.querySelectorAll('.logistics-subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-subtab');
        document.querySelectorAll('.logistics-subtab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.logistics-subpanel').forEach((p) => {
            p.style.display = p.id === `logistics-panel-${target}` ? 'block' : 'none';
        });
    });
});

document.getElementById('logistics-refresh-btn')?.addEventListener('click', refreshLogisticsWorkspaceFromAPI);
document.getElementById('logistics-recover-jobs-btn')?.addEventListener('click', async () => {
    try {
        const res = await apiClient.post('/admin/logistics/jobs/recover-expired', {});
        showToast(`Crash recovery complete (${res?.data?.flagged_uncertain || 0} uncertain flagged)`);
        refreshLogisticsWorkspaceFromAPI();
    } catch (e) { showToast(e.message, 'error'); }
});
document.getElementById('logistics-select-all-ships')?.addEventListener('change', (e) => {
    document.querySelectorAll('.log-ship-checkbox').forEach((cb) => { cb.checked = e.target.checked; });
});
document.getElementById('logistics-batch-pickup-btn')?.addEventListener('click', async () => {
    const ids = Array.from(document.querySelectorAll('.log-ship-checkbox:checked')).map((c) => Number(c.value));
    const dateVal = document.getElementById('logistics-batch-pickup-date')?.value || null;
    if (ids.length === 0) return showToast('Select at least one shipment checkbox first.', 'error');
    try {
        await apiClient.post('/admin/logistics/pickup-batches', { shipment_ids: ids, pickup_date: dateVal });
        showToast('Pickup batch & manifest processed');
        refreshLogisticsWorkspaceFromAPI();
    } catch (e) { showToast(e.message, 'error'); }
});
document.getElementById('logistics-create-return-btn')?.addEventListener('click', async () => {
    const orderId = document.getElementById('logistics-ret-order-id')?.value?.trim();
    const custName = document.getElementById('logistics-ret-cust-name')?.value?.trim();
    const pin = document.getElementById('logistics-ret-pin')?.value?.trim();
    const phone = document.getElementById('logistics-ret-phone')?.value?.trim();
    if (!orderId || !custName || !pin || !phone) return showToast('Fill order ID, customer name, PIN, and phone.', 'error');
    try {
        await apiClient.post('/admin/logistics/returns', {
            return_order: { order_id: orderId, pickup_customer_name: custName, pickup_pincode: pin, pickup_phone: phone }
        });
        showToast('Reverse return shipment created');
        refreshLogisticsWorkspaceFromAPI();
    } catch (e) { showToast(e.message, 'error'); }
});
document.getElementById('logistics-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        const parseIds = (str) => String(str || '').split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => n > 0);
        await apiClient.put('/admin/logistics/settings', {
            primary_provider: document.getElementById('log-set-provider')?.value,
            pickup_location_name: document.getElementById('log-set-pickup-loc')?.value?.trim(),
            pickup_pincode: document.getElementById('log-set-pickup-pin')?.value?.trim(),
            pickup_cutoff_ist: document.getElementById('log-set-cutoff')?.value?.trim(),
            courier_selection_mode: document.getElementById('log-set-mode')?.value,
            preferred_courier_ids: parseIds(document.getElementById('log-set-preferred')?.value),
            blocked_courier_ids: parseIds(document.getElementById('log-set-blocked')?.value)
        });
        showToast('Store logistics settings saved cleanly');
        refreshLogisticsWorkspaceFromAPI();
    } catch (err) { showToast(err.message, 'error'); }
});
