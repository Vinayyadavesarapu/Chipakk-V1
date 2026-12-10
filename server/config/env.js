const path = require('path');
const dotenv = require('dotenv');

let loaded = false;

/**
 * Loads environment variables before database, Firebase, or payment services initialize.
 * Precedence (highest to lowest, via dotenv default override=false):
 *   1. Host process environment (e.g. Hostinger hPanel Node.js Environment Variables)
 *   2. Current working directory .env (<cwd>/.env)
 *   3. Repository root .env (<app_root>/.env)
 *   4. Legacy server/.env (<app_root>/server/.env)
 *
 * Existing variables (such as CHIPAKK Store 1 credentials) are never overwritten.
 */
function loadEnv() {
  if (loaded) return;
  loaded = true;

  dotenv.config();
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
}

loadEnv();

module.exports = {
  loadEnv
};
