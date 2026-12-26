require('./config/env');
const app = require('./app');

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🚀 CHIPAKK Backend API Server listening on port ${PORT}`);
  console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`   Health Check: GET http://localhost:${PORT}/api/health`);
  console.log(`====================================================`);

  try {
    const razorpayService = require('./services/razorpayService');
    const chipakkGateway = razorpayService.describeReadiness(1);
    const marshansGateway = razorpayService.describeReadiness(2);
    if (!chipakkGateway.configured) {
      console.warn(
        `[Startup Warning] Store 1 (CHIPAKK) Razorpay credentials incomplete. Missing: ${chipakkGateway.missing.join(', ')}. Store 2 (THE MARSHANS) is unaffected.`
      );
    }
    if (!marshansGateway.configured) {
      console.warn(
        `[Startup Warning] Store 2 (THE MARSHANS) Razorpay credentials incomplete. Missing: ${marshansGateway.missing.join(', ')}. Store 1 (CHIPAKK) is unaffected.`
      );
    }
  } catch (_) {}

  try {
    const adminPushService = require('./services/adminPushService');
    adminPushService.startRetryWorker();
  } catch (_) {}

  try {
    const whatsappConsentService = require('./services/whatsappConsentService');
    whatsappConsentService.startConsentRetentionWorker();
  } catch (_) {}

  try {
    const fulfillmentService = require('./services/fulfillmentService');
    fulfillmentService.startFulfillmentWorker();
  } catch (_) {}
});

// Graceful Shutdown Handling for Production Deployments
const gracefulShutdown = (signal) => {
  console.log(`\n[Server] Received ${signal}. Shutting down gracefully...`);
  try {
    require('./services/adminPushService').stopRetryWorker();
  } catch (_) {}
  try {
    require('./services/whatsappConsentService').stopConsentRetentionWorker();
  } catch (_) {}
  try {
    require('./services/fulfillmentService').stopFulfillmentWorker();
  } catch (_) {}
  server.close(() => {
    console.log('[Server] HTTP server closed.');
    process.exit(0);
  });

  // Force exit after 10 seconds if connections hang
  setTimeout(() => {
    console.error('[Server] Could not close connections in time, forcing exit.');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
