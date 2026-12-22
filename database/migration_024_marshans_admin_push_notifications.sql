-- =============================================================================
-- Migration 024: THE MARSHANS (Store ID 2) Admin Push Notifications (FCM)
-- Target Engine: MySQL 8.0+ / MariaDB 10.5+
-- Scope: Store ID 2 (THE MARSHANS) ONLY — does NOT alter Store 1 (CHIPAKK)
-- Safety: Strictly additive (CREATE TABLE IF NOT EXISTS). Safe to re-run.
-- DO NOT EXECUTE AUTOMATICALLY ON PRODUCTION WITHOUT REVIEW.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. ADMIN DEVICE TOKENS (Store 2 FCM Registrations)
-- Stores Android/mobile FCM registration tokens linked to verified admins.
-- Uses SHA-256 token_hash for unique indexing and safe logging/diagnostics.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `admin_device_tokens` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `admin_id` BIGINT NOT NULL,
  `store_id` BIGINT NOT NULL DEFAULT 2,
  `token_hash` CHAR(64) NOT NULL,
  `fcm_token` VARCHAR(512) NOT NULL,
  `platform` ENUM('android', 'ios', 'web') NOT NULL DEFAULT 'android',
  `device_label` VARCHAR(120) DEFAULT NULL,
  `app_version` VARCHAR(40) DEFAULT NULL,
  `channel_id` VARCHAR(80) NOT NULL DEFAULT 'marshans_orders_buzzer',
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `failure_count` INT NOT NULL DEFAULT 0,
  `last_error_code` VARCHAR(120) DEFAULT NULL,
  `last_seen_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `invalidated_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_admin_device_token_hash` (`token_hash`),
  KEY `idx_admin_device_store_enabled` (`store_id`, `enabled`),
  KEY `idx_admin_device_admin_store` (`admin_id`, `store_id`),
  CONSTRAINT `fk_admin_device_tokens_admin`
    FOREIGN KEY (`admin_id`) REFERENCES `admins` (`id`)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 2. ADMIN ORDER PUSH EVENTS (Durable Order-Level Idempotency Ledger)
-- Guarantees each eligible Store 2 order creates at most ONE push event
-- across duplicate webhooks, payment retries, or concurrent verify + webhook.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `admin_order_push_events` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL DEFAULT 2,
  `order_kind` ENUM('retail', 'custom_forge') NOT NULL,
  `order_id` BIGINT NOT NULL,
  `order_number` VARCHAR(64) DEFAULT NULL,
  `event_type` VARCHAR(40) NOT NULL DEFAULT 'new_order',
  `payment_method` VARCHAR(32) DEFAULT NULL,
  `payment_status` VARCHAR(32) DEFAULT NULL,
  `status` ENUM('pending', 'retry_pending', 'sent', 'partial', 'failed', 'skipped_no_devices', 'skipped_unconfigured') NOT NULL DEFAULT 'pending',
  `sent_count` INT NOT NULL DEFAULT 0,
  `failure_count` INT NOT NULL DEFAULT 0,
  `attempt_count` INT NOT NULL DEFAULT 0,
  `max_attempts` INT NOT NULL DEFAULT 5,
  `next_retry_at` DATETIME DEFAULT NULL,
  `last_error` VARCHAR(255) DEFAULT NULL,
  `dispatched_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_admin_order_push_event` (`store_id`, `order_kind`, `order_id`, `event_type`),
  KEY `idx_admin_push_events_status` (`status`, `next_retry_at`, `created_at`),
  KEY `idx_admin_push_events_order` (`order_number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 3. ADMIN ORDER PUSH DELIVERIES (Per-Device Retry & Lease State Machine)
-- Snapshots the eligible devices registered at initial dispatch time so:
--   - Already-sent devices are NEVER sent duplicates on retry.
--   - Only transiently failed deliveries are retried with exponential backoff.
--   - Newly registered devices are NEVER replayed older orders.
--   - Atomic lease_expires_at prevents concurrent retry races & survives restarts.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `admin_order_push_deliveries` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `push_event_id` BIGINT NOT NULL,
  `device_token_id` BIGINT NOT NULL,
  `admin_id` BIGINT NOT NULL,
  `store_id` BIGINT NOT NULL DEFAULT 2,
  `status` ENUM('pending', 'sending', 'sent', 'failed_permanent', 'exhausted', 'skipped_inactive') NOT NULL DEFAULT 'pending',
  `attempt_count` INT NOT NULL DEFAULT 0,
  `next_retry_at` DATETIME DEFAULT NULL,
  `lease_expires_at` DATETIME DEFAULT NULL,
  `fcm_message_id` VARCHAR(255) DEFAULT NULL,
  `last_error_code` VARCHAR(120) DEFAULT NULL,
  `last_error_message` VARCHAR(255) DEFAULT NULL,
  `sent_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_push_event_device` (`push_event_id`, `device_token_id`),
  KEY `idx_push_deliveries_retry` (`store_id`, `status`, `next_retry_at`, `lease_expires_at`),
  KEY `idx_push_deliveries_device` (`device_token_id`, `status`),
  CONSTRAINT `fk_push_deliveries_event`
    FOREIGN KEY (`push_event_id`) REFERENCES `admin_order_push_events` (`id`)
    ON DELETE CASCADE,
  CONSTRAINT `fk_push_deliveries_device`
    FOREIGN KEY (`device_token_id`) REFERENCES `admin_device_tokens` (`id`)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
