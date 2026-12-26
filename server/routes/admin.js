const express = require('express');
const fs = require('fs');
const path = require('path');
const { verifyFirebaseToken, requireAdmin, requireAdminSession, requireStore2Admin } = require('../middleware/auth');
const { uploadProductImage, uploadCustomArtwork, uploadDir } = require('../middleware/upload');
const {
  getAdminDashboardHandler,
  getTeamMembersHandler,
  updateTeamMemberStatusHandler,
  createTeamMemberHandler,
  recordAdminLoginHandler,
  recordAdminLogoutHandler,
  getActiveSessionsHandler,
  recordAdminActivityHandler,
  terminateSessionHandler,
  verifyAdminSessionHandler
} = require('../controllers/adminController');
const {
  getCategoriesHandler,
  createCategoryHandler,
  updateCategoryHandler,
  deleteCategoryHandler,
  getAdminExperiencesHandler,
  setCategoryExperienceHandler,
  setCategoryMediaHandler
} = require('../controllers/categoryController');
const {
  getProductsHandler,
  getProductByIdHandler,
  createProductHandler,
  updateProductHandler,
  deleteProductHandler,
  deleteProductImageHandler,
  reactivateProductHandler
} = require('../controllers/productController');
const { getAdminSettingsHandler, updateSettingsHandler } = require('../controllers/settingsController');
const { getTaxProfileHandler, getLegalSupplierHandler, saveLegalSupplierHandler, issueInvoiceHandler, getInvoiceHandler } = require('../controllers/taxController');
const { getAuditLogsHandler } = require('../controllers/auditController');
const {
  getAdminNotificationsHandler,
  markNotificationReadHandler
} = require('../controllers/notificationController');
const {
  getOrdersHandler,
  getOrderByIdHandler,
  updateOrderStatusHandler,
  updateOrderShippingHandler,
  adminShiprocketDispatchHandler,
  adminShiprocketAssignAwbHandler,
  adminShiprocketSchedulePickupHandler,
  adminShiprocketLabelHandler,
  adminShiprocketManifestHandler,
  adminShiprocketTrackHandler,
  adminShiprocketCancelHandler,
  adminShiprocketPickupLocationsHandler,
  adminOrderRefundHandler
} = require('../controllers/orderController');
const {
  getProductionQueueHandler,
  updateProductionStatusHandler
} = require('../controllers/productionController');
const {
  getCustomDesignsByOrderItemHandler,
  uploadCustomDesignHandler,
  verifyCustomDesignHandler,
  downloadCustomDesignFileHandler
} = require('../controllers/customDesignController');
const {
  getCustomersHandler,
  getCustomerByIdHandler
} = require('../controllers/customerController');
const {
  getEventsHandler,
  getEventByIdHandler,
  createEventHandler,
  updateEventHandler,
  deleteEventHandler
} = require('../controllers/eventController');
const {
  getCouponsHandler,
  getCouponByIdHandler,
  createCouponHandler,
  updateCouponHandler,
  deleteCouponHandler
} = require('../controllers/couponController');
const {
  getShippingRulesHandler,
  getShippingRuleByIdHandler,
  createShippingRuleHandler,
  updateShippingRuleHandler,
  deleteShippingRuleHandler,
  calculateShippingFeeHandler,
  getStoreShippingConfigHandler,
  updateStoreShippingConfigHandler
} = require('../controllers/shippingController');
const {
  getLogisticsOverviewHandler,
  getStoreLogisticsSettingsHandler,
  updateStoreLogisticsSettingsHandler,
  getPackagingProfilesHandler,
  approveReadyToShipHandler,
  runFulfillmentJobHandler,
  reconcileFulfillmentJobHandler,
  recoverExpiredJobsHandler,
  createPickupBatchHandler,
  generateShipmentDocumentHandler,
  getNdrShipmentsHandler,
  submitNdrActionHandler,
  createReturnShipmentHandler,
  getWalletSummaryHandler
} = require('../controllers/fulfillmentController');
const {
  getMaterialsHandler,
  getMaterialByIdHandler,
  createMaterialHandler,
  updateMaterialHandler,
  adjustStockHandler,
  deleteMaterialHandler
} = require('../controllers/materialsController');
const {
  getFinishingOptionsHandler,
  getFinishingOptionByIdHandler,
  createFinishingOptionHandler,
  updateFinishingOptionHandler,
  deleteFinishingOptionHandler
} = require('../controllers/finishingController');
const {
  getProductionJobsHandler,
  getProductionJobByIdHandler,
  createProductionJobHandler,
  updateProductionJobStageHandler,
  advanceProductionJobStageHandler
} = require('../controllers/productionJobController');
const {
  getCustomRequestsHandler,
  getCustomRequestByIdHandler,
  createCustomRequestHandler,
  updateCustomRequestStatusHandler,
  setCustomRequestQuoteHandler,
  convertCustomRequestToOrderHandler
} = require('../controllers/customRequestController');
const {
  getReviewsHandler,
  getReviewByIdHandler,
  updateReviewHandler
} = require('../controllers/reviewController');
const {
  getStoreBuilderAdminHandler,
  updateStoreBuilderAdminHandler
} = require('../controllers/storeBuilderController');
const {
  getLadyJusticeProductHandler,
  updateLadyJusticeVariantPricesHandler,
  getAdminCustomForgeOrdersHandler,
  getAdminCustomForgeOrderByIdHandler,
  updateAdminCustomForgeOrderStatusHandler,
  getAdminCustomForgeUnreadCountHandler,
  acknowledgeAdminCustomForgeOrdersHandler
} = require('../controllers/customForgeController');
const {
  getWhatsAppStatusHandler,
  getOrderNotificationHistoryHandler,
  processDueFeedbackHandler,
  adminWhatsAppOptOutHandler,
  adminWhatsAppQaTestSendHandler,
  adminWhatsAppQaLogsHandler
} = require('../controllers/whatsappController');
const chipakkMaterialController = require('../controllers/chipakkMaterialController');
const {
  getMarshansOrdersHandler,
  getMarshansOrderByIdHandler,
  acknowledgeMarshansOrdersHandler,
  registerDeviceTokenHandler,
  unregisterDeviceTokenHandler,
  getDeviceStatusHandler,
  getPushReadinessHandler
} = require('../controllers/marshansAdminController');

const router = express.Router();

// Allow beacon logout without blocking on token expiration
router.post('/auth/logout-event', recordAdminLogoutHandler);

// Apply Authentication and Admin Authorization Middleware to all protected admin routes
router.use(verifyFirebaseToken);
router.use(requireAdmin);
router.use(requireAdminSession);

// Admin Session Verification
router.get('/auth/verify', verifyAdminSessionHandler);

// Admin Auth Audit Events
router.post('/auth/login-event', recordAdminLoginHandler);

// Admin Dashboard Overview
router.get('/dashboard', getAdminDashboardHandler);

// Admin Notifications
router.get('/notifications', getAdminNotificationsHandler);
router.post('/notifications/mark-read', markNotificationReadHandler);

// Audit Logs Retrieval
router.get('/audit-logs', getAuditLogsHandler);

// Active Admin Sessions & Live Activity
router.get('/active-sessions', getActiveSessionsHandler);
router.post('/auth/activity', recordAdminActivityHandler);
router.post('/active-sessions/:id/terminate', terminateSessionHandler);

// Customer Reviews Management & Moderation
router.get('/reviews', getReviewsHandler);
router.get('/reviews/:id', getReviewByIdHandler);
router.put('/reviews/:id', updateReviewHandler);
router.patch('/reviews/:id/status', updateReviewHandler);

// Consolidated Store Shipping Management
router.get('/shipping/config', getStoreShippingConfigHandler);
router.put('/shipping/config', updateStoreShippingConfigHandler);
router.get('/logistics/overview', getLogisticsOverviewHandler);
router.get('/logistics/settings', getStoreLogisticsSettingsHandler);
router.put('/logistics/settings', updateStoreLogisticsSettingsHandler);
router.get('/logistics/packaging-profiles', getPackagingProfilesHandler);
router.post('/logistics/ready-to-ship', approveReadyToShipHandler);
router.post('/logistics/jobs/recover-expired', recoverExpiredJobsHandler);
router.post('/logistics/jobs/:jobId/run', runFulfillmentJobHandler);
router.post('/logistics/jobs/:jobId/reconcile', reconcileFulfillmentJobHandler);
router.post('/logistics/pickup-batches', createPickupBatchHandler);
router.post('/logistics/shipments/:id/:docType(label|invoice)', generateShipmentDocumentHandler);
router.get('/logistics/ndr', getNdrShipmentsHandler);
router.post('/logistics/ndr/:awb/action', submitNdrActionHandler);
router.post('/logistics/returns', createReturnShipmentHandler);
router.get('/logistics/wallet', getWalletSummaryHandler);
router.get('/shipping-rules', getShippingRulesHandler);
router.get('/shipping-rules/:id', getShippingRuleByIdHandler);
router.post('/shipping-rules', createShippingRuleHandler);
router.put('/shipping-rules/:id', updateShippingRuleHandler);
router.delete('/shipping-rules/:id', deleteShippingRuleHandler);
router.post('/shipping-rules/calculate', calculateShippingFeeHandler);

// Flexible Materials Management (THE MARSHANS)
router.get('/materials', getMaterialsHandler);
router.get('/materials/:id', getMaterialByIdHandler);
router.post('/materials', createMaterialHandler);
router.put('/materials/:id', updateMaterialHandler);
router.patch('/materials/:id/stock', adjustStockHandler);
router.delete('/materials/:id', deleteMaterialHandler);

// Finishing Options Management (THE MARSHANS)
router.get('/finishing-options', getFinishingOptionsHandler);
router.get('/finishing-options/:id', getFinishingOptionByIdHandler);
router.post('/finishing-options', createFinishingOptionHandler);
router.put('/finishing-options/:id', updateFinishingOptionHandler);
router.delete('/finishing-options/:id', deleteFinishingOptionHandler);

// Production Jobs V1 7-Stage Workflow (THE MARSHANS)
router.get('/production-jobs', getProductionJobsHandler);
router.get('/production-jobs/:id', getProductionJobByIdHandler);
router.post('/production-jobs', createProductionJobHandler);
router.put('/production-jobs/:id/stage', updateProductionJobStageHandler);
router.patch('/production-jobs/:id/stage', updateProductionJobStageHandler);
router.post('/production-jobs/:id/advance', advanceProductionJobStageHandler);

// Custom 3D Requests 5-Stage Workflow (THE MARSHANS)
router.get('/custom-requests', getCustomRequestsHandler);
router.get('/custom-requests/:id', getCustomRequestByIdHandler);
router.post('/custom-requests', createCustomRequestHandler);
router.put('/custom-requests/:id/status', updateCustomRequestStatusHandler);
router.patch('/custom-requests/:id/status', updateCustomRequestStatusHandler);
router.put('/custom-requests/:id/quote', setCustomRequestQuoteHandler);
router.post('/custom-requests/:id/convert-to-order', convertCustomRequestToOrderHandler);

// Promotional Events & Sales Management
router.get('/events', getEventsHandler);
router.get('/events/:id', getEventByIdHandler);
router.post('/events', createEventHandler);
router.put('/events/:id', updateEventHandler);
router.delete('/events/:id', deleteEventHandler);

// Coupons & Promotional Code Management
router.get('/coupons', getCouponsHandler);
router.get('/coupons/:id', getCouponByIdHandler);
router.post('/coupons', createCouponHandler);
router.put('/coupons/:id', updateCouponHandler);
router.delete('/coupons/:id', deleteCouponHandler);

// Customer Management & Derived Loyalty Metrics
router.get('/customers', getCustomersHandler);
router.get('/customers/:id', getCustomerByIdHandler);

// POD Production Queue Management
router.get('/production/queue', getProductionQueueHandler);
router.get('/production-queue', getProductionQueueHandler);
router.put('/production/queue/items/:itemId/status', updateProductionStatusHandler);
router.patch('/production/queue/items/:itemId/status', updateProductionStatusHandler);
router.patch('/production-queue/items/:itemId/status', updateProductionStatusHandler);

// Custom Print Artwork Management
router.get('/custom-designs/items/:orderItemId', getCustomDesignsByOrderItemHandler);
router.post('/custom-designs/items/:orderItemId', uploadCustomArtwork.single('file'), uploadCustomDesignHandler);
router.put('/custom-designs/:designId/verify', verifyCustomDesignHandler);
router.patch('/custom-designs/:designId/verify', verifyCustomDesignHandler);
router.get('/custom-designs/file/:filename', downloadCustomDesignFileHandler);

// Order & Shipping Tracking Management
router.get('/orders', getOrdersHandler);
router.get('/orders/:id', getOrderByIdHandler);
router.put('/orders/:id/status', updateOrderStatusHandler);
router.patch('/orders/:id/status', updateOrderStatusHandler);
router.put('/orders/:id/shipping', updateOrderShippingHandler);
router.post('/orders/:id/ship', updateOrderShippingHandler);
router.post('/orders/:id/shiprocket-dispatch', adminShiprocketDispatchHandler);
router.post('/orders/:id/shiprocket-awb', adminShiprocketAssignAwbHandler);
router.post('/orders/:id/shiprocket-pickup', adminShiprocketSchedulePickupHandler);
router.post('/orders/:id/shiprocket-label', adminShiprocketLabelHandler);
router.post('/orders/:id/shiprocket-manifest', adminShiprocketManifestHandler);
router.post('/orders/:id/shiprocket-track', adminShiprocketTrackHandler);
router.post('/orders/:id/shiprocket-cancel', adminShiprocketCancelHandler);
router.post('/orders/:id/refund', adminOrderRefundHandler);
router.get('/shiprocket/pickup-locations', adminShiprocketPickupLocationsHandler);

// Custom Forge Orders Management & Notifications (Store 2: THE MARSHANS)
router.get('/custom-forge/product', getLadyJusticeProductHandler);
router.put('/custom-forge/product/variants', updateLadyJusticeVariantPricesHandler);
router.get('/custom-forge/orders', getAdminCustomForgeOrdersHandler);
router.get('/custom-forge/orders/unread-count', getAdminCustomForgeUnreadCountHandler);
router.post('/custom-forge/orders/acknowledge', acknowledgeAdminCustomForgeOrdersHandler);
router.get('/custom-forge/orders/:id', getAdminCustomForgeOrderByIdHandler);
router.patch('/custom-forge/orders/:id/status', updateAdminCustomForgeOrderStatusHandler);
router.put('/custom-forge/orders/:id/status', updateAdminCustomForgeOrderStatusHandler);
router.post('/custom-forge/orders/:id/shiprocket-dispatch', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminShiprocketDispatchHandler(req, res, next); });
router.post('/custom-forge/orders/:id/shiprocket-awb', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminShiprocketAssignAwbHandler(req, res, next); });
router.post('/custom-forge/orders/:id/shiprocket-pickup', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminShiprocketSchedulePickupHandler(req, res, next); });
router.post('/custom-forge/orders/:id/shiprocket-label', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminShiprocketLabelHandler(req, res, next); });
router.post('/custom-forge/orders/:id/shiprocket-manifest', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminShiprocketManifestHandler(req, res, next); });
router.post('/custom-forge/orders/:id/shiprocket-track', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminShiprocketTrackHandler(req, res, next); });
router.post('/custom-forge/orders/:id/shiprocket-cancel', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminShiprocketCancelHandler(req, res, next); });
router.post('/custom-forge/orders/:id/refund', (req, res, next) => { req.body = { ...(req.body || {}), is_custom_forge: true }; return adminOrderRefundHandler(req, res, next); });

// Generic Admin File Upload (Hostinger Storage)
router.post('/upload', (req, res, next) => {
  uploadProductImage.fields([{ name: 'file', maxCount: 1 }, { name: 'image', maxCount: 1 }])(req, res, (err) => {
    if (err) return next(err);
    const uploadedFile = (req.files && req.files.file && req.files.file[0]) || (req.files && req.files.image && req.files.image[0]);
    if (!uploadedFile) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }
    const fileUrl = `/uploads/${uploadedFile.filename}`;
    const fileExistsImmediately = fs.existsSync(uploadedFile.path);
    const checkedGetPath = path.join(uploadDir, uploadedFile.filename);

    console.log('[Upload Diagnostic] Upload completed:', {
      effective_process_env_UPLOADS_DIR: process.env.UPLOADS_DIR || null,
      resolved_uploadDir: uploadDir,
      req_file_path: uploadedFile.path,
      req_file_destination: uploadedFile.destination,
      req_file_filename: uploadedFile.filename,
      fs_existsSync_immediately: fileExistsImmediately,
      final_db_image_url: fileUrl,
      exact_filesystem_path_checked_by_GET: checkedGetPath,
      size: uploadedFile.size
    });

    return res.status(200).json({
      success: true,
      data: {
        filename: uploadedFile.filename,
        url: fileUrl,
        size: uploadedFile.size,
        mimetype: uploadedFile.mimetype,
        diagnostic: {
          effective_process_env_UPLOADS_DIR: process.env.UPLOADS_DIR || null,
          resolved_uploadDir: uploadDir,
          req_file_path: uploadedFile.path,
          req_file_destination: uploadedFile.destination,
          req_file_filename: uploadedFile.filename,
          fs_existsSync_immediately: fileExistsImmediately,
          final_db_image_url: fileUrl,
          exact_filesystem_path_checked_by_GET: checkedGetPath
        }
      },
      message: 'File uploaded successfully'
    });
  });
});

// Team Members Management
router.get('/team', getTeamMembersHandler);
router.post('/team', createTeamMemberHandler);
router.put('/team/:id/status', updateTeamMemberStatusHandler);
router.patch('/team/:id/status', updateTeamMemberStatusHandler);

// Category Management CRUD
router.get('/categories', getCategoriesHandler);
router.get('/experiences', getAdminExperiencesHandler);
router.post('/categories', uploadProductImage.single('image'), createCategoryHandler);
router.put('/categories/:id', uploadProductImage.single('image'), updateCategoryHandler);
router.delete('/categories/:id', deleteCategoryHandler);
router.post('/categories/:id/experience', setCategoryExperienceHandler);
router.put('/categories/:id/experience', setCategoryExperienceHandler);
router.post('/categories/:id/media', uploadProductImage.single('image'), setCategoryMediaHandler);

// Product Management CRUD
router.get('/products', getProductsHandler);
router.get('/products/:id', getProductByIdHandler);
router.post('/products', uploadProductImage.single('image'), createProductHandler);
router.put('/products/:id', uploadProductImage.single('image'), updateProductHandler);
router.delete('/products/:id', deleteProductHandler);
router.post('/products/:id/reactivate', reactivateProductHandler);
router.put('/products/:id/reactivate', reactivateProductHandler);
router.delete('/products/:productId/images/:imageId', deleteProductImageHandler);

// GST: shared legal supplier, resolved tax profile, invoices
router.get('/tax-profile', getTaxProfileHandler);
router.get('/legal-supplier', getLegalSupplierHandler);
router.put('/legal-supplier', saveLegalSupplierHandler);
router.post('/orders/:id/invoice', issueInvoiceHandler);
router.get('/orders/:id/invoice', getInvoiceHandler);

// Site Settings Management
router.get('/settings', getAdminSettingsHandler);
router.put('/settings', updateSettingsHandler);

// Store Builder Management (Multi-Store Scoped)
router.get('/store-builder', getStoreBuilderAdminHandler);
router.put('/store-builder', updateStoreBuilderAdminHandler);

// CHIPAKK Production-Material Inventory System & Stock Movements (Store 1 Only)
router.get('/production-inventory/materials', chipakkMaterialController.getMaterialsHandler);
router.get('/production-inventory/materials/:id', chipakkMaterialController.getMaterialByIdHandler);
router.post('/production-inventory/materials', chipakkMaterialController.createMaterialHandler);
router.put('/production-inventory/materials/:id', chipakkMaterialController.updateMaterialHandler);
router.delete('/production-inventory/materials/:id', chipakkMaterialController.deleteMaterialHandler);

router.post('/production-inventory/movements', chipakkMaterialController.recordStockMovementHandler);
router.get('/production-inventory/movements', chipakkMaterialController.getStockMovementsHandler);
router.get('/production-inventory/low-stock', chipakkMaterialController.getLowStockAlertsHandler);
router.get('/production-inventory/types', chipakkMaterialController.getMaterialTypesHandler);

// WhatsApp Cloud API Integration Diagnostic, Opt-Out & Internal QA (Store 2 Actions Pinned)
router.get('/whatsapp/status', getWhatsAppStatusHandler);
router.get('/orders/:id/notifications', getOrderNotificationHistoryHandler);
router.post('/whatsapp/process-due-feedback', processDueFeedbackHandler);
router.post('/whatsapp/opt-out', requireStore2Admin, adminWhatsAppOptOutHandler);
router.post('/whatsapp/test-send', requireStore2Admin, adminWhatsAppQaTestSendHandler);
router.get('/whatsapp/qa-logs', requireStore2Admin, adminWhatsAppQaLogsHandler);

// THE MARSHANS (Store ID 2 ONLY) Mobile Admin Orders & FCM Push Device Routes
// Strictly pinned server-side to Store 2 via requireStore2Admin (never trusts X-Store-ID alone)
router.get('/marshans/orders', requireStore2Admin, getMarshansOrdersHandler);
router.post('/marshans/orders/acknowledge', requireStore2Admin, acknowledgeMarshansOrdersHandler);
router.get('/marshans/orders/:feedId', requireStore2Admin, getMarshansOrderByIdHandler);
router.post('/marshans/devices/register', requireStore2Admin, registerDeviceTokenHandler);
router.post('/marshans/devices/unregister', requireStore2Admin, unregisterDeviceTokenHandler);
router.get('/marshans/devices/status', requireStore2Admin, getDeviceStatusHandler);
router.get('/marshans/push/readiness', requireStore2Admin, getPushReadinessHandler);

module.exports = router;
