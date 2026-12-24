-- =============================================================================
-- CHIPAKK & THE MARSHANS Unified Multi-Store Platform
-- Migration 026: Durable Cross-Worker WhatsApp Claim Locks & Webhook Correlation
-- Store Scope: Store ID 2 (THE MARSHANS) / Shared notification tables
-- Database: u781826529_chipakk
-- Engine: MySQL 8.0+ / MariaDB 10.5+ (Verified for MariaDB 12.3.4)
--
-- PURPOSE:
--   Eliminates cross-worker race conditions, timeout/crash duplicate resends,
--   and orphaned ambiguous Meta acceptances by adding:
--     1. `claim_token`      : Unique per-attempt ownership token checked on update
--     2. `correlation_id`   : Outbound `biz_opaque_callback_data` echoed in Meta
--                             status webhooks for recovering ambiguous sends
--     3. `lease_expires_at` : Pre-send worker claim expiry timestamp
--
-- SAFETY GUARANTEES:
--   - Purely additive and 100% idempotent (`INFORMATION_SCHEMA` guards).
--   - Preserves all existing notification & QA rows and historical orders.
-- =============================================================================

USE `u781826529_chipakk`;

-- -----------------------------------------------------------------------------
-- 1. WHATSAPP_NOTIFICATION_LOGS: Claim Ownership, Lease & Webhook Correlation
-- -----------------------------------------------------------------------------
SET @exist_wnl_claim := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' AND COLUMN_NAME = 'claim_token'
);
SET @sql_wnl_claim := IF(@exist_wnl_claim = 0,
  'ALTER TABLE `whatsapp_notification_logs`
     ADD COLUMN `claim_token` VARCHAR(64) DEFAULT NULL COMMENT ''Unique per-attempt worker claim UUID protecting Meta API call ownership'' AFTER `attempts`,
     ADD COLUMN `correlation_id` VARCHAR(128) DEFAULT NULL COMMENT ''Outbound biz_opaque_callback_data echoed by Meta webhooks'' AFTER `claim_token`,
     ADD COLUMN `lease_expires_at` DATETIME DEFAULT NULL COMMENT ''Pre-send worker lease expiry timestamp'' AFTER `correlation_id`;',
  'SELECT "whatsapp_notification_logs claim columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_wnl_claim; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_wnl_idx_corr := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' AND INDEX_NAME = 'uq_wnl_correlation_id'
);
SET @sql_wnl_idx_corr := IF(@exist_wnl_idx_corr = 0,
  'ALTER TABLE `whatsapp_notification_logs` ADD UNIQUE KEY `uq_wnl_correlation_id` (`correlation_id`);',
  'SELECT "uq_wnl_correlation_id already exists" AS msg;'
);
PREPARE stmt FROM @sql_wnl_idx_corr; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_wnl_idx_claim := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' AND INDEX_NAME = 'idx_wnl_claim_token'
);
SET @sql_wnl_idx_claim := IF(@exist_wnl_idx_claim = 0,
  'ALTER TABLE `whatsapp_notification_logs` ADD KEY `idx_wnl_claim_token` (`claim_token`), ADD KEY `idx_wnl_status_lease` (`status`, `lease_expires_at`);',
  'SELECT "idx_wnl_claim_token already exists" AS msg;'
);
PREPARE stmt FROM @sql_wnl_idx_claim; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 2. WHATSAPP_QA_TEST_LOGS: Equivalent Claim Ownership & Webhook Correlation
-- -----------------------------------------------------------------------------
SET @exist_qa_claim := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_qa_test_logs' AND COLUMN_NAME = 'claim_token'
);
SET @sql_qa_claim := IF(@exist_qa_claim = 0,
  'ALTER TABLE `whatsapp_qa_test_logs`
     ADD COLUMN `claim_token` VARCHAR(64) DEFAULT NULL COMMENT ''Unique per-attempt worker claim UUID'' AFTER `status`,
     ADD COLUMN `correlation_id` VARCHAR(128) DEFAULT NULL COMMENT ''Outbound biz_opaque_callback_data echoed by Meta webhooks'' AFTER `claim_token`,
     ADD COLUMN `lease_expires_at` DATETIME DEFAULT NULL COMMENT ''Pre-send worker lease expiry timestamp'' AFTER `correlation_id`;',
  'SELECT "whatsapp_qa_test_logs claim columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_qa_claim; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_qa_idx_corr := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_qa_test_logs' AND INDEX_NAME = 'uq_qa_correlation_id'
);
SET @sql_qa_idx_corr := IF(@exist_qa_idx_corr = 0,
  'ALTER TABLE `whatsapp_qa_test_logs` ADD UNIQUE KEY `uq_qa_correlation_id` (`correlation_id`), ADD KEY `idx_qa_claim_token` (`claim_token`);',
  'SELECT "uq_qa_correlation_id already exists" AS msg;'
);
PREPARE stmt FROM @sql_qa_idx_corr; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- =============================================================================
-- REVERSIBLE ROLLBACK INSTRUCTIONS (IF EVER NEEDED):
--   ALTER TABLE `whatsapp_qa_test_logs`
--     DROP INDEX `uq_qa_correlation_id`,
--     DROP INDEX `idx_qa_claim_token`,
--     DROP COLUMN `lease_expires_at`,
--     DROP COLUMN `correlation_id`,
--     DROP COLUMN `claim_token`;
--   ALTER TABLE `whatsapp_notification_logs`
--     DROP INDEX `uq_wnl_correlation_id`,
--     DROP INDEX `idx_wnl_claim_token`,
--     DROP INDEX `idx_wnl_status_lease`,
--     DROP COLUMN `lease_expires_at`,
--     DROP COLUMN `correlation_id`,
--     DROP COLUMN `claim_token`;
-- =============================================================================
