-- =============================================================================
-- CHIPAKK & THE MARSHANS Unified Multi-Store Platform
-- Migration 025: Explicit WhatsApp Customer Consent, Opt-Out & Internal QA Ledger
-- Store Scope: Store ID 2 (THE MARSHANS) ONLY. Store 1 (CHIPAKK) unaffected.
-- Database: u781826529_chipakk
-- Engine: MySQL 8.0+ / MariaDB 10.5+
--
-- ARCHITECTURAL & PRIVACY GUARANTEES:
--   1. Purely Additive & Idempotent DDL (INFORMATION_SCHEMA guards + IF NOT EXISTS).
--   2. Historical Orders Safe: New consent columns on orders, custom_forge_orders,
--      and magic_checkout_sessions default strictly to NULL. Existing orders MUST
--      NEVER be auto-opted in; NULL/0/false blocks WhatsApp sending cleanly.
--   3. Separate Scopes: Transactional order updates (`whatsapp_opt_in`) and post-
--      delivery feedback (`whatsapp_feedback_opt_in`) are stored separately.
--   4. Phone-Bound Consent: Stores normalized E.164 (91XXXXXXXXXX) phone bound
--      at consent time so Magic Checkout or edited phones cannot inherit consent.
--   5. Data Minimization & Retention: Consent ledger omits raw email, street
--      address, raw IP, and raw User-Agent; includes `retention_expires_at`.
--   6. Dedicated QA Ledger: Internal allowlisted QA test sends write to
--      `whatsapp_qa_test_logs` (never negative/fake IDs in `whatsapp_notification_logs`).
-- =============================================================================

USE `u781826529_chipakk`;

SET @OLD_FOREIGN_KEY_CHECKS = @@FOREIGN_KEY_CHECKS;
SET FOREIGN_KEY_CHECKS = 0;

-- -----------------------------------------------------------------------------
-- 1. ORDERS: Nullable Consent Snapshot Columns (Historical rows remain NULL)
-- -----------------------------------------------------------------------------
SET @exist_ord_wa_opt := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'whatsapp_opt_in'
);
SET @sql_ord_wa_opt := IF(@exist_ord_wa_opt = 0,
  'ALTER TABLE `orders`
     ADD COLUMN `whatsapp_opt_in` TINYINT(1) DEFAULT NULL COMMENT ''Explicit Store 2 transactional WhatsApp opt-in (NULL = not recorded)'',
     ADD COLUMN `whatsapp_feedback_opt_in` TINYINT(1) DEFAULT NULL COMMENT ''Separate explicit Store 2 post-delivery feedback opt-in'',
     ADD COLUMN `whatsapp_consent_phone` VARCHAR(20) DEFAULT NULL COMMENT ''Normalized 91XXXXXXXXXX recipient phone bound at consent time'',
     ADD COLUMN `whatsapp_consent_at` DATETIME DEFAULT NULL COMMENT ''Server-generated UTC/DB timestamp when consent choice was recorded'',
     ADD COLUMN `whatsapp_consent_source` VARCHAR(64) DEFAULT NULL COMMENT ''Authoritative capture source (e.g. store2_direct_prepaid, store2_magic_checkout)'',
     ADD COLUMN `whatsapp_consent_version` VARCHAR(64) DEFAULT NULL COMMENT ''Server-validated consent wording version identifier'';',
  'SELECT "orders whatsapp consent columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_ord_wa_opt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 2. CUSTOM_FORGE_ORDERS: Nullable Consent Snapshot Columns
-- -----------------------------------------------------------------------------
SET @exist_cf_wa_opt := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders' AND COLUMN_NAME = 'whatsapp_opt_in'
);
SET @sql_cf_wa_opt := IF(@exist_cf_wa_opt = 0,
  'ALTER TABLE `custom_forge_orders`
     ADD COLUMN `whatsapp_opt_in` TINYINT(1) DEFAULT NULL COMMENT ''Explicit Store 2 transactional WhatsApp opt-in (NULL = not recorded)'',
     ADD COLUMN `whatsapp_feedback_opt_in` TINYINT(1) DEFAULT NULL COMMENT ''Separate explicit Store 2 post-delivery feedback opt-in'',
     ADD COLUMN `whatsapp_consent_phone` VARCHAR(20) DEFAULT NULL COMMENT ''Normalized 91XXXXXXXXXX recipient phone bound at consent time'',
     ADD COLUMN `whatsapp_consent_at` DATETIME DEFAULT NULL COMMENT ''Server-generated UTC/DB timestamp when consent choice was recorded'',
     ADD COLUMN `whatsapp_consent_source` VARCHAR(64) DEFAULT NULL COMMENT ''Authoritative capture source'',
     ADD COLUMN `whatsapp_consent_version` VARCHAR(64) DEFAULT NULL COMMENT ''Server-validated consent wording version identifier'';',
  'SELECT "custom_forge_orders whatsapp consent columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_cf_wa_opt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 3. MAGIC_CHECKOUT_SESSIONS: Authoritative Server-Side Pre-Modal Consent State
--    (Razorpay order notes are NEVER trusted as authoritative consent evidence)
-- -----------------------------------------------------------------------------
SET @exist_mcs_wa_opt := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'magic_checkout_sessions' AND COLUMN_NAME = 'whatsapp_opt_in'
);
SET @sql_mcs_wa_opt := IF(@exist_mcs_wa_opt = 0,
  'ALTER TABLE `magic_checkout_sessions`
     ADD COLUMN `whatsapp_opt_in` TINYINT(1) DEFAULT NULL,
     ADD COLUMN `whatsapp_feedback_opt_in` TINYINT(1) DEFAULT NULL,
     ADD COLUMN `whatsapp_consent_phone` VARCHAR(20) DEFAULT NULL,
     ADD COLUMN `whatsapp_consent_at` DATETIME DEFAULT NULL,
     ADD COLUMN `whatsapp_consent_source` VARCHAR(64) DEFAULT NULL,
     ADD COLUMN `whatsapp_consent_version` VARCHAR(64) DEFAULT NULL;',
  'SELECT "magic_checkout_sessions whatsapp consent columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_mcs_wa_opt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 4. WHATSAPP_CONSENT_EVENTS: Immutable Audit Ledger (Minimal Personal Data)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `whatsapp_consent_events` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` INT NOT NULL DEFAULT 2 COMMENT 'Store ID: strictly 2 (THE MARSHANS)',
  `phone_normalized` VARCHAR(20) NOT NULL COMMENT 'Normalized 91XXXXXXXXXX phone bound to consent/opt-out',
  `customer_id` BIGINT DEFAULT NULL COMMENT 'Optional users(id) reference for authenticated users',
  `order_id` BIGINT DEFAULT NULL COMMENT 'Optional orders(id) or custom_forge_orders(id)',
  `is_custom_forge` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '0 = Retail, 1 = Custom Forge',
  `magic_session_token` VARCHAR(64) DEFAULT NULL COMMENT 'Associated magic_checkout_sessions token if applicable',
  `scope` ENUM('order_updates', 'feedback', 'all') NOT NULL DEFAULT 'order_updates',
  `consent_status` ENUM('granted', 'denied', 'withdrawn') NOT NULL,
  `consent_source` VARCHAR(64) NOT NULL COMMENT 'Server-validated source identifier',
  `wording_version` VARCHAR(64) DEFAULT NULL COMMENT 'Server-validated consent wording ID',
  `wording_sha256` CHAR(64) DEFAULT NULL COMMENT 'SHA-256 hash of exact consent wording shown at capture',
  `inbound_message_id` VARCHAR(100) DEFAULT NULL COMMENT 'Meta wamid for deduplicating inbound STOP/UNSUBSCRIBE webhooks',
  `retention_expires_at` DATETIME DEFAULT NULL COMMENT 'Scheduled data-retention expiry for periodic anonymization/deletion',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_wce_inbound_msg` (`inbound_message_id`),
  KEY `idx_wce_store_phone_time` (`store_id`, `phone_normalized`, `created_at`),
  KEY `idx_wce_order` (`store_id`, `order_id`, `is_custom_forge`),
  KEY `idx_wce_customer` (`customer_id`),
  KEY `idx_wce_retention` (`retention_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 5. WHATSAPP_PHONE_PREFERENCES: Authoritative Per-Phone Opt-Out Guard
--    Guards concurrent sends & delayed webhook replays via last_event_timestamp.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `whatsapp_phone_preferences` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` INT NOT NULL DEFAULT 2 COMMENT 'Store ID: strictly 2 (THE MARSHANS)',
  `phone_normalized` VARCHAR(20) NOT NULL COMMENT 'Normalized 91XXXXXXXXXX recipient phone',
  `opted_out` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = customer withdrew consent via STOP / profile / admin',
  `opted_out_at` DATETIME DEFAULT NULL COMMENT 'Effective server/Meta timestamp of latest opt-out',
  `opt_out_source` VARCHAR(64) DEFAULT NULL COMMENT 'Source of latest opt-out or preference change',
  `last_event_timestamp` DATETIME DEFAULT NULL COMMENT 'Monotonic timestamp preventing delayed STOP webhooks overwriting newer opt-in',
  `last_consent_event_id` BIGINT DEFAULT NULL COMMENT 'Latest whatsapp_consent_events(id)',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_wpp_store_phone` (`store_id`, `phone_normalized`),
  KEY `idx_wpp_opted_out` (`store_id`, `opted_out`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 6. WHATSAPP_QA_TEST_LOGS: Dedicated Table for Internal Allowlisted QA Sends
--    Isolated from `whatsapp_notification_logs` so real orders are never polluted.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `whatsapp_qa_test_logs` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` INT NOT NULL DEFAULT 2,
  `actor_uid` VARCHAR(128) DEFAULT NULL,
  `actor_email` VARCHAR(255) DEFAULT NULL,
  `test_reference` VARCHAR(100) NOT NULL COMMENT 'Synthetic QA reference e.g. MRSH-QA-TEST-...',
  `event_type` VARCHAR(50) NOT NULL,
  `recipient_phone` VARCHAR(20) NOT NULL COMMENT 'Allowlisted internal QA recipient (91XXXXXXXXXX)',
  `template_name` VARCHAR(100) NOT NULL,
  `template_language` VARCHAR(20) NOT NULL DEFAULT 'en',
  `graph_api_version` VARCHAR(16) DEFAULT NULL,
  `payload` JSON DEFAULT NULL COMMENT 'Synthetic payload sent to Meta Cloud API (no customer PII)',
  `meta_message_id` VARCHAR(100) DEFAULT NULL COMMENT 'wamid returned by Meta Cloud API',
  `status` VARCHAR(50) NOT NULL DEFAULT 'queued',
  `error_message` TEXT DEFAULT NULL,
  `sent_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_qa_test_ref` (`test_reference`),
  KEY `idx_qa_wamid` (`meta_message_id`),
  KEY `idx_qa_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = @OLD_FOREIGN_KEY_CHECKS;

-- =============================================================================
-- RETENTION & DELETION POLICY (Data Minimization Compliance):
--   - `whatsapp_consent_events` records store `retention_expires_at` (default 3 years).
--   - Scheduled cleanup purges/anonymizes expired ledger rows after statutory retention:
--     DELETE FROM `whatsapp_consent_events` WHERE `retention_expires_at` IS NOT NULL AND `retention_expires_at` < NOW() LIMIT 1000;
--   - Opt-out preferences in `whatsapp_phone_preferences` (`opted_out = 1`) are retained
--     as suppression entries unless a customer executes full account erasure.
--
-- REVERSIBLE ROLLBACK INSTRUCTIONS (IF EVER NEEDED):
--   DROP TABLE IF EXISTS `whatsapp_qa_test_logs`;
--   DROP TABLE IF EXISTS `whatsapp_phone_preferences`;
--   DROP TABLE IF EXISTS `whatsapp_consent_events`;
--   ALTER TABLE `magic_checkout_sessions`
--     DROP COLUMN `whatsapp_consent_version`, DROP COLUMN `whatsapp_consent_source`,
--     DROP COLUMN `whatsapp_consent_at`, DROP COLUMN `whatsapp_consent_phone`,
--     DROP COLUMN `whatsapp_feedback_opt_in`, DROP COLUMN `whatsapp_opt_in`;
--   ALTER TABLE `custom_forge_orders`
--     DROP COLUMN `whatsapp_consent_version`, DROP COLUMN `whatsapp_consent_source`,
--     DROP COLUMN `whatsapp_consent_at`, DROP COLUMN `whatsapp_consent_phone`,
--     DROP COLUMN `whatsapp_feedback_opt_in`, DROP COLUMN `whatsapp_opt_in`;
--   ALTER TABLE `orders`
--     DROP COLUMN `whatsapp_consent_version`, DROP COLUMN `whatsapp_consent_source`,
--     DROP COLUMN `whatsapp_consent_at`, DROP COLUMN `whatsapp_consent_phone`,
--     DROP COLUMN `whatsapp_feedback_opt_in`, DROP COLUMN `whatsapp_opt_in`;
-- =============================================================================
