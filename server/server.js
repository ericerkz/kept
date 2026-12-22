const { notePositionsForOrder } = require('../shared/note-order');
const { mergeChecklists } = require('../shared/checklist-merge');
const { applyChecklistItemChange } = require('./checklist-items');
const { sendCompressedJson } = require('./compressed-json');
const { imagePreview } = require('./image-preview');
const { secretValue } = require('./secret-files');
const { plainText, urlsOutsideCode, imageSources, validateEmail, stripTrailingSlashes } = require('./text-utils');
const { normalizeLanguage } = require('../shared/language-preference');
const { parseDateSearch } = require('../shared/note-search-date');
const { createRequestLimits, createExclusiveTask } = require('./request-limits');
const { StorageQuota } = require('./storage-quota');
const { maxFileBytes: MAX_FILE_BYTES } = require('../shared/upload-limits.json');
const { createSharedNoteOrganization } = require('./shared-note-organization');
const { createManagedNoticePoller } = require('./managed-notice');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const cors = require('cors');
const express = require('express');
const multer = require('multer');
const sqlite3 = require('sqlite3').verbose();
const webPush = require('web-push');
const { WebSocket, WebSocketServer } = require('ws');
const { generateSecret, verifySync, generateURI } = require('otplib');
const qrcode = require('qrcode');
const { sanitizeNoteHtml, sanitizeNoteContent, safeUrl } = require('./note-html');
const { withoutTakeoutSourceFields, cleanImportedMetadata } = require('./takeout-metadata');
const { noteColour, clearLegacyDefaultColours } = require('./note-colour');
const { createWorkspaceSync } = require('./workspace-sync');
const { createBinderSharing } = require('./binder-sharing');
const { createWorkspaceImport } = require('./workspace-import');
const { createBrowserSessions } = require('./browser-session');
const { authenticateRealtime } = require('./realtime-auth');
const { initNativeClientSchema, occurrenceId } = require('./native-client');
const { mountImageProxyRoutes } = require('./image-proxy');
const { nextRepeatDueAt, isRepeatOccurrence } = require('./reminder-recurrence');
const { initOAuthTables, mountOAuthAndMcpRoutes, oauthTokenCanCallApi, resolveOAuthAccessToken,
  oidcSettings, passwordLoginDisabled, requirePasswordLoginEnabled, validateOidcOnlyConfiguration } = require('./oauth-mcp');
const mailer = require('./mailer');
const { createIntegrationRequests } = require('./integration-requests');
const integrationRequests = createIntegrationRequests();
const fullBackup = require('./full-backup');
const backupRetention = require('./backup-retention');
const { readTakeoutZip, findKeepJsonEntries } = require('./takeout-zip');
const { createRequestDeadlines } = require('./request-deadlines');
const { parseListenTarget, removeStaleSocket } = require('./listen-target');

// Upload clients send flat metadata fields. Never interpret nested objects or
// attacker-chosen array indexes while parsing multipart field names.
const MULTIPART_FIELD_LIMITS = { fieldNestingDepth: 0, fieldArrayIndexLimit: 0, fields: 20, fieldSize: 1024 * 1024 };

const app = express();
app.set('trust proxy', 1);
app.disable('etag');
// Request bodies: 5 minutes for every request, up to an hour for the Takeout
// import, initial restore and encryption removal while data keeps arriving
// (request-deadlines.js, #185). These replace
// Node's single requestTimeout, so it's off; headersTimeout must then be set
// explicitly, or Node turns it off too.
const requestDeadlines = createRequestDeadlines();
app.use(requestDeadlines.requestBodyDeadline);
const { allowLargeUpload } = requestDeadlines;
const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000 }, app);
// A port number, a Windows named pipe (iisnode) or a Unix socket path (#199).
const listenTarget = parseListenTarget(process.env.PORT, 3000);
const port = listenTarget.listen;
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const uploadDir = process.env.UPLOAD_DIR || path.join(dataDir, 'uploads');
const attachmentDir = process.env.ATTACHMENT_DIR || path.join(dataDir, 'attachments');
const takeoutTmpDir = process.env.TAKEOUT_TMP_DIR || path.join(dataDir, 'imports', 'tmp');
const dbPath = process.env.SQLITE_PATH || path.join(dataDir, 'kept.sqlite');
const vapidPath = path.join(dataDir, 'vapid.json');
const staticDir = path.join(__dirname, '..', 'dist', 'keep');

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(attachmentDir, { recursive: true });
fs.mkdirSync(takeoutTmpDir, { recursive: true });

const KEPT_VERSION = (() => {
  try {
    return require(path.join(__dirname, '..', 'package.json')).version || '0.0';
  } catch {
    return '0.0';
  }
})();
const GITHUB_RELEASES_URL = 'https://api.github.com/repos/ericerkz/kept/releases/latest';

// ─── Managed hosting (optional) ────────────────────────────────────────────
// A managed-hosting provider sets these to identify an instance as
// hosted on the user's behalf, enforce a storage allocation, and gate
// initial admin setup. None of this is specific to any one provider:
// any managed-hosting provider can set the same env vars. Self-hosters who
// set none of these see unchanged behavior.
const MANAGED_HOSTING_ENABLED = process.env.KEPT_MANAGED_HOSTING === '1';
const MANAGED_PROVIDER_NAME = String(process.env.KEPT_MANAGED_PROVIDER_NAME || '').trim();
const MANAGED_ACCOUNT_URL = String(process.env.KEPT_MANAGED_ACCOUNT_URL || '').trim();
const MANAGED_EXTERNAL_BACKUPS = process.env.KEPT_EXTERNAL_BACKUPS === '1';
const STORAGE_QUOTA_BYTES = (() => {
  const raw = Number(process.env.KEPT_STORAGE_QUOTA_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
})();
const storageQuota = new StorageQuota(STORAGE_QUOTA_BYTES);
const SETUP_TOKEN = secretValue('KEPT_SETUP_TOKEN');
const SETUP_TOKEN_EXPIRES_AT = String(process.env.KEPT_SETUP_TOKEN_EXPIRES_AT || '');
// Optional monitoring access is read-only and scoped to metrics endpoints;
// it grants no write access and no note content.
const METRICS_TOKEN = secretValue('KEPT_METRICS_TOKEN');
const managedNotice = createManagedNoticePoller({
  managed: MANAGED_HOSTING_ENABLED,
  url: process.env.KEPT_MANAGED_NOTICE_URL,
  token: METRICS_TOKEN
});

function setupTokenExpired() {
  if (!SETUP_TOKEN_EXPIRES_AT) return false;
  const expiry = Date.parse(SETUP_TOKEN_EXPIRES_AT);
  return Number.isFinite(expiry) && Date.now() > expiry;
}

// Constant-time compare so a mistyped/guessed token can't be distinguished
// from a correct one by timing. Returns true when no token is configured at
// all, preserving ordinary self-host behavior.
function verifySetupToken(provided) {
  if (!SETUP_TOKEN) return true;
  if (setupTokenExpired()) return false;
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(SETUP_TOKEN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Both ways to finish setup, creating the first account and restoring a
// backup, take the setup token when one is configured.
const SETUP_TOKEN_REQUIRED = 'A valid setup token is required to complete initial setup.';
function setupTokenAccepted(req) {
  return !SETUP_TOKEN || verifySetupToken(req.get('X-Kept-Setup-Token'));
}

function verifyMetricsToken(provided) {
  if (!METRICS_TOKEN || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(METRICS_TOKEN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Lets a request in with either a normal user session or a valid
// X-Kept-Metrics-Token, for the handful of read-only operational
// endpoints a managed-hosting provider's own monitoring needs.
function requireAuthOrMetricsToken(req, res, next) {
  if (verifyMetricsToken(req.get('X-Kept-Metrics-Token'))) return next();
  return requireAuth(req, res, next);
}

async function directorySizeBytes(dir) {
  let total = 0;
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySizeBytes(fullPath);
    else {
      try { total += (await fs.promises.stat(fullPath)).size; } catch {}
    }
  }
  return total;
}

// Covers the meaningful live tenant data (DB + attachments + uploaded
// images), not offsite backups, staging, or Docker image layers.
async function getStorageUsageBytes() {
  if (storageQuota.enabled) return storageQuota.usedBytes;
  let dbBytes = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try { dbBytes += fs.statSync(dbPath + suffix).size; } catch {}
  }
  const [uploadsBytes, attachmentsBytes] = await Promise.all([
    directorySizeBytes(uploadDir),
    directorySizeBytes(attachmentDir)
  ]);
  return dbBytes + uploadsBytes + attachmentsBytes;
}

// Call after the new bytes are already on disk (uploads land via multer
// before this runs); additionalBytes lets callers account for bytes not
// yet written, e.g. an estimated Takeout import size.
async function assertWithinStorageQuota(additionalBytes = 0) {
  if (storageQuota.enabled) return storageQuota.assertAdditional(additionalBytes);
  if (!STORAGE_QUOTA_BYTES) return; // no quota configured: unlimited, as today
  const used = await getStorageUsageBytes();
  if (used + additionalBytes > STORAGE_QUOTA_BYTES) {
    const error = new Error('Storage quota exceeded. Free up space or upgrade your plan.');
    error.status = 507;
    error.code = 'STORAGE_QUOTA_EXCEEDED';
    throw error;
  }
}

function configureDatabase(database) {
  database.configure('busyTimeout', 5000);
  return database;
}

let db = configureDatabase(new sqlite3.Database(dbPath));
const databaseTransactionContext = new AsyncLocalStorage();
let databaseQueue = Promise.resolve();
const SAFE_IMAGE_TYPES = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp']
]);

// Attachment MIME types and extensions - restricted to prevent execution/interpretation
const SAFE_ATTACHMENT_TYPES = new Map([
  // Documents
  ['application/pdf', '.pdf'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ['application/msword', '.doc'],
  ['application/vnd.ms-excel', '.xls'],
  ['application/vnd.ms-powerpoint', '.ppt'],
  // Text formats
  ['text/plain', '.txt'],
  ['text/csv', '.csv'],
  ['text/markdown', '.md'],
  ['application/json', '.json'],
  ['application/xml', '.xml'],
  // Archives
  ['application/zip', '.zip'],
  ['application/x-zip-compressed', '.zip'],
  ['multipart/x-zip', '.zip'],
  ['application/x-rar-compressed', '.rar'],
  ['application/vnd.rar', '.rar'],
  ['application/x-7z-compressed', '.7z'],
  ['application/gzip', '.gz'],
  ['application/x-gzip', '.gz'],
  ['application/x-tar', '.tar'],
  // Additional common formats
  ['application/vnd.oasis.opendocument.text', '.odt'],
  ['application/vnd.oasis.opendocument.spreadsheet', '.ods'],
  ['application/vnd.oasis.opendocument.presentation', '.odp'],
  // Images and attachments of encrypted notes, sealed in the app (issue #27).
  ['application/octet-stream', '.keptenc']
]);
const ENCRYPTED_FILE_EXTENSION = '.keptenc';
function isEncryptedFileName(name) {
  return path.extname(String(name || '')).toLowerCase() === ENCRYPTED_FILE_EXTENSION;
}

const SAFE_ATTACHMENT_EXTENSIONS = new Set(Array.from(SAFE_ATTACHMENT_TYPES.values()));

function generateTotpSecret() {
  return generateSecret();
}

function verifyTotpToken(token, secret) {
  try {
    const result = verifySync({ token: String(token), secret: String(secret) });
    return !!result.valid;
  } catch (e) {
    return false;
  }
}

function buildTotpKeyUri(username, issuer, secret) {
  return generateURI({ username, issuer, secret, label: username });
}

function getVapidKeys() {
  const publicKey = secretValue('VAPID_PUBLIC_KEY');
  const privateKey = secretValue('VAPID_PRIVATE_KEY');
  if (publicKey && privateKey) {
    return {
      publicKey,
      privateKey
    };
  }

  if (fs.existsSync(vapidPath)) {
    return JSON.parse(fs.readFileSync(vapidPath, 'utf8'));
  }

  const keys = webPush.generateVAPIDKeys();
  fs.writeFileSync(vapidPath, JSON.stringify(keys, null, 2));
  return keys;
}

let vapidKeys = getVapidKeys();
// Apple's APNS gateway (used for iOS web push) validates the VAPID JWT
// `sub` claim and rejects reserved/private TLDs like `.local`, which
// causes pushes to iOS PWAs to silently fail (BadJwtToken). Use a
// publicly-routable mailto or https URL. Override with env var if needed.
const vapidSubject = process.env.VAPID_SUBJECT || 'https://example.com';
webPush.setVapidDetails(vapidSubject, vapidKeys.publicKey, vapidKeys.privateKey);

const upload = multer({
  storage: storageQuota.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const ext = SAFE_IMAGE_TYPES.get(String(file.mimetype || '').toLowerCase());
      if (!ext) return cb(new Error('Only PNG, JPG, GIF, and WEBP uploads are supported.'));
      cb(null, `${Date.now()}-${randomHex(12)}${ext}`);
    }
  }),
  limits: { ...MULTIPART_FIELD_LIMITS, fileSize: MAX_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!SAFE_IMAGE_TYPES.has(String(file.mimetype || '').toLowerCase())) {
      return cb(new Error('Only PNG, JPG, GIF, and WEBP uploads are supported.'));
    }
    cb(null, true);
  }
});

const uploadAttachment = multer({
  storage: storageQuota.diskStorage({
    destination: (_req, _file, cb) => cb(null, attachmentDir),
    filename: (_req, file, cb) => {
      const ext = safeAttachmentExtension(file);
      if (!ext) return cb(new Error('This file type is not allowed. Supported formats: PDF, Office documents, text files, and archives.'));
      // Generate randomized filename to prevent direct file access guessing
      cb(null, `att-${Date.now()}-${randomHex(16)}${ext}`);
    }
  }),
  limits: { ...MULTIPART_FIELD_LIMITS, fileSize: MAX_FILE_BYTES }, // 100 MiB per file (inclusive in Multer 2.5)
  fileFilter: (_req, file, cb) => {
    if (!safeAttachmentExtension(file)) {
      return cb(new Error('This file type is not allowed. Supported formats: PDF, Office documents, text files, and archives.'));
    }
    cb(null, true);
  }
});

// ─── Backup Logic ──────────────────────────────────────────────────────────

let backupInProgress = false;
async function backupTask(operation) {
  if (backupInProgress) throw Object.assign(new Error('Another backup is already in progress.'), {status:409});
  backupInProgress = true;
  try { return await operation(); } finally { backupInProgress = false; }
}

async function performBackup(isManual = false) {
  return backupTask(async () => {
    const backupDir = path.join(dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    const now = new Date().toISOString();
    const timestamp = now.replace(/[:.]/g, '-');
    const filename = `backup-${timestamp}${isManual ? '-manual' : ''}.sqlite`;
    const destPath = path.join(backupDir, filename);

    try {
      await withDatabaseLock(() => rawRun(db, 'VACUUM INTO ?', [destPath]));
    } catch (error) {
      await fs.promises.rm(destPath, { force: true });
      throw error;
    }
    const setting = isManual ? 'lastManualBackupAt' : 'lastAutomatedBackupAt';
    await setAppSetting(setting, now);
    await pruneQuotaBackups();
    await applyBackupRetention();
    return filename;
  });
}

async function getBackupRetentionPolicy() {
  return backupRetention.parseStoredRetentionPolicy(await getAppSetting('backupRetention', ''));
}

// Deletes backups the admin's retention policy (issue #171) no longer keeps.
// Call inside backupTask so it never races a backup being written.
async function applyBackupRetention() {
  const policy = await getBackupRetentionPolicy();
  if (policy.mode === 'all') return [];
  const directory = path.join(dataDir, 'backups');
  let names;
  try { names = await fs.promises.readdir(directory); } catch { return []; }
  const deleted = [];
  for (const name of backupRetention.selectBackupsToDelete(names, policy)) {
    const filePath = resolveBackupFilePath(name);
    if (!filePath) continue;
    try {
      await fs.promises.unlink(filePath);
      deleted.push(name);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`[Backup] Could not delete ${name} under the retention policy:`, error.message);
    }
  }
  if (deleted.length) console.log(`[Backup] Retention policy removed ${deleted.length} old backup${deleted.length === 1 ? '' : 's'}.`);
  return deleted;
}

async function pruneQuotaBackups() {
  if (!STORAGE_QUOTA_BYTES) return;
  // Backups are outside the live-data allocation. Keep their disk use bounded
  // on quota-managed instances: one manual download and two scheduled copies.
  const directory = path.join(dataDir, 'backups');
  const names = (await fs.promises.readdir(directory)).filter(name => /^backup-.*\.(?:sqlite|zip)$/.test(name)).sort().reverse();
  for (const manual of [true, false]) {
    const group = names.filter(name => /-manual\.sqlite$|-full\.zip$/.test(name) === manual);
    for (const name of group.slice(manual ? 1 : 2)) await fs.promises.unlink(path.join(directory,name));
  }
}


function startBackupScheduler() {
  if (MANAGED_EXTERNAL_BACKUPS) return;
  setInterval(async () => {
    try {
      const schedule = await getAppSetting('backupSchedule', 'none');
      if (schedule === 'none') return;

      const backupTime = await getAppSetting('backupTime', '03:00');
      const lastBackupAt = await getAppSetting('lastAutomatedBackupAt', '');

      const now = new Date();
      const [hour, minute] = backupTime.split(':').map(Number);

      const targetToday = new Date(now);
      targetToday.setHours(hour, minute, 0, 0);


      // Don't backup if target time hasn't passed today
      if (now < targetToday) return;

      if (lastBackupAt) {
        const last = new Date(lastBackupAt);

        // If last backup was today, skip
        const isSameDay = last.getFullYear() === now.getFullYear() &&
                         last.getMonth() === now.getMonth() &&
                         last.getDate() === now.getDate();
        if (isSameDay) return;

        // Check intervals for non-daily schedules
        let daysToWait = 0;
        if (schedule === 'weekly') daysToWait = 7;
        if (schedule === 'monthly') daysToWait = 30;

        if (daysToWait > 0) {
          const diffDays = (now.getTime() - last.getTime()) / (1000 * 60 * 60 * 24);
          if (diffDays < daysToWait) return;
        }
      }

      await performBackup();
      await setAppSetting('lastAutomatedBackupAt', now.toISOString());
      console.log(`[Backup] Automated ${schedule} backup completed at ${now.toISOString()}`);
    } catch (err) {
      console.error('Backup scheduler error:', err.message);
    }
  }, 60 * 1000); // Check every minute
}




function withDatabaseLock(operation) {
  const previous = databaseQueue;
  let release;
  databaseQueue = new Promise(resolve => { release = resolve; });
  return previous.then(operation).finally(release);
}

function queryDatabase(operation) {
  const transaction = databaseTransactionContext.getStore();
  if (transaction?.active) return operation(transaction.connection);
  return withDatabaseLock(() => operation(db));
}

function rawRun(connection, sql, params = []) {
  return new Promise((resolve, reject) => {
    connection.run(sql, params, function onRun(error) {
      if (error) reject(error);
      else resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

async function databaseAllocation(connection) {
  const pragma = name => new Promise((resolve, reject) => connection.get(`PRAGMA ${name}`, (error, row) => error ? reject(error) : resolve(Object.values(row)[0])));
  // Free SQLite pages are reusable, so deleting content must release allocation
  // without requiring an expensive VACUUM after every save/delete.
  return ((await pragma('page_count')) - (await pragma('freelist_count'))) * (await pragma('page_size'));
}

function quotaWrite(sql) {
  const table = sql.match(/^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+[`"]?(\w+)/i)?.[1]?.toLowerCase();
  if (!table) return false;
  // Only bounded session/recovery bookkeeping may use the small reserve.
  // OAuth requests, audit logs, imports and profiles still consume allocation.
  if (['sessions','browser_sessions','app_settings'].includes(table)) return 'essential';
  if (table === 'users' && /^\s*UPDATE/i.test(sql) && !/avatarDataUrl|displayName|email/i.test(sql)) return 'essential';
  return 'content';
}

function executeDatabase(sql, operation) {
  const transaction = databaseTransactionContext.getStore();
  if (storageQuota.enabled && quotaWrite(sql) && !transaction?.active) {
    return withDatabaseTransaction(() => executeDatabase(sql, operation));
  }
  if (transaction?.active && !transaction.exclusive && quotaWrite(sql)) {
    transaction.quotaChanged = true;
    if (quotaWrite(sql) !== 'essential') transaction.quotaEssentialOnly = false;
  }
  return queryDatabase(async connection => {
    const result = await operation(connection);
    if (storageQuota.enabled && !transaction?.active && /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)) {
      storageQuota.databaseBytes = await databaseAllocation(connection);
    }
    return result;
  });
}

async function withDatabaseTransaction(operation) {
  // Initialization during restore already owns the exclusive database lock.
  // Reuse it (or an enclosing transaction) instead of waiting behind ourselves.
  if (databaseTransactionContext.getStore()?.active) return operation();
  let committedEffects = [];
  const result = await withDatabaseLock(async () => {
    if (storageQuota.enabled) storageQuota.databaseBytes = await databaseAllocation(db);
    const beforeBytes = storageQuota.usedBytes;
    const transaction = { connection: db, afterCommit: [], afterRollback: [], releasedFiles: new Set(), quotaEssentialOnly: true, active: true };
    let began = false;
    try {
      await rawRun(db, 'BEGIN IMMEDIATE');
      began = true;
      const result = await databaseTransactionContext.run(transaction, operation);
      if (storageQuota.enabled) {
        const bytes = await databaseAllocation(db);
        const released = [...transaction.releasedFiles].reduce((sum, filename) => sum + (storageQuota.files.get(path.resolve(filename)) || 0), 0);
        if (transaction.quotaChanged) storageQuota.checkDatabase(bytes, beforeBytes, released, transaction.quotaEssentialOnly);
        else storageQuota.databaseBytes = bytes;
      }
      await rawRun(db, 'COMMIT');
      transaction.active = false;
      committedEffects = transaction.afterCommit;
      return result;
    } catch (error) {
      transaction.active = false;
      try { if (began) await rawRun(db, 'ROLLBACK'); }
      catch (rollbackError) { console.error('SQLite rollback failed:', rollbackError.message); }
      for (const effect of transaction.afterRollback.reverse()) {
        try { await effect(); } catch (rollbackError) { console.error('File rollback failed:', rollbackError.message); }
      }
      if (storageQuota.enabled) storageQuota.databaseBytes = await databaseAllocation(db);
      throw error;
    }
  });
  for (const effect of committedEffects) {
    try { await effect(); }
    catch (error) { console.error('Post-commit effect failed:', error.message); }
  }
  return result;
}

async function withDatabaseExclusive(operation) {
  let effects = [];
  const result = await withDatabaseLock(async () => {
    const context = { connection: db, afterCommit: [], afterRollback: [], releasedFiles: new Set(), active: true, exclusive: true };
    try {
      const result = await databaseTransactionContext.run(context, () => operation(connection => { context.connection = connection; }));
      effects = context.afterCommit;
      return result;
    } finally {
      context.active = false;
    }
  });
  for (const effect of effects) await effect();
  return result;
}

function afterDatabaseCommit(effect) {
  const transaction = databaseTransactionContext.getStore();
  if (transaction?.active) transaction.afterCommit.push(effect);
  else effect();
}

function afterDatabaseRollback(effect) {
  const transaction = databaseTransactionContext.getStore();
  if (transaction?.active) transaction.afterRollback.push(effect);
}

function removeFileAfterCommit(filename) {
  databaseTransactionContext.getStore()?.releasedFiles?.add(filename);
  afterDatabaseCommit(() => storageQuota.removeSync(filename));
}

function run(sql, params = []) {
  return executeDatabase(sql, connection => rawRun(connection, sql, params));
}

function get(sql, params = []) {
  return executeDatabase(sql, connection => new Promise((resolve, reject) => {
    connection.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  }));
}

function all(sql, params = []) {
  return executeDatabase(sql, connection => new Promise((resolve, reject) => {
    connection.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
  }));
}

let perfRequestSeq = 0;
function createPerfTrace(name, details = {}) {
  const id = ++perfRequestSeq;
  const start = process.hrtime.bigint();
  let last = start;
  const elapsed = (from = start) => Number(process.hrtime.bigint() - from) / 1e6;
  const detailText = Object.keys(details).length ? ` ${JSON.stringify(details)}` : '';
  console.log(`[KeptPerf:server] ${name}#${id} start${detailText}`);
  return {
    id,
    mark(label, extra = {}) {
      const now = process.hrtime.bigint();
      const delta = Number(now - last) / 1e6;
      last = now;
      const extraText = Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : '';
      console.log(`[KeptPerf:server] ${name}#${id} ${label} +${delta.toFixed(1)}ms total=${elapsed().toFixed(1)}ms${extraText}`);
    },
    end(extra = {}) {
      const extraText = Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : '';
      console.log(`[KeptPerf:server] ${name}#${id} end total=${elapsed().toFixed(1)}ms${extraText}`);
    }
  };
}

function sendJsonWithPerf(res, trace, payload) {
  const serializeStart = process.hrtime.bigint();
  const body = JSON.stringify(payload);
  const serializeMs = Number(process.hrtime.bigint() - serializeStart) / 1e6;
  trace.mark('serialize', { ms: Number(serializeMs.toFixed(1)), bytes: Buffer.byteLength(body) });
  res.type('application/json').send(body);
  trace.end({ bytes: Buffer.byteLength(body) });
}


const remindersGivenSyncIds = [];
async function init() {
  await run('PRAGMA journal_mode = WAL');
  await run('PRAGMA foreign_keys = ON');
  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      displayName TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'user')),
      passwordHash TEXT NOT NULL,
      passwordSalt TEXT NOT NULL,
      theme TEXT NOT NULL DEFAULT 'light',
      followSystemTheme INTEGER NOT NULL DEFAULT 1,
      avatarDataUrl TEXT,
      avatarPreset TEXT NOT NULL DEFAULT 'cat',
      showPastReminders INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    )
  `);
  const userColumns = await all('PRAGMA table_info(users)');
  if (!userColumns.some(column => column.name === 'defaultNoteColor')) {
    await run(`ALTER TABLE users ADD COLUMN defaultNoteColor TEXT NOT NULL DEFAULT ''`);
  }
  if (!userColumns.some(column => column.name === 'theme')) {
    await run(`ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT 'light'`);
  }
  if (!userColumns.some(column => column.name === 'followSystemTheme')) {
    // Existing accounts keep their saved appearance; new accounts opt in below.
    await run(`ALTER TABLE users ADD COLUMN followSystemTheme INTEGER NOT NULL DEFAULT 0`);
  }
  if (!userColumns.some(column => column.name === 'avatarDataUrl')) {
    await run(`ALTER TABLE users ADD COLUMN avatarDataUrl TEXT`);
  }
  if (!userColumns.some(column => column.name === 'avatarPreset')) {
    await run(`ALTER TABLE users ADD COLUMN avatarPreset TEXT NOT NULL DEFAULT 'cat'`);
  }
  if (!userColumns.some(column => column.name === 'icsFeedToken')) {
    await run(`ALTER TABLE users ADD COLUMN icsFeedToken TEXT`);
  }
  if (!userColumns.some(column => column.name === 'totpSecret')) {
    await run(`ALTER TABLE users ADD COLUMN totpSecret TEXT`);
  }
  if (!userColumns.some(column => column.name === 'totpEnabled')) {
    await run(`ALTER TABLE users ADD COLUMN totpEnabled INTEGER NOT NULL DEFAULT 0`);
  }
  if (!userColumns.some(column => column.name === 'totpBackupCodes')) {
    await run(`ALTER TABLE users ADD COLUMN totpBackupCodes TEXT`);
  }
  if (!userColumns.some(column => column.name === 'email')) {
    await run(`ALTER TABLE users ADD COLUMN email TEXT`);
  }
  if (!userColumns.some(column => column.name === 'enabled')) {
    await run(`ALTER TABLE users ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
  }
  if (!userColumns.some(column => column.name === 'demoNotesCreatedAt')) {
    await run(`ALTER TABLE users ADD COLUMN demoNotesCreatedAt TEXT`);
  }
  if (!userColumns.some(column => column.name === 'showPastReminders')) {
    await run(`ALTER TABLE users ADD COLUMN showPastReminders INTEGER NOT NULL DEFAULT 0`);
  }
  // Display choices that used to be saved per device follow the account.
  if (!userColumns.some(column => column.name === 'useTwentyFourHourTime')) {
    await run(`ALTER TABLE users ADD COLUMN useTwentyFourHourTime INTEGER NOT NULL DEFAULT 0`);
  }
  if (!userColumns.some(column => column.name === 'moveCompletedChecklistItemsToBottom')) {
    await run(`ALTER TABLE users ADD COLUMN moveCompletedChecklistItemsToBottom INTEGER NOT NULL DEFAULT 1`);
  }
  if (!userColumns.some(column => column.name === 'language')) {
    await run(`ALTER TABLE users ADD COLUMN language TEXT NOT NULL DEFAULT 'system'`);
  }
  if (!userColumns.some(column => column.name === 'mcpEnabled')) {
    await run(`ALTER TABLE users ADD COLUMN mcpEnabled INTEGER NOT NULL DEFAULT 0`);
  }
  if (!userColumns.some(column => column.name === 'oauthEnabled')) {
    await run(`ALTER TABLE users ADD COLUMN oauthEnabled INTEGER NOT NULL DEFAULT 0`);
    await run(`UPDATE users SET oauthEnabled = mcpEnabled`);
  }
  if (!userColumns.some(column => column.name === 'mcpAllowLockedNotes')) {
    await run(`ALTER TABLE users ADD COLUMN mcpAllowLockedNotes INTEGER NOT NULL DEFAULT 0`);
  }
  if (!userColumns.some(column => column.name === 'mcpAllowPermanentDelete')) {
    await run(`ALTER TABLE users ADD COLUMN mcpAllowPermanentDelete INTEGER NOT NULL DEFAULT 0`);
  }
  await run(`
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      userId INTEGER NOT NULL,
      createdAt TEXT NOT NULL,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  const sessionColumns = await all('PRAGMA table_info(sessions)');
  if (!sessionColumns.some(column => column.name === 'expiresAt')) {
    await run(`ALTER TABLE sessions ADD COLUMN expiresAt TEXT`);
  }
  // Purge expired sessions on startup
  await run('DELETE FROM sessions WHERE expiresAt IS NOT NULL AND expiresAt <= ?', [new Date().toISOString()]);
  await run(`
    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL,
      tokenHash TEXT NOT NULL UNIQUE,
      tokenPrefix TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      lastUsedAt TEXT,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS mcp_audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL,
      mcpTokenId INTEGER NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER NOT NULL,
      createdAt TEXT NOT NULL,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(mcpTokenId) REFERENCES mcp_tokens(id) ON DELETE CASCADE
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS labels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL,
      name TEXT NOT NULL,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(userId, name)
    )
  `);
  const labelSchemaRow = await get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'labels'`);
  const labelsUsesLegacyUnique = String(labelSchemaRow?.sql || '').includes('name TEXT NOT NULL UNIQUE');
  if (labelsUsesLegacyUnique) {
    await run('ALTER TABLE labels RENAME TO labels_legacy');
    const legacyLabelColumns = await all('PRAGMA table_info(labels_legacy)');
    const legacyHasUserId = legacyLabelColumns.some(column => column.name === 'userId');
    await run(`
      CREATE TABLE labels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        name TEXT NOT NULL,
        FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
        UNIQUE(userId, name)
      )
    `);
    if (legacyHasUserId) {
      await run(`
        INSERT INTO labels (id, userId, name)
        SELECT id, COALESCE(userId, (SELECT id FROM users ORDER BY role = 'admin' DESC, id LIMIT 1), 1), name
        FROM labels_legacy
      `);
    } else {
      await run(`
        INSERT INTO labels (id, userId, name)
        SELECT id, COALESCE((SELECT id FROM users ORDER BY role = 'admin' DESC, id LIMIT 1), 1), name
        FROM labels_legacy
      `);
    }
    await run('DROP TABLE labels_legacy');
  }
  await run(`
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ownerUserId INTEGER,
      noteTitle TEXT NOT NULL,
      noteBody TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      bgColor TEXT NOT NULL DEFAULT '',
      bgImage TEXT NOT NULL DEFAULT '',
      checkBoxes TEXT NOT NULL DEFAULT '[]',
      images TEXT NOT NULL DEFAULT '[]',
      isCbox INTEGER NOT NULL DEFAULT 0,
      labels TEXT NOT NULL DEFAULT '[]',
      binder TEXT NOT NULL DEFAULT '',
      extraFields TEXT NOT NULL DEFAULT '{}',
      locked INTEGER NOT NULL DEFAULT 0,
      lockSalt TEXT NOT NULL DEFAULT '',
      lockHash TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      trashed INTEGER NOT NULL DEFAULT 0,
      sortOrder REAL NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      isDemo INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(ownerUserId) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  const noteColumns = await all('PRAGMA table_info(notes)');
  if (!noteColumns.some(column => column.name === 'isDemo')) {
    await run(`ALTER TABLE notes ADD COLUMN isDemo INTEGER NOT NULL DEFAULT 0`);
  }
  if (!noteColumns.some(column => column.name === 'ownerUserId')) {
    await run(`ALTER TABLE notes ADD COLUMN ownerUserId INTEGER`);
  }
  if (!noteColumns.some(column => column.name === 'trashedAt')) {
    await run(`ALTER TABLE notes ADD COLUMN trashedAt TEXT`);
  }
  if (!noteColumns.some(column => column.name === 'images')) {
    await run(`ALTER TABLE notes ADD COLUMN images TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!noteColumns.some(column => column.name === 'lastEditorUserId')) {
    await run(`ALTER TABLE notes ADD COLUMN lastEditorUserId INTEGER`);
  }
  if (!noteColumns.some(column => column.name === 'sortOrder')) {
    await run(`ALTER TABLE notes ADD COLUMN sortOrder REAL NOT NULL DEFAULT 0`);
  }
  if (!noteColumns.some(column => column.name === 'syncId')) {
    await run(`ALTER TABLE notes ADD COLUMN syncId TEXT`);
  }
  if (!noteColumns.some(column => column.name === 'lwwPhysicalMs')) {
    await run(`ALTER TABLE notes ADD COLUMN lwwPhysicalMs INTEGER NOT NULL DEFAULT 0`);
  }
  if (!noteColumns.some(column => column.name === 'lwwLogical')) {
    await run(`ALTER TABLE notes ADD COLUMN lwwLogical INTEGER NOT NULL DEFAULT 0`);
  }
  if (!noteColumns.some(column => column.name === 'lwwDeviceId')) {
    await run(`ALTER TABLE notes ADD COLUMN lwwDeviceId TEXT NOT NULL DEFAULT 'server'`);
  }
  if (!noteColumns.some(column => column.name === 'lwwOperationId')) {
    await run(`ALTER TABLE notes ADD COLUMN lwwOperationId TEXT NOT NULL DEFAULT ''`);
  }
  if (!noteColumns.some(column => column.name === 'binder')) {
    await run(`ALTER TABLE notes ADD COLUMN binder TEXT NOT NULL DEFAULT ''`);
  }
  if (!noteColumns.some(column => column.name === 'extraFields')) {
    await run(`ALTER TABLE notes ADD COLUMN extraFields TEXT NOT NULL DEFAULT '{}'`);
  }
  if (!noteColumns.some(column => column.name === 'locked')) {
    await run(`ALTER TABLE notes ADD COLUMN locked INTEGER NOT NULL DEFAULT 0`);
  }
  if (!noteColumns.some(column => column.name === 'lockSalt')) {
    await run(`ALTER TABLE notes ADD COLUMN lockSalt TEXT NOT NULL DEFAULT ''`);
  }
  if (!noteColumns.some(column => column.name === 'lockHash')) {
    await run(`ALTER TABLE notes ADD COLUMN lockHash TEXT NOT NULL DEFAULT ''`);
  }
  if (!noteColumns.some(column => column.name === 'encryptedContent')) {
    await run(`ALTER TABLE notes ADD COLUMN encryptedContent TEXT NOT NULL DEFAULT ''`);
  }
  await run('UPDATE notes SET sortOrder = id WHERE sortOrder = 0 OR sortOrder IS NULL');
  const notesWithoutSyncIds = await all(`SELECT id FROM notes WHERE syncId IS NULL OR syncId = ''`);
  for (const note of notesWithoutSyncIds) {
    await run(
      `UPDATE notes
       SET syncId = ?, lwwPhysicalMs = CASE WHEN lwwPhysicalMs = 0 THEN ? ELSE lwwPhysicalMs END,
           lwwOperationId = CASE WHEN lwwOperationId = '' THEN ? ELSE lwwOperationId END
       WHERE id = ?`,
      [`note-${crypto.randomUUID()}`, Date.now(), crypto.randomUUID(), note.id]
    );
  }
  await run(`CREATE UNIQUE INDEX IF NOT EXISTS notes_sync_id_unique ON notes(syncId)`);
  await run(`
    CREATE TABLE IF NOT EXISTS mcp_unlock_challenges (
      token TEXT PRIMARY KEY,
      mcpTokenId INTEGER NOT NULL,
      userId INTEGER NOT NULL,
      noteId INTEGER NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0,
      failedAttempts INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      FOREIGN KEY(mcpTokenId) REFERENCES mcp_tokens(id) ON DELETE CASCADE,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(noteId) REFERENCES notes(id) ON DELETE CASCADE
    )
  `);
  const mcpChallengeColumns = await all('PRAGMA table_info(mcp_unlock_challenges)');
  if (!mcpChallengeColumns.some(column => column.name === 'failedAttempts')) {
    await run(`ALTER TABLE mcp_unlock_challenges ADD COLUMN failedAttempts INTEGER NOT NULL DEFAULT 0`);
  }
  await run('DELETE FROM mcp_unlock_challenges WHERE expiresAt <= ?', [new Date().toISOString()]);
  await run(`
    CREATE TABLE IF NOT EXISTS external_unlock_challenges (
      token TEXT PRIMARY KEY,
      principalType TEXT NOT NULL CHECK(principalType IN ('mcp', 'oauth')),
      principalId INTEGER NOT NULL,
      userId INTEGER NOT NULL,
      noteId INTEGER NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0,
      failedAttempts INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(noteId) REFERENCES notes(id) ON DELETE CASCADE
    )
  `);
  await run(`
    INSERT OR IGNORE INTO external_unlock_challenges
      (token, principalType, principalId, userId, noteId, approved, failedAttempts, createdAt, expiresAt)
    SELECT token, 'mcp', mcpTokenId, userId, noteId, approved, failedAttempts, createdAt, expiresAt
    FROM mcp_unlock_challenges
  `);
  await run('DELETE FROM external_unlock_challenges WHERE expiresAt <= ?', [new Date().toISOString()]);
  await run(`CREATE TABLE IF NOT EXISTS external_unlock_limits (
    userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    noteId INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    windowStartMs INTEGER NOT NULL,
    failedAttempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (userId, noteId)
  )`);
  const firstUser = await get('SELECT id FROM users ORDER BY role = "admin" DESC, id LIMIT 1');
  if (firstUser) {
    await run('UPDATE notes SET ownerUserId = ? WHERE ownerUserId IS NULL', [firstUser.id]);
    await run('UPDATE labels SET userId = ? WHERE userId IS NULL', [firstUser.id]);
  }
  await run('UPDATE notes SET lastEditorUserId = ownerUserId WHERE lastEditorUserId IS NULL AND ownerUserId IS NOT NULL');
  await run('CREATE UNIQUE INDEX IF NOT EXISTS labels_user_name_unique ON labels(userId, name)');
  await run(`
    CREATE TABLE IF NOT EXISTS note_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      noteId INTEGER REFERENCES notes(id) ON DELETE CASCADE,
      ownerUserId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      storedFilename TEXT NOT NULL,
      originalName TEXT NOT NULL,
      fileSize INTEGER NOT NULL,
      mimeType TEXT NOT NULL,
      uploadedAt TEXT NOT NULL,
      UNIQUE(noteId, storedFilename)
    )
  `);
  await run(`CREATE INDEX IF NOT EXISTS note_images_note_idx ON note_images(noteId)`);
  await run(`CREATE INDEX IF NOT EXISTS note_images_filename_idx ON note_images(storedFilename)`);
  const noteImageColumns = await all('PRAGMA table_info(note_images)');
  if (!noteImageColumns.some(column => column.name === 'uploadOperationId')) {
    await run('ALTER TABLE note_images ADD COLUMN uploadOperationId TEXT');
  }
  await run('CREATE UNIQUE INDEX IF NOT EXISTS note_images_upload_operation_unique ON note_images(ownerUserId, uploadOperationId)');
  await run(`
    CREATE TABLE IF NOT EXISTS note_collaborators (
      noteId INTEGER NOT NULL,
      userId INTEGER NOT NULL,
      createdAt TEXT NOT NULL,
      PRIMARY KEY(noteId, userId),
      FOREIGN KEY(noteId) REFERENCES notes(id) ON DELETE CASCADE,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS user_pins (
      userId INTEGER NOT NULL,
      noteId INTEGER NOT NULL,
      PRIMARY KEY(userId, noteId),
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(noteId) REFERENCES notes(id) ON DELETE CASCADE
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS user_note_positions (
      userId INTEGER NOT NULL,
      noteId INTEGER NOT NULL,
      sortOrder REAL NOT NULL,
      PRIMARY KEY(userId, noteId),
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(noteId) REFERENCES notes(id) ON DELETE CASCADE
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS user_note_view_states (
      userId INTEGER NOT NULL,
      noteId INTEGER NOT NULL,
      completedChecklistCollapsed INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY(userId, noteId),
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(noteId) REFERENCES notes(id) ON DELETE CASCADE
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      noteId INTEGER UNIQUE REFERENCES notes(id) ON DELETE CASCADE,
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      dueAtUtc TEXT,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      repeatRule TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','fired','dismissed','snoozed')),
      title TEXT,
      body TEXT,
      imageUrl TEXT,
      locationName TEXT,
      latitude REAL,
      longitude REAL,
      radiusMeters REAL DEFAULT 120,
      locationTrigger TEXT NOT NULL DEFAULT 'arrive' CHECK(locationTrigger IN ('arrive','leave')),
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  const reminderColumns = await all('PRAGMA table_info(reminders)');
  if (!reminderColumns.some(column => column.name === 'imageUrl')) {
    await run(`ALTER TABLE reminders ADD COLUMN imageUrl TEXT`);
  }
  if (!reminderColumns.some(column => column.name === 'gcalEventId')) {
    await run(`ALTER TABLE reminders ADD COLUMN gcalEventId TEXT`);
  }
  if (!reminderColumns.some(column => column.name === 'locationName')) {
    await run(`ALTER TABLE reminders ADD COLUMN locationName TEXT`);
  }
  if (!reminderColumns.some(column => column.name === 'latitude')) {
    await run(`ALTER TABLE reminders ADD COLUMN latitude REAL`);
  }
  if (!reminderColumns.some(column => column.name === 'longitude')) {
    await run(`ALTER TABLE reminders ADD COLUMN longitude REAL`);
  }
  if (!reminderColumns.some(column => column.name === 'radiusMeters')) {
    await run(`ALTER TABLE reminders ADD COLUMN radiusMeters REAL DEFAULT 120`);
  }
  if (!reminderColumns.some(column => column.name === 'locationTrigger')) {
    await run(`ALTER TABLE reminders ADD COLUMN locationTrigger TEXT NOT NULL DEFAULT 'arrive'`);
  }
  if (!reminderColumns.some(column => column.name === 'syncId')) {
    await run(`ALTER TABLE reminders ADD COLUMN syncId TEXT`);
  }
  if (!reminderColumns.some(column => column.name === 'lwwPhysicalMs')) {
    await run(`ALTER TABLE reminders ADD COLUMN lwwPhysicalMs INTEGER NOT NULL DEFAULT 0`);
  }
  if (!reminderColumns.some(column => column.name === 'lwwLogical')) {
    await run(`ALTER TABLE reminders ADD COLUMN lwwLogical INTEGER NOT NULL DEFAULT 0`);
  }
  if (!reminderColumns.some(column => column.name === 'lwwDeviceId')) {
    await run(`ALTER TABLE reminders ADD COLUMN lwwDeviceId TEXT NOT NULL DEFAULT 'server'`);
  }
  if (!reminderColumns.some(column => column.name === 'lwwOperationId')) {
    await run(`ALTER TABLE reminders ADD COLUMN lwwOperationId TEXT NOT NULL DEFAULT ''`);
  }
  const remindersWithoutSyncIds = await all(`SELECT id FROM reminders WHERE syncId IS NULL OR syncId = ''`);
  // Smart Capture used to save reminders like these, which the phone apps never
  // received. Once the sync log exists (below), record them so they arrive.
  remindersGivenSyncIds.push(...remindersWithoutSyncIds.map(reminder => reminder.id));
  for (const reminder of remindersWithoutSyncIds) {
    await run(
      `UPDATE reminders
       SET syncId = ?, lwwPhysicalMs = CASE WHEN lwwPhysicalMs = 0 THEN ? ELSE lwwPhysicalMs END,
           lwwOperationId = CASE WHEN lwwOperationId = '' THEN ? ELSE lwwOperationId END
       WHERE id = ?`,
      [`reminder-${crypto.randomUUID()}`, Date.now(), crypto.randomUUID(), reminder.id]
    );
  }
  await run(`CREATE UNIQUE INDEX IF NOT EXISTS reminders_sync_id_unique ON reminders(syncId)`);
  await run(`CREATE INDEX IF NOT EXISTS reminders_user_idx ON reminders(userId)`);
  await run(`CREATE INDEX IF NOT EXISTS reminders_due_idx ON reminders(dueAtUtc, status)`);
  await run(`
    CREATE TABLE IF NOT EXISTS location_saved_places (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      address TEXT,
      placeType TEXT NOT NULL DEFAULT 'other' CHECK(placeType IN ('home','work','gym','other')),
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      radiusMeters REAL NOT NULL DEFAULT 100,
      locationTrigger TEXT NOT NULL DEFAULT 'arrive' CHECK(locationTrigger IN ('arrive','leave')),
      mapPreviewUrl TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  await run(`CREATE INDEX IF NOT EXISTS location_saved_places_user_idx ON location_saved_places(userId, updatedAt)`);
  // Performance indexes for the /api/notes query, which JOINs by note id and
  // filters by ownerUserId. Without these, listing all notes degrades to
  // O(n*m) scans once the user has hundreds of notes (visible after a takeout
  // import). Indexes are cheap to maintain.
  await run(`CREATE INDEX IF NOT EXISTS notes_owner_idx ON notes(ownerUserId, trashed)`);
  await run(`CREATE INDEX IF NOT EXISTS note_collaborators_user_idx ON note_collaborators(userId, noteId)`);
  await run(`CREATE INDEX IF NOT EXISTS note_collaborators_note_idx ON note_collaborators(noteId)`);
  // People a note is shared with directly can edit it, or only view it (#138).
  if (!(await all('PRAGMA table_info(note_collaborators)')).some(column => column.name === 'access')) {
    await run(`ALTER TABLE note_collaborators ADD COLUMN access TEXT NOT NULL DEFAULT 'edit'`);
  }
  await run(`
    CREATE TABLE IF NOT EXISTS note_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      noteId INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      syncId TEXT,
      originalName TEXT NOT NULL,
      storedFilename TEXT NOT NULL UNIQUE,
      fileSize INTEGER NOT NULL,
      mimeType TEXT NOT NULL,
      uploadedAt TEXT NOT NULL,
      lwwPhysicalMs INTEGER NOT NULL DEFAULT 0,
      lwwLogical INTEGER NOT NULL DEFAULT 0,
      lwwDeviceId TEXT NOT NULL DEFAULT 'server',
      lwwOperationId TEXT NOT NULL DEFAULT ''
    )
  `);
  const attachmentColumns = await all('PRAGMA table_info(note_attachments)');
  if (!attachmentColumns.some(column => column.name === 'syncId')) {
    await run(`ALTER TABLE note_attachments ADD COLUMN syncId TEXT`);
  }
  if (!attachmentColumns.some(column => column.name === 'lwwPhysicalMs')) {
    await run(`ALTER TABLE note_attachments ADD COLUMN lwwPhysicalMs INTEGER NOT NULL DEFAULT 0`);
  }
  if (!attachmentColumns.some(column => column.name === 'lwwLogical')) {
    await run(`ALTER TABLE note_attachments ADD COLUMN lwwLogical INTEGER NOT NULL DEFAULT 0`);
  }
  if (!attachmentColumns.some(column => column.name === 'lwwDeviceId')) {
    await run(`ALTER TABLE note_attachments ADD COLUMN lwwDeviceId TEXT NOT NULL DEFAULT 'server'`);
  }
  if (!attachmentColumns.some(column => column.name === 'lwwOperationId')) {
    await run(`ALTER TABLE note_attachments ADD COLUMN lwwOperationId TEXT NOT NULL DEFAULT ''`);
  }
  const attachmentsWithoutSyncIds = await all(`SELECT id FROM note_attachments WHERE syncId IS NULL OR syncId = ''`);
  for (const attachment of attachmentsWithoutSyncIds) {
    await run(
      `UPDATE note_attachments
       SET syncId = ?, lwwPhysicalMs = CASE WHEN lwwPhysicalMs = 0 THEN ? ELSE lwwPhysicalMs END,
           lwwOperationId = CASE WHEN lwwOperationId = '' THEN ? ELSE lwwOperationId END
       WHERE id = ?`,
      [`attachment-${crypto.randomUUID()}`, Date.now(), crypto.randomUUID(), attachment.id]
    );
  }
  await run(`CREATE UNIQUE INDEX IF NOT EXISTS note_attachments_sync_id_unique ON note_attachments(syncId)`);
  await run(`CREATE INDEX IF NOT EXISTS note_attachments_note_idx ON note_attachments(noteId)`);
  await run(`
    CREATE TABLE IF NOT EXISTS sync_changes (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      resourceType TEXT NOT NULL CHECK(resourceType IN ('note','reminder','attachment')),
      resourceSyncId TEXT NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')),
      payload TEXT,
      lwwPhysicalMs INTEGER NOT NULL,
      lwwLogical INTEGER NOT NULL DEFAULT 0,
      lwwDeviceId TEXT NOT NULL,
      lwwOperationId TEXT NOT NULL,
      changedAt TEXT NOT NULL
    )
  `);
  await run(`CREATE INDEX IF NOT EXISTS sync_changes_user_sequence_idx ON sync_changes(userId, sequence)`);
  // Per-resource pruning (quota mode, encrypted-note history purge).
  await run(`CREATE INDEX IF NOT EXISTS sync_changes_user_resource_idx ON sync_changes(userId, resourceType, resourceSyncId, sequence)`);
  for (const id of remindersGivenSyncIds.splice(0)) {
    const reminder = await get('SELECT * FROM reminders WHERE id = ?', [id]);
    if (reminder) await recordReminderSyncChange(reminder, 'upsert');
  }
  await binderSharing.init();
  await sharedOrganization.init();
  await backfillImportedNoteLabels();
  await run(`
    CREATE TABLE IF NOT EXISTS note_collaborator_rejoin_grants (
      noteId INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      grantedAt TEXT NOT NULL,
      PRIMARY KEY (noteId, userId)
    )
  `);
  if (!(await all('PRAGMA table_info(note_collaborator_rejoin_grants)')).some(column => column.name === 'access')) {
    await run(`ALTER TABLE note_collaborator_rejoin_grants ADD COLUMN access TEXT NOT NULL DEFAULT 'edit'`);
  }
  await run(`
    CREATE TABLE IF NOT EXISTS update_dismissals (
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      version TEXT NOT NULL,
      dismissedAt TEXT NOT NULL,
      forever INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (userId, version)
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS whats_new_dismissals (
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      version TEXT NOT NULL,
      dismissedAt TEXT NOT NULL,
      PRIMARY KEY (userId, version)
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      subscription TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  await run(`CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(userId)`);
  await run(`
    CREATE TABLE IF NOT EXISTS caldav_settings (
      userId INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      serverUrl TEXT NOT NULL DEFAULT '',
      calendarUrl TEXT NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS google_calendar_tokens (
      userId INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      clientId TEXT NOT NULL,
      clientSecret TEXT NOT NULL,
      accessToken TEXT,
      refreshToken TEXT,
      tokenExpiry TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS ai_action_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL,
      transcript TEXT NOT NULL,
      proposedPlanJson TEXT NOT NULL,
      executedPlanJson TEXT,
      status TEXT NOT NULL,
      createdAt TEXT NOT NULL
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS user_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'user')),
      tokenHash TEXT NOT NULL UNIQUE,
      invitedByUserId INTEGER NOT NULL,
      createdAt TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      acceptedAt TEXT,
      acceptedUserId INTEGER
    )
  `);
  await initNativeClientSchema({ run, get, all });
  await initOAuthTables({ run, all });
  await validateOidcOnlyConfiguration({ get });
  await browserSessions.init();
  await workspaceSync.init();
  await cleanImportedMetadata({ get, run, withDatabaseTransaction });
  await clearLegacyDefaultColours({ all, run, getAppSetting, setAppSetting, serverLwwStamp, recordNoteSyncChange });
  if (STORAGE_QUOTA_BYTES) {
    await run('CREATE INDEX IF NOT EXISTS sync_changes_resource_idx ON sync_changes(userId,resourceType,resourceSyncId,sequence)');
    await run(`DELETE FROM sync_changes WHERE sequence NOT IN
      (SELECT MAX(sequence) FROM sync_changes GROUP BY userId,resourceType,resourceSyncId)`);
  }
  await workspaceImport.init();
  await storageQuota.initialize(await databaseAllocation(db), [uploadDir, attachmentDir, takeoutTmpDir, path.join(dataDir, 'imports', 'workspaces')]);
  await workspaceImport.prune();
  if (await getAppSetting('rejoinGrantsOwnerRevocationFixed', '') !== '1') {
    await run('DELETE FROM note_collaborator_rejoin_grants');
    await setAppSetting('rejoinGrantsOwnerRevocationFixed', '1');
  }
  const originalAdminUserId = await getAppSetting('originalAdminUserId', '');
  if (!originalAdminUserId) {
    const firstUser = await get('SELECT id FROM users ORDER BY id LIMIT 1');
    if (firstUser) await setAppSetting('originalAdminUserId', String(firstUser.id));
  }
  if (MANAGED_HOSTING_ENABLED) await recordManagedUpdate();
}

// On a managed server the host updates Kept, so its users never see that a
// new version arrived. Note it at startup so the app can say so for a while.
async function recordManagedUpdate() {
  const last = await getAppSetting('last_run_version', '');
  const updated = last
    ? compareVersion(KEPT_VERSION, last) > 0
    // No record yet: an existing server starting the first release that keeps
    // one announces itself too. A brand-new server (no accounts) doesn't.
    : !!await get('SELECT id FROM users LIMIT 1');
  if (updated) await setAppSetting('updated_to', JSON.stringify({ version: KEPT_VERSION, at: new Date().toISOString() }));
  await setAppSetting('last_run_version', KEPT_VERSION);
}

const WHATS_NEW_DAYS = 7;
const RELEASE_VERSION = /^\d+(\.\d+){1,3}(-[0-9A-Za-z.-]+)?$/;

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase();
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    theme: user.theme || 'light',
    defaultNoteColor: user.defaultNoteColor || '',
    followSystemTheme: !!user.followSystemTheme,
    language: user.language || 'system',
    languagePreferencesSupported: true,
    avatarDataUrl: user.avatarDataUrl || '',
    avatarPreset: user.avatarPreset || 'cat',
    showPastReminders: !!user.showPastReminders,
    useTwentyFourHourTime: !!user.useTwentyFourHourTime,
    moveCompletedChecklistItemsToBottom: user.moveCompletedChecklistItemsToBottom !== 0,
    inheritSharedLabels: user.inheritSharedLabels !== 0,
    inheritSharedBinders: user.inheritSharedBinders !== 0,
    totpEnabled: !!user.totpEnabled,
    hasBackupCodes: !!user.totpBackupCodes,
    email: user.email || '',
    enabled: user.enabled !== undefined ? !!user.enabled : true,
    createdAt: user.createdAt,
    demoNotesCreatedAt: user.demoNotesCreatedAt || null
  };
}

function publicCollaborator(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarDataUrl: user.avatarDataUrl || '',
    avatarPreset: user.avatarPreset || 'cat',
    shareCount: user.shareCount || 0
  };
}

function randomHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function safeAttachmentExtension(file) {
  const mimeType = String(file?.mimetype || '').toLowerCase();
  const expectedExt = SAFE_ATTACHMENT_TYPES.get(mimeType);
  if (!expectedExt) return '';

  const originalExt = path.extname(String(file?.originalname || '')).toLowerCase();
  if (!originalExt || !SAFE_ATTACHMENT_EXTENSIONS.has(originalExt)) return '';
  if (mimeType !== 'text/plain' && originalExt !== expectedExt) return '';
  return originalExt;
}

function safeDownloadName(name) {
  const base = path.basename(String(name || 'attachment'));
  return base.replace(/[\r\n"]/g, '_') || 'attachment';
}

function attachmentPath(storedFilename) {
  const filename = path.basename(String(storedFilename || ''));
  const primary = path.join(attachmentDir, filename);
  if (fs.existsSync(primary)) return primary;
  return path.join(uploadDir, filename);
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function deleteAttachmentFilesForNote(noteId) {
  const attachments = await all('SELECT syncId, storedFilename FROM note_attachments WHERE noteId = ?', [noteId]);
  for (const attachment of attachments) {
    if (attachment.syncId) await run(`UPDATE native_upload_receipts SET state = 'deleted', updatedAt = ?
      WHERE resourceType = 'attachment' AND resourceSyncId = ? AND state = 'active'`, [new Date().toISOString(), attachment.syncId]);
  }
  for (const attachment of attachments) removeFileAfterCommit(attachmentPath(attachment.storedFilename));
}

function generateBackupCodes() {
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push(randomHex(4).toUpperCase());
  return codes;
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(String(password), salt, 120000, 32, 'sha256').toString('hex');
}

function randomAvatarPreset() {
  const presets = ['cat', 'fox', 'bunny', 'bear', 'panda', 'guinea-pig', 'capybara'];
  return presets[Math.floor(Math.random() * presets.length)];
}

// A session ends after this many days without being used. Each use moves the
// end date forward, at most once a day per session so requests don't all write.
const SESSION_TTL_DAYS = Number(process.env.KEPT_SESSION_TTL_DAYS || 90);
const SESSION_TTL_MS = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
const SESSION_RENEW_AFTER_MS = Math.min(24 * 60 * 60 * 1000, SESSION_TTL_MS / 2);
async function createSession(user) {
  const token = randomHex(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  await run(
    'INSERT INTO sessions (token, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)',
    [token, user.id, now.toISOString(), expiresAt]
  );
  return { token, user: publicUser(user) };
}

const browserSessions = createBrowserSessions({
  dataDir, run, get, resolveSessionFromToken, createSession, publicUser,
  ttlMs: SESSION_TTL_MS, renewAfterMs: SESSION_RENEW_AFTER_MS
});

const binderSharing = createBinderSharing({ run,get,all,appendSyncChange,serverLwwStamp,compareLwwStamp,broadcastRealtime,moveNoteToTopForUsers,recordAttachmentSyncChange,recordReminderSyncChange });

const sharedOrganization = createSharedNoteOrganization({ run, get, all, compareLwwStamp, serverLwwStamp,
  normalizeLabelsForUser, getAccessibleNote, recordNoteSyncChange, broadcastRealtime, withDatabaseTransaction, binderSharing });

const workspaceSync = createWorkspaceSync({ run, get, all, appendSyncChange, normalizeLwwStamp,
  compareLwwStamp, serverLwwStamp, publicUser, noteSyncSnapshot, enrichReminderResponse,
  parseLocationSavedPlacePayload, recordNoteSyncChange, updateNoteLabelReferencesForUser, withDatabaseTransaction, attachmentResponse, getAccessibleNote, sharedOrganization, binderSharing, broadcastRealtime, compactReceipts: !!STORAGE_QUOTA_BYTES });

const workspaceImport = createWorkspaceImport({ run,get,all,withDatabaseTransaction,dataDir,uploadDir,attachmentDir,
  workspaceSync,serverLwwStamp,applyNote:applySyncNoteMutation,applyReminder:applySyncReminderMutation,
  safeImageTypes:SAFE_IMAGE_TYPES,safeAttachmentExtension,safeDownloadName,recordAttachmentSyncChange,afterDatabaseCommit,afterDatabaseRollback,storageQuota,removeFileAfterCommit });


async function getAppSetting(key, defaultValue) {
  const row = await get('SELECT value FROM app_settings WHERE key = ?', [key]);
  return row ? row.value : defaultValue;
}

async function setAppSetting(key, value) {
  await run('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [key, String(value)]);
}

async function isOriginalAdminUser(userId) {
  const originalAdminUserId = Number(await getAppSetting('originalAdminUserId', '0'));
  return Number(userId) === originalAdminUserId;
}

async function deleteOwnedFilesForUser(userId) {
  const ownedNotes = await all('SELECT id FROM notes WHERE ownerUserId = ?', [userId]);
  for (const note of ownedNotes) {
    await deleteAttachmentFilesForNote(note.id);
    await deleteImageFilesForNote(note.id);
  }

  const unlinkedImages = await all('SELECT storedFilename FROM note_images WHERE ownerUserId = ? AND noteId IS NULL', [userId]);
  await run('DELETE FROM note_images WHERE ownerUserId = ? AND noteId IS NULL', [userId]);
  for (const row of unlinkedImages) {
    const filename = safeStoredImageFilename(row.storedFilename);
    if (!filename) continue;
    const stillUsed = await get('SELECT id FROM note_images WHERE storedFilename = ? LIMIT 1', [filename]);
    if (stillUsed) continue;
    await run(`UPDATE native_upload_receipts SET state = 'deleted', updatedAt = ?
      WHERE userId = ? AND resourceType = 'image' AND resourceSyncId = ? AND state = 'active'`, [new Date().toISOString(), userId, filename]);
    removeFileAfterCommit(path.join(uploadDir, filename));
  }
}

async function deleteUserAndOwnedData(userId) {
  await deleteOwnedFilesForUser(userId);
  await workspaceImport.removeForUser(userId);
  await run('DELETE FROM users WHERE id = ?', [userId]);
}

// Emails aren't unique in the database (older servers may already have
// duplicates), so new accounts are checked here, ignoring case (#209).
async function emailInUse(email) {
  return !!await get('SELECT id FROM users WHERE email IS NOT NULL AND LOWER(TRIM(email)) = ?', [String(email).trim().toLowerCase()]);
}

async function createUser({ username, displayName, password, role, email, enabled, totpSecret, totpBackupCodes }) {
  const cleanUsername = normalizeUsername(username);
  const cleanDisplayName = String(displayName || '').trim() || cleanUsername;
  const cleanPassword = String(password || '');
  const cleanEmail = email ? String(email).trim() : null;

  if (cleanUsername.length > 80 || cleanDisplayName.length > 160 || cleanPassword.length > 4096) throw Object.assign(new Error('Account details are too long.'), { status: 400 });
  if (cleanUsername.length < 3) {
    const error = new Error('Username must be at least 3 characters.');
    error.status = 400;
    throw error;
  }
  if (cleanPassword.length < 8) {
    const error = new Error('Password must be at least 8 characters.');
    error.status = 400;
    throw error;
  }
  if (cleanEmail && !validateEmail(cleanEmail)) {
    const error = new Error('Please enter a valid email address.');
    error.status = 400;
    throw error;
  }
  if (await get('SELECT id FROM users WHERE username = ? COLLATE NOCASE', [cleanUsername])) {
    throw Object.assign(new Error('That username is already taken.'), { status: 409 });
  }
  if (cleanEmail && await emailInUse(cleanEmail)) {
    throw Object.assign(new Error('An account with that email address already exists.'), { status: 409 });
  }

  const passwordSalt = randomHex(16);
  const passwordHash = hashPassword(cleanPassword, passwordSalt);
  const createdAt = new Date().toISOString();
  const isEnabled = enabled !== undefined ? (enabled ? 1 : 0) : 1;

  const hasTotp = !!totpSecret;
  const result = await run(
    `INSERT INTO users (username, displayName, role, passwordHash, passwordSalt, theme, followSystemTheme, avatarPreset, email, enabled, totpSecret, totpEnabled, totpBackupCodes, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [cleanUsername, cleanDisplayName, role, passwordHash, passwordSalt, 'light', 1, randomAvatarPreset(), cleanEmail, isEnabled, totpSecret || null, hasTotp ? 1 : 0, totpBackupCodes || null, createdAt]
  );
  return await get('SELECT * FROM users WHERE id = ?', [result.id]);
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

const PRIVATE_IMAGE_PREFIX = '/api/uploads/images/';

function safeStoredImageFilename(filename) {
  const clean = String(filename || '').trim();
  if (!/^(?:[0-9]+-[a-f0-9]{24}|import-[a-f0-9]{64})\.(png|jpe?g|gif|webp)$/i.test(clean)) return '';
  return clean;
}

function localImageFilenameFromUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('data:')) return '';
  let pathname = raw;
  try {
    pathname = new URL(raw, 'http://kept.local').pathname;
  } catch {}
  const match = pathname.match(/^(?:\/uploads\/|\/api\/uploads\/images\/)([^/?#]+)$/);
  if (!match) return '';
  try {
    return safeStoredImageFilename(decodeURIComponent(match[1]));
  } catch {
    return safeStoredImageFilename(match[1]);
  }
}

function canonicalImageUrl(value) {
  const filename = localImageFilenameFromUrl(value);
  return filename ? `${PRIVATE_IMAGE_PREFIX}${filename}` : value;
}

function canonicalizeNoteHtmlImages(html) {
  return String(html || '').replace(/(\bsrc=["'])([^"']+)(["'])/gi, (_match, before, src, after) => {
    return `${before}${canonicalImageUrl(src)}${after}`;
  });
}

function canonicalizeNoteImages(images) {
  return (Array.isArray(images) ? images : []).map(image => {
    if (!image || typeof image !== 'object') return image;
    return { ...image, dataUrl: canonicalImageUrl(image.dataUrl) };
  });
}

function appliedNoteLabels(labels) {
  const normalized = [];
  const seen = new Set();
  for (const label of Array.isArray(labels) ? labels : []) {
    const name = String(label?.name || '').trim();
    if (!name || label?.added !== true) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ id: label.id, ...(label.syncId ? {syncId:label.syncId} : {}), name, added: true });
  }
  return normalized;
}

const KNOWN_NOTE_FIELDS = new Set([
  'id', 'syncId', 'ownerUserId', 'noteTitle', 'noteBody', 'pinned', 'bgColor', 'bgImage',
  'checkBoxes', 'images', 'attachments', 'isCbox', 'labels', 'binder', 'locked', 'lockSalt', 'lockHash',
  'completedChecklistCollapsed', 'archived', 'trashed', 'trashedAt', 'sortOrder', 'createdAt', 'updatedAt',
  'lwwPhysicalMs', 'lwwLogical', 'lwwDeviceId', 'lwwOperationId', 'collaborators', 'ownerDisplayName',
  'ownerUsername', 'ownerAvatarDataUrl', 'ownerAvatarPreset', 'lastEditorUserId', 'lastEditorDisplayName',
  'isDemo', 'extraFields', 'sharedOrganization', 'sharedBinder', 'binderTargetId', 'encryptedContent'
]);

// ─── Encrypted notes (issue #27) ─────────────────────────────────────────
// A note locked with the E2E marker keeps its body and checklist only as an
// AES-GCM envelope that the app seals with a key derived (PBKDF2) from the
// note's passcode. The server never sees the passcode or the plaintext, and
// refuses to store plaintext content for such a note. The title, colour,
// labels and reminder schedules remain readable metadata. Images and attachment
// bytes are sealed on the device and uploaded as opaque .keptenc files; their
// names and media types live inside the envelope.
const E2E_LOCK_MARKER = 'e2e:v1';
const MAX_ENCRYPTED_CONTENT_CHARS = 48 * 1024 * 1024;
const ENCRYPTED_NOTE_SAVE_ERROR = 'This note is encrypted. Unlock it in Kept to save changes to its content.';
const ENCRYPTED_NOTE_STALE_ERROR = 'This note’s passcode was changed. Reopen the note to keep editing it.';

function isEncryptedLock(note) {
  return !!note?.locked && String(note.lockHash || '') === E2E_LOCK_MARKER;
}

function parseEncryptedEnvelope(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_ENCRYPTED_CONTENT_CHARS) return null;
  let envelope;
  try { envelope = JSON.parse(value); } catch { return null; }
  const base64Url = /^[A-Za-z0-9_-]+$/;
  if (!envelope || typeof envelope !== 'object' || envelope.v !== 1 || envelope.alg !== 'AES-GCM') return null;
  const kdf = envelope.kdf || {};
  if (kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256' || !Number.isInteger(kdf.iterations)
    || kdf.iterations < 100000 || kdf.iterations > 10000000) return null;
  if (typeof kdf.salt !== 'string' || !base64Url.test(kdf.salt) || kdf.salt.length < 16 || kdf.salt.length > 128) return null;
  // 12-byte IV as unpadded base64url.
  if (typeof envelope.iv !== 'string' || !base64Url.test(envelope.iv) || envelope.iv.length !== 16) return null;
  if (typeof envelope.ct !== 'string' || !base64Url.test(envelope.ct)) return null;
  // The note's random data key, wrapped with the passcode-derived key.
  const wrap = envelope.wrap || {};
  if (typeof wrap.iv !== 'string' || !base64Url.test(wrap.iv) || wrap.iv.length !== 16) return null;
  if (typeof wrap.ct !== 'string' || !base64Url.test(wrap.ct) || wrap.ct.length > 128) return null;
  const images = envelope.images === undefined ? [] : envelope.images;
  if (!Array.isArray(images) || images.length > 500 || images.some(name => !safeStoredImageFilename(name))) return null;
  // Sync IDs of the encrypted attachments (images and files) the content uses.
  const files = envelope.files === undefined ? [] : envelope.files;
  if (!Array.isArray(files) || files.length > 1000 || files.some(id => typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(id))) return null;
  // Counts key rotations (passcode changes); absent in the first version.
  const epoch = envelope.epoch === undefined ? 1 : envelope.epoch;
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > 1e9) return null;
  return { ...envelope, images, files, epoch };
}

// Applies the encryption rules to canonicalized note data before it is
// stored. `existing` is the stored row (updates) and `request` the fields the
// client actually sent. Returns an error to send instead of saving, or null.
async function applyNoteEncryption(noteData, { existing = null, request = {} } = {}) {
  if (!isEncryptedLock(noteData)) {
    // Older bundles only send the three lock fields. Accepting that request
    // would discard the only copy of the body and its wrapped file key.
    if (isEncryptedLock(existing)) {
      return { status: 409, error: 'Remove this encrypted lock using an updated Kept app. Its content and files must be restored together.' };
    }
    noteData.encryptedContent = '';
    return null;
  }
  const sentEnvelope = Object.prototype.hasOwnProperty.call(request, 'encryptedContent');
  const sentBody = Object.prototype.hasOwnProperty.call(request, 'noteBody')
    && (plainText(String(request.noteBody || '')).trim() || /<img\b/i.test(String(request.noteBody || '')));
  const sentChecklist = Array.isArray(request.checkBoxes) && request.checkBoxes.length > 0;
  // Plaintext edits without a fresh envelope would either be stored in the
  // clear or silently lost; refuse them so the client can tell the user.
  if (!sentEnvelope && (sentBody || sentChecklist)) return { status: 400, error: ENCRYPTED_NOTE_SAVE_ERROR };
  // Images (including drawings) are part of the encrypted content.
  if (Array.isArray(request.images) && request.images.length) return { status: 400, error: ENCRYPTED_NOTE_SAVE_ERROR };
  const envelope = sentEnvelope ? String(request.encryptedContent || '') : String(existing?.encryptedContent || noteData.encryptedContent || '');
  const parsed = parseEncryptedEnvelope(envelope);
  if (!parsed) return { status: 400, error: ENCRYPTED_NOTE_SAVE_ERROR };
  // The envelope must be sealed for the note's current lock. Only the owner
  // changes lockSalt (non-owners keep the stored one), and a passcode change
  // moves to a new key epoch. A device or collaborator still holding an
  // older key can't save over the rotation and silently restore the old
  // passcode. These never succeed on retry, hence 400.
  if (parsed.kdf.salt !== noteData.lockSalt) return { status: 400, error: ENCRYPTED_NOTE_STALE_ERROR };
  const stored = isEncryptedLock(existing) ? parseEncryptedEnvelope(existing.encryptedContent) : null;
  if (stored && parsed.epoch < stored.epoch) return { status: 400, error: ENCRYPTED_NOTE_STALE_ERROR };
  // A key/envelope transition must not make the old files disposable while
  // the replacement uploads are still pending or blocked by quota.
  if (existing?.id && sentEnvelope && parsed.files.length) {
    const rows = await all(`SELECT syncId FROM note_attachments WHERE noteId = ? AND syncId IN (${parsed.files.map(() => '?').join(',')})`,
      [existing.id, ...parsed.files]);
    const available = new Set(rows.map(row => row.syncId));
    if (parsed.files.some(id => !available.has(id))) return { status: 409, error: 'Encrypted files are still waiting to upload. The previous note and files have been kept.' };
  }
  noteData.encryptedContent = envelope;
  noteData.noteBody = '';
  noteData.checkBoxes = [];
  noteData.images = [];
  return null;
}

// What image linking should see for a note: for an encrypted note, the stored
// image files its envelope says the encrypted body uses.
function noteImageSource(noteData) {
  if (!isEncryptedLock(noteData)) return noteData;
  const envelope = parseEncryptedEnvelope(noteData.encryptedContent);
  const body = (envelope?.images || []).map(name => `<img src="${PRIVATE_IMAGE_PREFIX}${name}">`).join('');
  return { ...noteData, noteBody: body };
}

// Reminders used to copy the note's text into their own body. Once the note
// is encrypted, clear those copies and their older sync snapshots.
async function scrubLockedNoteReminders(noteId) {
  const reminders = await all("SELECT id FROM reminders WHERE noteId = ? AND COALESCE(body, '') != ''", [noteId]);
  for (const { id } of reminders) {
    const stamp = serverLwwStamp();
    await run(`UPDATE reminders SET body = NULL, updatedAt = ?, lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ?
      WHERE id = ?`, [new Date().toISOString(), stamp.physicalMs, stamp.logical, stamp.deviceId, stamp.operationId, id]);
    const reminder = await get('SELECT * FROM reminders WHERE id = ?', [id]);
    await recordReminderSyncChange(reminder, 'upsert');
    await purgePlaintextHistory(reminder.syncId, [reminder.userId], 'reminder');
  }
}

async function storeEncryptedContent(noteId, noteData) {
  await run('UPDATE notes SET encryptedContent = ? WHERE id = ?', [noteData.encryptedContent || '', noteId]);
  const envelope = isEncryptedLock(noteData) ? parseEncryptedEnvelope(noteData.encryptedContent) : null;
  await pruneEncryptedAttachments(noteId, envelope?.files || []);
}

// Encrypted attachments the note's content no longer uses (a replaced
// drawing, a removed image, or all of them once the lock is removed). The
// grace period keeps an upload whose envelope hasn't arrived yet: another
// device or collaborator, or an offline queue that sends the note first.
const ENCRYPTED_FILE_GRACE_MS = 60 * 60 * 1000;
async function pruneEncryptedAttachments(noteId, referencedSyncIds) {
  const referenced = new Set(referencedSyncIds);
  const cutoff = new Date(Date.now() - ENCRYPTED_FILE_GRACE_MS).toISOString();
  const rows = await all(`SELECT * FROM note_attachments WHERE noteId = ? AND lower(originalName) LIKE '%${ENCRYPTED_FILE_EXTENSION}'`, [noteId]);
  const stale = rows.filter(row => !referenced.has(row.syncId) && String(row.uploadedAt || '') < cutoff);
  if (!stale.length) return;
  const recipients = await getNoteRecipientIds(noteId);
  for (const row of stale) {
    const stamp = serverLwwStamp();
    await run(`UPDATE native_upload_receipts SET state = 'deleted', updatedAt = ?
      WHERE resourceType = 'attachment' AND resourceSyncId = ? AND state = 'active'`, [new Date().toISOString(), row.syncId]);
    await run('DELETE FROM note_attachments WHERE id = ?', [row.id]);
    await recordAttachmentSyncChange({ ...row, lwwPhysicalMs: stamp.physicalMs, lwwLogical: stamp.logical,
      lwwDeviceId: stamp.deviceId, lwwOperationId: stamp.operationId }, 'delete', recipients);
    removeFileAfterCommit(attachmentPath(row.storedFilename));
  }
}

// Once a note is encrypted, drop the older plaintext copies the server keeps
// for sync: earlier change-feed snapshots (only the newest per user is needed,
// as quota mode already does) and full payloads in operation receipts (they
// are recomputed when missing). Backups made earlier keep what they contain.
async function purgePlaintextHistory(syncId, userIds, resourceType = 'note') {
  if (!syncId) return;
  for (const userId of [...new Set((userIds || []).map(Number).filter(Boolean))]) {
    await run(`DELETE FROM sync_changes WHERE userId = ? AND resourceType = ? AND resourceSyncId = ?
      AND sequence < (SELECT MAX(sequence) FROM sync_changes WHERE userId = ? AND resourceType = ? AND resourceSyncId = ?)`,
    [userId, resourceType, syncId, userId, resourceType, syncId]);
    // _canonicalPayload tells a replay to rebuild `payload` from current state.
    await run(`UPDATE workspace_operations SET result = CASE
        WHEN json_type(result, '$.payload') IS NOT NULL
          THEN json_set(json_remove(result, '$.canonical', '$.payload'), '$._canonicalPayload', json('true'))
        ELSE json_remove(result, '$.canonical') END
      WHERE userId = ? AND json_valid(result) AND json_extract(result, '$.syncId') = ?
        AND (json_type(result, '$.canonical') IS NOT NULL OR json_type(result, '$.payload') IS NOT NULL)`, [userId, syncId]);
  }
}

function noteExtraFields(payload) {
  return Object.fromEntries(Object.entries(withoutTakeoutSourceFields(payload)).filter(([key]) => !KNOWN_NOTE_FIELDS.has(key)));
}

// A binder name sent through the API or MCP joins the owner's binder with
// the same name in any case, so "toronto apartments" can't become a second
// binder beside "Toronto Apartments". The app only offers existing names.
async function existingBinderName(userId, name) {
  if (!name) return name;
  const binder = await get('SELECT name FROM binders WHERE userId = ? AND lower(name) = lower(?) ORDER BY name = ? DESC LIMIT 1', [userId, name, name]);
  return binder?.name || name;
}

function canonicalizeNotePayload(payload) {
  const locked = !!payload.locked && !!payload.lockSalt && !!payload.lockHash;
  const content = sanitizeNoteContent(payload);
  return {
    ...content,
    ...(content.bgColor !== undefined ? { bgColor: noteColour(content.bgColor) } : {}),
    extraFields: { ...noteExtraFields(payload), pattern: content.pattern },
    noteBody: canonicalizeNoteHtmlImages(content.noteBody),
    images: canonicalizeNoteImages(content.images),
    labels: appliedNoteLabels(payload.labels || []),
    binder: String(payload.binder || '').trim().slice(0, 80),
    locked,
    lockSalt: locked ? String(payload.lockSalt || '').slice(0, 256) : '',
    lockHash: locked ? String(payload.lockHash || '').slice(0, 512) : '',
    // Validated and finalized per write by applyNoteEncryption.
    encryptedContent: typeof payload.encryptedContent === 'string' ? payload.encryptedContent : undefined
  };
}

// Created exactly once, right after the original administrator is set up,
// when managed-hosting metadata is configured. Idempotent via the
// 'managedWelcomeNoteCreated' app setting so retried/duplicated setup calls
// (or a restarted provisioning job) can't create it twice.
async function createManagedWelcomeNoteIfNeeded(user, baseUrl) {
  if (!MANAGED_HOSTING_ENABLED) return;
  await withDatabaseTransaction(async () => {
    if (await getAppSetting('managedWelcomeNoteCreated', '') === '1') return;
    const providerName = MANAGED_PROVIDER_NAME || 'your hosting provider';
    const provider = escapeHtml(providerName);
    const address = stripTrailingSlashes(baseUrl || '');
    const origin = escapeHtml(address);
    let serverName = address;
    try {
      serverName = new URL(address).hostname.split('.')[0] || address;
    } catch {}
    const name = escapeHtml(serverName);
    const parts = [
      '<p>Your Kept space is ready. Make yourself at home!</p>',
      '<h3>🌐 Your Kept address</h3>',
      `<p><a href="${origin}" target="_blank">${origin}</a></p>`,
      '<p>Use this address to open Kept in your browser or connect a mobile app.</p>',
      '<h3>📱 Take Kept with you</h3>',
      '<p><a href="https://apps.apple.com/ca/app/kept-notes/id6768974473" target="_blank">Get Kept for iPhone &amp; iPad</a><br>' +
        '<a href="https://play.google.com/store/apps/details?id=xyz.keepitkept.app" target="_blank">Get Kept for Android</a></p>',
      '<p>Connect to the Kept address above to keep your notes with you across devices.</p>',
      '<h3>👪 Share it with friends and family</h3>',
      '<p>Add people under <strong>Users</strong> in the menu (Add a user), and choose a username and password for each of them.</p>',
      `<p>On their phone, they install Kept, tap <strong>${provider}</strong>, then ` +
        `<strong>Joining someone else's ${provider}?</strong>, and enter your server's name: <strong>${name}</strong>. ` +
        'Then they sign in with the username and password you chose.</p>',
      '<h3>☁️ Your space, taken care of</h3>'
    ];
    if (STORAGE_QUOTA_BYTES) {
      const gib = Math.round(STORAGE_QUOTA_BYTES / (1024 * 1024 * 1024));
      parts.push(`<p>Your plan includes <strong>${gib} GB of storage</strong>.</p>`);
    }
    parts.push(`<p>Photos and attachments can be up to <strong>${MAX_FILE_BYTES / (1024 * 1024)} MiB each</strong>.</p>`);
    parts.push(`<p>${provider} handles server backups and updates automatically, so you can focus on your notes.</p>`);
    if (MANAGED_ACCOUNT_URL) {
      parts.push(`<p><a href="${escapeHtml(MANAGED_ACCOUNT_URL)}" target="_blank">Manage your subscription</a></p>`);
    }
    const now = new Date().toISOString();
    const syncId = `note-${crypto.randomUUID()}`;
    const result = await run(
      `INSERT INTO notes
        (ownerUserId, syncId, noteTitle, noteBody, bgColor, bgImage, checkBoxes, images, isCbox, labels, binder, extraFields, locked, lockSalt, lockHash, archived, trashed, trashedAt, sortOrder, createdAt, updatedAt, lastEditorUserId, isDemo)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        user.id, syncId, `Welcome to ${provider}!`, sanitizeNoteHtml(parts.join('')),
        '', '', '[]', '[]', 0, '[]', '', JSON.stringify({ linkPreviews: false }), 0, '', '', 0, 0, null, Date.now(), now, now, user.id, 0
      ]
    );
    await run('INSERT INTO user_pins(userId,noteId) VALUES(?,?)', [user.id,result.id]);
    await setAppSetting('managedWelcomeNoteId', String(result.id));
    await setAppSetting('managedWelcomeNoteCreated', '1');
    await recordNoteSyncChange(result.id, 'upsert', [user.id]);
    broadcastRealtime([user.id], { type: 'notes-changed' });
  });
}

// Starter notes arrive after setup. Keep their pinned example below the welcome
// note without imposing a permanent priority on subsequent user pins or reorders.
async function positionStarterBelowManagedWelcome(noteId, userId) {
  if (!MANAGED_HOSTING_ENABLED) return;
  const welcomeId = Number(await getAppSetting('managedWelcomeNoteId', ''));
  if (!welcomeId || welcomeId === noteId) return;
  const welcome = await getAccessibleNote(welcomeId, userId);
  if (!welcome || welcome.ownerUserId !== userId || !welcome.userPinned || welcome.trashed || welcome.archived) return;
  await run('INSERT OR REPLACE INTO user_note_positions(userId,noteId,sortOrder) VALUES(?,?,?)',
    [userId,noteId,Number(welcome.effectiveSortOrder || welcome.sortOrder) - 1]);
}

function imageMimeType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

function extractNoteImageFilenames(note) {
  const filenames = new Set();
  const body = String(note?.noteBody || '');
  for (const source of imageSources(body)) {
    const filename = localImageFilenameFromUrl(source);
    if (filename) filenames.add(filename);
  }
  for (const image of Array.isArray(note?.images) ? note.images : []) {
    const filename = localImageFilenameFromUrl(image?.dataUrl);
    if (filename) filenames.add(filename);
  }
  return [...filenames];
}

function dbNoteToApi(row) {
  row = sharedOrganization.project(row);
  const pinned = row.userPinned !== undefined ? row.userPinned : row.pinned;
  return sanitizeNoteContent({
    ...parseJson(row.extraFields || '{}', {}),
    id: row.id,
    syncId: row.syncId,
    ownerUserId: row.ownerUserId,
    noteTitle: row.noteTitle,
    noteBody: row.noteBody || '',
    pinned: Boolean(pinned),
    bgColor: row.bgColor || '',
    bgImage: row.bgImage || '',
    checkBoxes: parseJson(row.checkBoxes, []),
    images: parseJson(row.images || '[]', []),
    isCbox: Boolean(row.isCbox),
    sharedOrganization: row.sharedOrganization,
    sharedBinder: row.sharedBinder,
    labels: appliedNoteLabels(parseJson(row.labels, [])),
    binder: row.binder || '',
    locked: Boolean(row.locked),
    lockSalt: row.lockSalt || '',
    lockHash: row.lockHash || '',
    encryptedContent: row.encryptedContent || '',
    completedChecklistCollapsed: Boolean(row.completedChecklistCollapsed),
    archived: Boolean(row.archived),
    trashed: Boolean(row.trashed),
    trashedAt: row.trashedAt || '',
    sortOrder: Number(row.effectiveSortOrder || row.sortOrder || row.id || 0),
    viewOnly: Boolean(row.viewOnly),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lwwPhysicalMs: Number(row.lwwPhysicalMs || 0),
    lwwLogical: Number(row.lwwLogical || 0),
    lwwDeviceId: row.lwwDeviceId || 'server',
    lwwOperationId: row.lwwOperationId || '',
    collaborators: parseJson(row.collaborators || '[]', []),
    ownerDisplayName: row.ownerDisplayName || undefined,
    ownerUsername: row.ownerUsername || undefined,
    ownerAvatarDataUrl: row.ownerAvatarDataUrl || undefined,
    ownerAvatarPreset: row.ownerAvatarPreset || undefined,
    lastEditorUserId: row.lastEditorUserId || undefined,
    lastEditorDisplayName: row.lastEditorDisplayName || undefined,
    isDemo: Boolean(row.isDemo)
  });
}

function serverLwwStamp() {
  return {
    physicalMs: Date.now(),
    logical: 0,
    deviceId: 'server',
    operationId: crypto.randomUUID()
  };
}

function normalizeLwwStamp(value = {}) {
  const now = Date.now();
  const requested = Number(value.physicalMs || value.lwwPhysicalMs || now);
  const fiveMinutes = 5 * 60 * 1000;
  return {
    physicalMs: Math.max(now - fiveMinutes, Math.min(now + fiveMinutes, Number.isFinite(requested) ? requested : now)),
    logical: Math.max(0, Math.floor(Number(value.logical ?? value.lwwLogical ?? 0) || 0)),
    deviceId: String(value.deviceId || value.lwwDeviceId || 'unknown').slice(0, 160),
    operationId: String(value.operationId || value.lwwOperationId || crypto.randomUUID()).slice(0, 160)
  };
}

function rowLwwStamp(row = {}) {
  return {
    physicalMs: Number(row.lwwPhysicalMs || 0),
    logical: Number(row.lwwLogical || 0),
    deviceId: String(row.lwwDeviceId || ''),
    operationId: String(row.lwwOperationId || '')
  };
}

function compareLwwStamp(left, right) {
  const keys = ['physicalMs', 'logical'];
  for (const key of keys) {
    const delta = Number(left[key] || 0) - Number(right[key] || 0);
    if (delta) return delta;
  }
  const device = String(left.deviceId || '').localeCompare(String(right.deviceId || ''));
  if (device) return device;
  return String(left.operationId || '').localeCompare(String(right.operationId || ''));
}

async function appendSyncChange(userIds, resourceType, resourceSyncId, operation, payload, stamp) {
  if (STORAGE_QUOTA_BYTES && !databaseTransactionContext.getStore()?.active) {
    return withDatabaseTransaction(() => appendSyncChange(userIds, resourceType, resourceSyncId, operation, payload, stamp));
  }
  const changedAt = new Date().toISOString();
  for (const userId of [...new Set((userIds || []).map(Number).filter(Boolean))]) {
    await run(
      `INSERT INTO sync_changes
       (userId, resourceType, resourceSyncId, operation, payload, lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId, changedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        resourceType,
        resourceSyncId,
        operation,
        payload == null ? null : JSON.stringify(payload),
        stamp.physicalMs,
        stamp.logical,
        stamp.deviceId,
        stamp.operationId,
        changedAt
      ]
    );
    if (STORAGE_QUOTA_BYTES) {
      // Changes carry complete LWW snapshots. Keep the latest per resource,
      // including deletes, so even old cursors receive its current state.
      await run(`DELETE FROM sync_changes WHERE userId = ? AND resourceType = ? AND resourceSyncId = ?
        AND sequence < (SELECT MAX(sequence) FROM sync_changes WHERE userId = ? AND resourceType = ? AND resourceSyncId = ?)`,
      [userId,resourceType,resourceSyncId,userId,resourceType,resourceSyncId]);
    }
  }
}

// Positions are personal metadata, not content edits. Write the batch and its
// small change records in the caller's transaction; never reconcile sharing or
// serialize unchanged note bodies for a grid move.
async function saveNotePositions(userId, orderedRows, sparse = false, movedSyncId) {
  const base = Date.now();
  const positions = sparse ? notePositionsForOrder(orderedRows, base, movedSyncId) : orderedRows.map((row, index) => ({ id: row.id, syncId: row.syncId, sortOrder: base + orderedRows.length - index }));
  if (!positions.length) return positions;
  const json = JSON.stringify(positions), stamp = serverLwwStamp();
  await run(`INSERT OR REPLACE INTO user_note_positions(userId,noteId,sortOrder)
    SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.sortOrder') FROM json_each(?)`, [userId,json]);
  await run(`INSERT INTO sync_changes(userId,resourceType,resourceSyncId,operation,payload,lwwPhysicalMs,lwwLogical,lwwDeviceId,lwwOperationId,changedAt)
    SELECT ?,'notePosition',json_extract(value,'$.syncId'),'upsert',value,?,?,?,?,? FROM json_each(?)`,
    [userId,stamp.physicalMs,stamp.logical,stamp.deviceId,stamp.operationId,new Date().toISOString(),json]);
  // Each record is a complete position. Keep the latest for each note; content
  // snapshots remain independent, including for clients recovering old cursors.
  await run(`DELETE FROM sync_changes WHERE userId = ? AND resourceType = 'notePosition'
    AND sequence NOT IN (SELECT MAX(sequence) FROM sync_changes WHERE userId = ? AND resourceType = 'notePosition' GROUP BY resourceSyncId)`, [userId,userId]);
  return positions;
}

async function noteSyncSnapshot(noteId, userId) {
  const row = await getAccessibleNote(noteId, userId);
  if (!row) return null;
  row.collaboratorIds = (await all('SELECT userId FROM note_collaborators WHERE noteId = ?', [noteId]))
    .map(item => item.userId)
    .filter(Boolean)
    .join(',');
  await hydrateNoteUserFields([row], userId);
  const note = dbNoteToApi(row);
  const attachments = await all(
    `SELECT id, syncId, originalName, fileSize, mimeType, uploadedAt,
            lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId
     FROM note_attachments WHERE noteId = ? ORDER BY uploadedAt DESC`,
    [noteId]
  );
  note.attachments = attachments;
  return note;
}

async function recordNoteSyncChange(noteId, operation, recipientIds, deletedSnapshot) {
  const affected = operation === 'upsert' ? await binderSharing.reconcileNote(noteId) : [];
  const recipients = [...new Set([...(recipientIds || await getNoteRecipientIds(noteId)),...affected])];
  if (operation === 'upsert') {
    let encrypted = false;
    for (const userId of recipients) {
      const payload = await noteSyncSnapshot(noteId, userId);
      if (!payload?.syncId) continue;
      await appendSyncChange([userId], 'note', payload.syncId, operation, payload, rowLwwStamp(payload));
      if (isEncryptedLock(payload)) { encrypted = true; await purgePlaintextHistory(payload.syncId, [userId]); }
    }
    if (encrypted) await scrubLockedNoteReminders(noteId);
    return;
  }
  const payload = deletedSnapshot || null;
  const syncId = deletedSnapshot?.syncId;
  const stamp = deletedSnapshot ? rowLwwStamp(deletedSnapshot) : null;
  if (!syncId || !stamp) return;
  await appendSyncChange(recipients, 'note', syncId, operation, payload, stamp);
}

function notePreviewText(row) {
  const bodyText = plainText(row.noteBody || '');
  const checkBoxes = parseJson(row.checkBoxes || '[]', []);
  const checklistText = Array.isArray(checkBoxes)
    ? checkBoxes.map(item => plainText(item?.data || '')).filter(Boolean).join(' ')
    : '';
  return (bodyText || checklistText || '').slice(0, 280);
}

function noteLinkCount(row) {
  const urls = new Set();
  const addUrls = value => urlsOutsideCode(value).forEach(url => urls.add(url));
  addUrls(row.noteBody || '');
  const checkBoxes = parseJson(row.checkBoxes || '[]', []);
  if (Array.isArray(checkBoxes)) checkBoxes.forEach(item => addUrls(item?.data || ''));
  return urls.size;
}

function searchTextFromQuery(query) {
  return parseDateSearch(query).text
    .split(/\s+/)
    .filter(token => token &&
      !/^!i(?:m(?:a(?:g(?:e)?)?)?)?$/i.test(token) &&
      !/^!l(?:a(?:b(?:e(?:l(?::[a-z0-9_-]+)?)?)?)?)?$/i.test(token) &&
      !/^!label:[a-z0-9_-]+$/i.test(token) &&
      !/^!d(?:r(?:a(?:w(?:ing)?)?)?)?$/i.test(token) &&
      !/^!t(?:o(?:d(?:o)?)?)?$/i.test(token) &&
      !/^!a(?:t(?:t(?:a(?:c(?:h(?:m(?:e(?:n(?:t)?)?)?)?)?)?)?)?)?$/i.test(token) &&
      !/^!url?$/i.test(token)
    )
    .join(' ')
    .trim();
}

function searchTokensFromQuery(query) {
  return searchTextFromQuery(query)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s/:\-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function searchOperatorsFromQuery(query) {
  const operators = {
    hasImage: false,
    hasCheckbox: false,
    hasDrawing: false,
    hasAnyLabel: false,
    hasUrl: false,
    hasAttachment: false,
    labels: []
  };
  for (const token of String(query || '').toLowerCase().split(/\s+/).filter(Boolean)) {
    if (/^!i(?:m(?:a(?:g(?:e)?)?)?)?$/.test(token)) operators.hasImage = true;
    else if (/^!t(?:o(?:d(?:o)?)?)?$/.test(token)) operators.hasCheckbox = true;
    else if (/^!d(?:r(?:a(?:w(?:ing)?)?)?)?$/.test(token)) operators.hasDrawing = true;
    else if (/^!url?$/.test(token)) operators.hasUrl = true;
    else if (/^!a(?:t(?:t(?:a(?:c(?:h(?:m(?:e(?:n(?:t)?)?)?)?)?)?)?)?)?$/.test(token)) operators.hasAttachment = true;
    else if (/^!label:[a-z0-9_-]+$/.test(token)) operators.labels.push(token.slice('!label:'.length));
    else if (/^!l(?:a(?:b(?:e(?:l)?)?)?)?$/.test(token)) operators.hasAnyLabel = true;
  }
  return operators;
}

function noteOperatorWhere(operators, organizationVisible = false) {
  const labelField = organizationVisible ? 'visibleLabels' : 'labels';
  const clauses = [];
  const params = [];
  if (operators.hasImage) {
    clauses.push(`(
      COALESCE(bgImage, '') <> ''
      OR LOWER(COALESCE(noteBody, '')) LIKE '%<img%'
      OR (COALESCE(images, '') <> '' AND COALESCE(images, '') <> '[]' AND LOWER(COALESCE(images, '')) NOT LIKE '%"id":"drawing"%')
    `);
  }
  if (operators.hasCheckbox) clauses.push(`(isCbox = 1 OR (COALESCE(checkBoxes, '') <> '' AND COALESCE(checkBoxes, '') <> '[]'))`);
  if (operators.hasDrawing) clauses.push(`LOWER(COALESCE(images, '')) LIKE '%"id":"drawing"%'`);
  if (operators.hasAnyLabel) clauses.push(`COALESCE(${labelField}, '') <> '' AND COALESCE(${labelField}, '') <> '[]'`);
  if (operators.hasUrl) {
    clauses.push(`(
      LOWER(COALESCE(noteTitle, '')) LIKE '%http://%'
      OR LOWER(COALESCE(noteTitle, '')) LIKE '%https://%'
      OR LOWER(COALESCE(noteBody, '')) LIKE '%http://%'
      OR LOWER(COALESCE(noteBody, '')) LIKE '%https://%'
    )`);
  }
  if (operators.hasAttachment) clauses.push(`attachmentCount > 0`);
  for (const label of operators.labels) {
    clauses.push(`LOWER(REPLACE(COALESCE(${labelField}, ''), ' ', '-')) LIKE ?`);
    params.push(`%${label}%`);
  }
  return { clauses, params };
}

function noteSearchWhere(tokens, options = {}) {
  const labelField = options.organizationVisible ? 'visibleLabels' : 'labels';
  const binderField = options.organizationVisible ? 'visibleBinder' : 'binder';
  const params = [];
  const conditions = tokens.map(token => {
    const like = `%${token}%`;
    if (options.protectLockedContent) {
      params.push(like, like, like, like, like, like, like, like);
      return `(
        (locked = 1 AND (
          LOWER(COALESCE(noteTitle, '')) LIKE ?
          OR LOWER(COALESCE(${labelField}, '')) LIKE ?
          OR LOWER(COALESCE(${binderField}, '')) LIKE ?
        ))
        OR (locked = 0 AND (
          LOWER(COALESCE(noteTitle, '')) LIKE ?
          OR LOWER(COALESCE(noteBody, '')) LIKE ?
          OR LOWER(COALESCE(checkBoxes, '')) LIKE ?
          OR LOWER(COALESCE(${labelField}, '')) LIKE ?
          OR LOWER(COALESCE(attachmentNames, '')) LIKE ?
        ))
      )`;
    }
    params.push(like, like, like, like, like);
    return `(LOWER(COALESCE(noteTitle, '')) LIKE ?
      OR LOWER(COALESCE(noteBody, '')) LIKE ?
      OR LOWER(COALESCE(checkBoxes, '')) LIKE ?
      OR LOWER(COALESCE(${labelField}, '')) LIKE ?
      OR LOWER(COALESCE(attachmentNames, '')) LIKE ?)`;
  });
  return { clause: conditions.join(' AND '), params };
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cardNoteBody(row, previewText) {
  const body = row.noteBody || '';
  if (/<img\b/i.test(body)) return body;
  // Copy on a code card must include the whole snippet, not the clipped preview.
  if (/<pre\b[^>]*class=["'][^"']*\bkept-code\b/i.test(body)) return body;
  // Keep checklist markers and surrounding text together in card responses.
  if (row.isCbox && body.includes('kept-checklist-anchor')) return body;
  if (row.isCbox && !plainText(body).trim()) return '';
  if (body.length <= 12000) return body;
  return escapeHtml(previewText);
}

function cardSearchText(row) {
  row = sharedOrganization.project(row);
  if (row.locked) return [row.noteTitle || '', row.labels || '', row.binder || ''].join(' ');
  return [
    row.noteTitle || '',
    row.noteBody || '',
    row.checkBoxes || '',
    row.labels || '',
    row.binder || '',
    row.attachmentNames || ''
  ].join(' ');
}

function dbNoteToCard(row, options = {}) {
  row = sharedOrganization.project(row);
  const includeSearchText = !!options.includeSearchText;
  const locked = Boolean(row.locked);
  const pinned = row.userPinned !== undefined ? row.userPinned : row.pinned;
  const labels = appliedNoteLabels(parseJson(row.labels || '[]', []));
  const checkBoxes = parseJson(row.checkBoxes || '[]', []);
  const parsedImages = parseJson(row.images || '[]', []);
  const images = Array.isArray(parsedImages) ? parsedImages.filter(Boolean) : [];
  const previewText = locked ? '' : notePreviewText(row);
  return sanitizeNoteContent({
    id: row.id,
    syncId: row.syncId,
    ownerUserId: row.ownerUserId,
    noteTitle: row.noteTitle,
    noteBody: locked ? '' : cardNoteBody(row, previewText),
    searchText: includeSearchText ? escapeHtml(plainText(cardSearchText(row))) : undefined,
    previewText,
    linkCount: locked ? 0 : noteLinkCount(row),
    pinned: Boolean(pinned),
    bgColor: row.bgColor || '',
    bgImage: row.bgImage || '',
    pattern: parseJson(row.extraFields || '{}', {}).pattern || null,
    checkBoxes: locked ? [] : (Array.isArray(checkBoxes) ? checkBoxes.slice(0, 8) : []),
    images: locked ? [] : images,
    hasMoreImages: false,
    ...(parseJson(row.extraFields || '{}', {}).linkPreviews === false ? { linkPreviews: false } : {}),
    isCbox: Boolean(row.isCbox),
    labels,
    sharedOrganization: row.sharedOrganization,
    sharedBinder: row.sharedBinder,
    binder: row.binder || '',
    locked,
    lockSalt: row.lockSalt || '',
    lockHash: row.lockHash || '',
    completedChecklistCollapsed: Boolean(row.completedChecklistCollapsed),
    archived: Boolean(row.archived),
    trashed: Boolean(row.trashed),
    trashedAt: row.trashedAt || '',
    sortOrder: Number(row.effectiveSortOrder || row.sortOrder || row.id || 0),
    viewOnly: Boolean(row.viewOnly),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lwwPhysicalMs: Number(row.lwwPhysicalMs || 0),
    lwwLogical: Number(row.lwwLogical || 0),
    lwwDeviceId: row.lwwDeviceId || 'server',
    lwwOperationId: row.lwwOperationId || '',
    attachments: [],
    hasAttachments: Number(row.attachmentCount || 0) > 0,
    attachmentCount: Number(row.attachmentCount || 0),
    collaborators: parseJson(row.collaborators || '[]', []),
    ownerDisplayName: row.ownerDisplayName || undefined,
    ownerUsername: row.ownerUsername || undefined,
    ownerAvatarDataUrl: row.ownerAvatarDataUrl || undefined,
    ownerAvatarPreset: row.ownerAvatarPreset || undefined,
    lastEditorUserId: row.lastEditorUserId || undefined,
    lastEditorDisplayName: row.lastEditorDisplayName || undefined,
    isDemo: Boolean(row.isDemo),
    isCardPreview: true
  });
}

function noteSummaryFromRow(row) {
  row = sharedOrganization.project(row);
  const locked = Boolean(row.locked);
  const checkBoxes = parseJson(row.checkBoxes || '[]', []);
  const labels = appliedNoteLabels(parseJson(row.labels || '[]', []));
  const collaboratorIds = row.collaboratorIds
    ? String(row.collaboratorIds).split(',').map(Number).filter(Boolean)
    : [];
  const hasChecklist = Array.isArray(checkBoxes) && checkBoxes.length > 0;
  const hasDrawing = String(row.images || '').includes('"id":"drawing"') || String(row.images || '').includes('"id": "drawing"');
  return {
    id: row.id,
    title: row.noteTitle || '',
    bodyPreview: locked ? '' : notePreviewText(row),
    type: hasDrawing ? 'drawing' : (row.isCbox || hasChecklist ? 'todo' : 'text'),
    labels,
    sharedOrganization: row.sharedOrganization,
    sharedBinder: row.sharedBinder,
    binder: row.binder || '',
    locked: Boolean(row.locked),
    lockSalt: row.lockSalt || '',
    lockHash: row.lockHash || '',
    checklistPreview: !locked && hasChecklist ? checkBoxes.slice(0, 6).map(item => ({
      id: item.id,
      data: plainText(item.data || ''),
      done: !!item.done
    })) : [],
    updatedAt: row.updatedAt,
    ownerUserId: row.ownerUserId,
    collaboratorUserIds: collaboratorIds
  };
}

async function accessibleNoteSummaryRows(userId, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 50);
  const query = String(options.query || '').trim();
  const dateSearch = parseDateSearch(query);
  if (dateSearch.invalid) return [];
  const noteId = Number(options.noteId || 0);
  const searchTokens = searchTokensFromQuery(query);
  const searchWhere = noteSearchWhere(searchTokens, { protectLockedContent: !!options.protectLockedContent, organizationVisible: true });
  const whereClauses = [];
  const params = [userId, userId, userId, userId];

  if (dateSearch.range) {
    whereClauses.push('julianday(createdAt) >= julianday(?) AND julianday(createdAt) < julianday(?)');
    params.push(dateSearch.range.start.toISOString(), dateSearch.range.end.toISOString());
  }

  if (noteId) {
    whereClauses.push('id = ?');
    params.push(noteId);
  }
  if (searchWhere.clause) {
    whereClauses.push(searchWhere.clause);
    params.push(...searchWhere.params);
  }
  const extraWhere = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

  return await all(
    `WITH accessible_notes AS (
      SELECT notes.*, ${sharedOrganization.fields(userId)},
             COALESCE(pos.sortOrder, notes.sortOrder, notes.id) AS effectiveSortOrder,
             CASE WHEN user_pins.noteId IS NOT NULL THEN 1 ELSE 0 END AS userPinned,
             ${viewOnlySql('access')} AS viewOnly,
             (SELECT GROUP_CONCAT(nc.userId) FROM note_collaborators nc WHERE nc.noteId = notes.id) AS collaboratorIds,
             (SELECT GROUP_CONCAT(na.originalName, ' ') FROM note_attachments na WHERE na.noteId = notes.id) AS attachmentNames
      FROM notes
      LEFT JOIN user_pins ON user_pins.noteId = notes.id AND user_pins.userId = ?
      LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
      LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
      WHERE notes.ownerUserId = ? OR access.userId IS NOT NULL
    )
    SELECT * FROM accessible_notes
    ${extraWhere}
    ORDER BY updatedAt DESC, id DESC
    LIMIT ?`,
    [...params, limit]
  );
}

async function accessibleNoteSummaries(userId, options = {}) {
  const rows = await accessibleNoteSummaryRows(userId, options);
  return rows.map(noteSummaryFromRow);
}

const SMART_ACTION_TYPES = new Set([
  'create_text_note',
  'create_todo_note',
  'append_to_note',
  'add_checklist_items',
  'add_labels',
  'set_reminder',
  'share_note',
  'archive_note',
  'trash_note'
]);

const NOTE_TARGET_ACTION_TYPES = new Set([
  'append_to_note',
  'add_checklist_items',
  'add_labels',
  'share_note',
  'archive_note',
  'trash_note'
]);

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

function actionNoteId(action) {
  return Number(action.noteId || action.targetNoteId || action.targetId || 0);
}

function resolveActionNoteId(action, state) {
  return action.noteId || state.lastCreatedNoteId || null;
}

function actionText(action) {
  return String(action.text ?? action.body ?? action.content ?? action.noteBody ?? '').trim();
}

function actionTitle(action) {
  return String(action.title ?? action.noteTitle ?? '').trim();
}

function actionChecklistItems(action) {
  return asArray(action.items ?? action.checklistItems ?? action.todos).map(item => {
    if (typeof item === 'string') return item.trim();
    return String(item?.data ?? item?.text ?? item?.title ?? '').trim();
  }).filter(Boolean);
}

function actionLabelNames(action) {
  return asArray(action.labels ?? action.labelNames ?? action.names).map(label => {
    if (typeof label === 'string') return label.trim();
    return String(label?.name ?? '').trim();
  }).filter(Boolean);
}

function actionUserIds(action) {
  return asArray(action.userIds ?? action.users ?? action.collaboratorUserIds ?? action.shareWithUserIds)
    .map(user => Number(typeof user === 'object' ? user?.id : user))
    .filter(Boolean);
}

function normalizeAction(action) {
  let type = String(action?.type || '').trim();
  if (['archive', 'archiveNote'].includes(type)) type = 'archive_note';
  if (['trash', 'trashNote'].includes(type)) type = 'trash_note';
  const normalized = { ...action, type };
  if (actionNoteId(action)) normalized.noteId = actionNoteId(action);
  const title = actionTitle(action);
  if (title) normalized.title = title;
  const text = actionText(action);
  if (text) normalized.text = text;
  const checklistItems = actionChecklistItems(action);
  if (checklistItems.length) normalized.items = checklistItems;
  const labelNames = actionLabelNames(action);
  if (labelNames.length) normalized.labels = labelNames;
  const userIds = actionUserIds(action);
  if (userIds.length) normalized.userIds = userIds;
  if (action.dueAtUtc || action.dueAt || action.datetime || action.dateTime) {
    normalized.dueAtUtc = String(action.dueAtUtc || action.dueAt || action.datetime || action.dateTime);
  }
  const location = action.location && typeof action.location === 'object' ? action.location : {};
  const locationName = firstDefined(action.locationName, action.location_name, action.triggerLocationName, location.displayName, location.name, location.address);
  const latitude = firstDefined(action.latitude, action.lat, location.latitude, location.lat);
  const longitude = firstDefined(action.longitude, action.lng, action.lon, location.longitude, location.lng, location.lon);
  const radiusMeters = firstDefined(action.radiusMeters, action.radius_meters, action.radius, location.radiusMeters, location.radius_meters, location.radius);
  const locationTrigger = firstDefined(action.locationTrigger, action.location_trigger, action.triggerType, location.locationTrigger, location.triggerType);
  if (locationName) normalized.locationName = String(locationName);
  if (latitude != null) normalized.latitude = Number(latitude);
  if (longitude != null) normalized.longitude = Number(longitude);
  if (radiusMeters != null) normalized.radiusMeters = Number(radiusMeters);
  if (locationTrigger) normalized.locationTrigger = normalizeLocationTrigger(locationTrigger);
  if (action.timezone) normalized.timezone = String(action.timezone);
  if (action.repeatRule) normalized.repeatRule = String(action.repeatRule);
  if (action.createMissingLabels !== undefined) normalized.createMissingLabels = !!action.createMissingLabels;
  return normalized;
}

function isLocationReminderAction(action) {
  return action?.latitude != null
    && action?.longitude != null
    && action?.locationName
    && action?.locationTrigger;
}

function reminderNoteTextFromTranscript(transcript) {
  return String(transcript || '')
    .replace(/\b(can you|please|could you)\b/gi, ' ')
    .replace(/\b(remind me|reminder|set a reminder|create a reminder)\b/gi, ' ')
    .replace(/\b(today|tomorrow|tonight|this evening|this morning|this afternoon)\b/gi, ' ')
    .replace(/\b(at|by|around)\s+\d{1,2}(?::\d{2})?\s*(am|pm)?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\s*to\s+/i, '')
    .trim();
}

function fallbackReminderNoteText(action, transcript) {
  return action.text || action.title || reminderNoteTextFromTranscript(transcript) || String(transcript || '').trim() || 'Reminder';
}

function normalizeActionPlan(actionPlan, transcript = '') {
  const input = actionPlan && typeof actionPlan === 'object' ? actionPlan : {};
  const rawActions = Array.isArray(input.actions) ? input.actions.map(normalizeAction) : [];
  const actions = [];
  let createdNoteAvailable = false;
  for (const action of rawActions) {
    if (action.type === 'set_reminder' && !action.noteId && !createdNoteAvailable) {
      const noteText = fallbackReminderNoteText(action, transcript);
      actions.push({
        type: 'create_text_note',
        title: action.title || noteText,
        text: action.text || noteText
      });
      createdNoteAvailable = true;
    }
    actions.push(action);
    if (action.type === 'create_text_note' || action.type === 'create_todo_note') {
      createdNoteAvailable = true;
    }
  }
  const confidence = ['low', 'medium', 'high'].includes(input.confidence) ? input.confidence : 'medium';
  return {
    summary: String(input.summary || '').trim(),
    confidence,
    requiresConfirmation: !!input.requiresConfirmation,
    actions,
    unresolvedQuestions: asArray(input.unresolvedQuestions).map(String).filter(Boolean)
  };
}

function actionRequiresCreatedNote(action) {
  return !action.noteId && (
    NOTE_TARGET_ACTION_TYPES.has(action.type) ||
    action.type === 'set_reminder'
  );
}

function selectedActionsWithDependencies(actions, selected) {
  if (!selected) return actions;
  const expanded = new Set(selected);
  let latestCreateIndex = null;
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    if (expanded.has(index) && actionRequiresCreatedNote(action) && latestCreateIndex !== null) {
      expanded.add(latestCreateIndex);
    }
    if (action.type === 'create_text_note' || action.type === 'create_todo_note') {
      latestCreateIndex = index;
    }
  }
  return actions.filter((_action, index) => expanded.has(index));
}

async function findOrCreateLabelForUser(userId, rawName) {
  const name = String(rawName || '').trim();
  if (!name) {
    const error = new Error('Label name is required.');
    error.status = 400;
    throw error;
  }
  const existing = await get('SELECT id, name FROM labels WHERE userId = ? AND lower(name) = lower(?)', [userId, name]);
  if (existing) return { ...existing, created: false };
  const result = await run('INSERT INTO labels (name, userId) VALUES (?, ?)', [name, userId]);
  return { id: result.id, name, created: true };
}

async function normalizeLabelsForUser(userId, rawLabels) {
  const normalized = [];
  const seen = new Set();
  let changed = false;

  for (const rawLabel of rawLabels || []) {
    const rawName = String(rawLabel?.name || '').trim();
    if (!rawName) {
      changed = true;
      continue;
    }

    const key = rawName.toLowerCase();
    if (seen.has(key)) {
      changed = true;
      continue;
    }
    seen.add(key);

    const label = await findOrCreateLabelForUser(userId, rawName);
    const added = rawLabel?.added !== false;
    const nextLabel = { id: label.id, name: label.name, added };
    normalized.push(nextLabel);

    if (rawLabel?.id !== nextLabel.id || rawLabel?.name !== nextLabel.name || rawLabel?.added !== nextLabel.added) {
      changed = true;
    }
  }

  return { labels: normalized, changed };
}

async function backfillImportedNoteLabels() {
  const rows = await all(
    `SELECT id, ownerUserId, labels
     FROM notes
     WHERE ownerUserId IS NOT NULL
       AND labels IS NOT NULL
       AND labels <> ''
       AND labels <> '[]'`
  );

  for (const row of rows) {
    const rawLabels = parseJson(row.labels || '[]', []);
    if (!Array.isArray(rawLabels) || !rawLabels.length) continue;

    const { labels, changed } = await normalizeLabelsForUser(row.ownerUserId, rawLabels);
    if (!changed) continue;

    const lww = serverLwwStamp();
    await run(
      `UPDATE notes
       SET labels = ?, lastEditorUserId = COALESCE(lastEditorUserId, ownerUserId),
           lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ?
       WHERE id = ?`,
      [JSON.stringify(labels), lww.physicalMs, lww.logical, lww.deviceId, lww.operationId, row.id]
    );
    await recordNoteSyncChange(row.id, 'upsert', [row.ownerUserId]);
  }
}

async function findLabelForUser(userId, rawName) {
  const name = String(rawName || '').trim();
  if (!name) return null;
  return await get('SELECT id, name FROM labels WHERE userId = ? AND lower(name) = lower(?)', [userId, name]);
}

async function validateKeptActionPlan(userId, transcript, actionPlan) {
  const normalizedPlan = normalizeActionPlan(actionPlan, transcript);
  const errors = [];
  const warnings = [];
  const noteCache = new Map();
  let risky = normalizedPlan.requiresConfirmation || normalizedPlan.confidence === 'low' || normalizedPlan.actions.length > 1;

  if (!String(transcript || '').trim()) warnings.push('Transcript is empty.');
  if (!normalizedPlan.summary) warnings.push('Plan summary is empty.');
  if (!Array.isArray(actionPlan?.actions)) errors.push('actions must be an array.');
  if (!normalizedPlan.actions.length) errors.push('At least one action is required.');

  let createdNoteAvailable = false;
  for (let index = 0; index < normalizedPlan.actions.length; index += 1) {
    const action = normalizedPlan.actions[index];
    const label = `actions[${index}]`;
    if (!SMART_ACTION_TYPES.has(action.type)) {
      errors.push(`${label}.type is not supported.`);
      continue;
    }

    if (NOTE_TARGET_ACTION_TYPES.has(action.type) && !action.noteId && !createdNoteAvailable) {
      errors.push(`${label}.noteId is required unless a previous action creates a note.`);
    }
    if (action.type === 'set_reminder' && !action.noteId && !createdNoteAvailable) {
      errors.push(`${label}.noteId is required unless a previous action creates a note.`);
    }
    if (['append_to_note'].includes(action.type) && !action.text) errors.push(`${label}.text is required.`);
    if (action.type === 'create_text_note' && !action.title && !action.text) errors.push(`${label}.title or text is required.`);
    if (action.type === 'create_todo_note' && !action.items?.length) errors.push(`${label}.items are required.`);
    if (action.type === 'add_checklist_items' && !action.items?.length) errors.push(`${label}.items are required.`);
    if (action.type === 'add_labels' && !action.labels?.length) errors.push(`${label}.labels are required.`);
    if (action.type === 'set_reminder' && !action.dueAtUtc && !isLocationReminderAction(action)) {
      risky = true;
      warnings.push(`${label}.dueAtUtc is missing; ask for a reminder time before executing.`);
      if (!normalizedPlan.unresolvedQuestions.includes('When should Kept remind you?')) {
        normalizedPlan.unresolvedQuestions.push('When should Kept remind you?');
      }
    }
    if (action.type === 'share_note') {
      risky = true;
      if (!action.userIds?.length) errors.push(`${label}.userIds are required.`);
    }

    if (action.noteId && !noteCache.has(action.noteId)) {
      noteCache.set(action.noteId, await getAccessibleNote(action.noteId, userId));
    }
    let note = action.noteId ? noteCache.get(action.noteId) : null;
    if (action.type === 'share_note' && action.noteId && createdNoteAvailable && (!note || note.ownerUserId !== userId)) {
      warnings.push(`${label}.noteId was ignored because a previous action creates the note to share.`);
      delete action.noteId;
      note = null;
    }
    if (action.noteId && !note) errors.push(`${label}.noteId is not accessible.`);
    if ((action.type === 'append_to_note' || action.type === 'add_checklist_items') && note?.viewOnly) {
      errors.push(`${label}.noteId is view only.`);
    }
    if (action.type === 'share_note' && note && note.ownerUserId !== userId) {
      errors.push(`${label}.noteId must be owned by you to share it.`);
    }
    if ((action.type === 'archive_note' || action.type === 'trash_note') && note && note.ownerUserId !== userId) {
      errors.push(`${label}.noteId must be owned by you to ${action.type === 'archive_note' ? 'archive' : 'trash'} it.`);
    }

    if (action.type === 'share_note') {
      for (const userIdTarget of action.userIds || []) {
        const user = await get('SELECT id FROM users WHERE id = ? AND enabled = 1', [userIdTarget]);
        if (!user) errors.push(`${label}.userIds contains an unknown user: ${userIdTarget}.`);
        if (userIdTarget === userId) warnings.push(`${label}.userIds includes the current user; it will be ignored.`);
      }
    }

    if (action.type === 'add_labels' && !action.createMissingLabels) {
      for (const labelName of action.labels || []) {
        const existingLabel = await findLabelForUser(userId, labelName);
        if (!existingLabel) errors.push(`${label}.labels contains an unknown label: ${labelName}.`);
      }
    }

    if (action.type === 'set_reminder' && action.dueAtUtc) {
      const due = new Date(action.dueAtUtc);
      if (Number.isNaN(due.getTime())) errors.push(`${label}.dueAtUtc must be a valid date.`);
      else action.dueAtUtc = due.toISOString();
    }
    if (action.type === 'set_reminder' && isLocationReminderAction(action)) {
      if (!Number.isFinite(Number(action.latitude))) errors.push(`${label}.latitude must be a valid number.`);
      if (!Number.isFinite(Number(action.longitude))) errors.push(`${label}.longitude must be a valid number.`);
      action.latitude = Number(action.latitude);
      action.longitude = Number(action.longitude);
      action.locationTrigger = action.locationTrigger === 'leave' ? 'leave' : 'arrive';
      if (action.radiusMeters != null) action.radiusMeters = Number(action.radiusMeters);
      if (action.radiusMeters != null && (!Number.isFinite(action.radiusMeters) || action.radiusMeters <= 0)) {
        errors.push(`${label}.radiusMeters must be a positive number.`);
      }
    }

    if (action.type === 'create_text_note' || action.type === 'create_todo_note') {
      createdNoteAvailable = true;
    }
  }

  normalizedPlan.requiresConfirmation = risky;
  return {
    valid: errors.length === 0,
    ok: errors.length === 0,
    errors,
    warnings,
    normalizedPlan,
    requiresConfirmation: normalizedPlan.requiresConfirmation
  };
}

async function insertAiActionHistory(userId, transcript, proposedPlan, executedPlan, status) {
  await run(
    `INSERT INTO ai_action_history (userId, transcript, proposedPlanJson, executedPlanJson, status, createdAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      userId,
      String(transcript || ''),
      JSON.stringify(proposedPlan || null),
      executedPlan ? JSON.stringify(executedPlan) : null,
      status,
      new Date().toISOString()
    ]
  );
}

async function smartCreateNote(userId, action, options = {}) {
  const now = new Date().toISOString();
  const isTodo = action.type === 'create_todo_note';
  const labels = [];
  for (const name of action.labels || []) {
    const label = await findOrCreateLabelForUser(userId, name);
    labels.push({ id: label.id, name: label.name, added: true });
    if (label.created) options.createdLabelIds?.add(label.id);
  }
  const checkBoxes = isTodo
    ? (action.items || []).map((item, index) => ({ id: Date.now() + index, data: item, done: false }))
    : [];
  const content = sanitizeNoteContent({ noteTitle: action.title, noteBody: action.text, checkBoxes });
  const result = await run(
    `INSERT INTO notes
	     (ownerUserId, noteTitle, noteBody, bgColor, bgImage, checkBoxes, images, isCbox, labels, binder, archived, trashed, trashedAt, sortOrder, createdAt, updatedAt, lastEditorUserId, isDemo)
	     VALUES (?, ?, ?, ?, '', ?, '[]', ?, ?, '', 0, 0, NULL, ?, ?, ?, ?, 0)`,
	    [
	      userId,
	      content.noteTitle,
	      content.noteBody,
	      noteColour(String(action.bgColor ?? (await get('SELECT defaultNoteColor FROM users WHERE id = ?', [userId]))?.defaultNoteColor ?? '')),
	      JSON.stringify(content.checkBoxes),
      isTodo ? 1 : 0,
      JSON.stringify(labels),
      Date.now(),
      now,
      now,
      userId
    ]
  );
  return result.id;
}

async function smartAppendToNote(userId, noteId, text) {
  const note = await getAccessibleNote(noteId, userId);
  if (!note) throw new Error(`Note ${noteId} is not accessible.`);
  if (note.viewOnly) throw new Error(`Note ${noteId} is view only.`);
  // Writing here would put plaintext into an encrypted note.
  if (isEncryptedLock(note)) throw new Error(`Note ${noteId} is encrypted; unlock it in Kept to add to it.`);
  const separator = note.noteBody && String(note.noteBody).trim() ? '<br>' : '';
  const nextBody = sanitizeNoteHtml(`${note.noteBody || ''}${separator}${escapeHtml(text)}`);
  await run('UPDATE notes SET noteBody = ?, updatedAt = ?, lastEditorUserId = ? WHERE id = ?', [
    nextBody,
    new Date().toISOString(),
    userId,
    noteId
  ]);
  await syncNoteImagesForNote(noteId, note.ownerUserId, { noteBody: nextBody, images: parseJson(note.images || '[]', []) });
}

async function smartAddChecklistItems(userId, noteId, items) {
  const note = await getAccessibleNote(noteId, userId);
  if (!note) throw new Error(`Note ${noteId} is not accessible.`);
  if (note.viewOnly) throw new Error(`Note ${noteId} is view only.`);
  // Writing here would put plaintext into an encrypted note.
  if (isEncryptedLock(note)) throw new Error(`Note ${noteId} is encrypted; unlock it in Kept to add to it.`);
  const current = parseJson(note.checkBoxes || '[]', []);
  const base = Math.max(Date.now(), ...current.map(row => Number(row.id) + 1).filter(Number.isSafeInteger));
  const listId = current.at(-1)?.listId;
  const next = [
    ...current,
    ...items.map((item, index) => ({ id: base + index, ...(listId ? { listId } : {}), data: sanitizeNoteHtml(item), done: false }))
  ];
  await run('UPDATE notes SET checkBoxes = ?, isCbox = 1, updatedAt = ?, lastEditorUserId = ? WHERE id = ?', [
    JSON.stringify(next),
    new Date().toISOString(),
    userId,
    noteId
  ]);
}

async function smartAddLabels(userId, noteId, labelNames, createdLabelIds, createMissingLabels = false) {
  const note = await getAccessibleNote(noteId, userId);
  if (!note) throw new Error(`Note ${noteId} is not accessible.`);
  if (note.ownerUserId !== userId) throw new Error(`Only the note owner can change labels for note ${noteId}.`);
  const labels = parseJson(note.labels || '[]', []);
  const byName = new Map(labels.map(label => [String(label.name || '').toLowerCase(), label]));
  for (const name of labelNames) {
    const label = createMissingLabels
      ? await findOrCreateLabelForUser(userId, name)
      : await findLabelForUser(userId, name);
    if (!label) throw new Error(`Label does not exist: ${name}`);
    if (createMissingLabels && label.created) createdLabelIds.add(label.id);
    const key = label.name.toLowerCase();
    if (!byName.has(key)) {
      const entry = { id: label.id, name: label.name, added: true };
      labels.push(entry);
      byName.set(key, entry);
    }
  }
  await run('UPDATE notes SET labels = ?, updatedAt = ?, lastEditorUserId = ? WHERE id = ?', [
    JSON.stringify(labels),
    new Date().toISOString(),
    userId,
    noteId
  ]);
}

async function smartSetReminder(userId, action, fallbackNoteId) {
  const noteId = action.noteId || fallbackNoteId || null;
  if (noteId) {
    const note = await getAccessibleNote(Number(noteId), userId);
    if (!note) throw new Error(`Note ${noteId} is not accessible.`);
  }
  const now = new Date().toISOString();
  const dueAtUtc = action.dueAtUtc ? new Date(action.dueAtUtc).toISOString() : null;
  const locationName = action.locationName ? String(action.locationName) : null;
  const latitude = action.latitude != null ? Number(action.latitude) : null;
  const longitude = action.longitude != null ? Number(action.longitude) : null;
  const radiusMeters = action.radiusMeters != null ? Number(action.radiusMeters) : (locationName ? 120 : null);
  const locationTrigger = action.locationTrigger === 'leave' ? 'leave' : 'arrive';
  const existing = noteId ? await get('SELECT * FROM reminders WHERE noteId = ? AND userId = ?', [noteId, userId]) : null;
  const timezone = action.timezone || 'UTC';
  const repeatRule = normalizeRepeatRule(action.repeatRule);
  const nextSchedule = { dueAtUtc, timezone, repeatRule };
  const scheduleChanged = existing ? reminderScheduleDefinitionChanged(existing, nextSchedule) : false;
  const scheduleVersion = existing ? Number(existing.scheduleVersion || 1) + (scheduleChanged ? 1 : 0) : 1;
  const scheduleAnchorAtUtc = scheduleChanged ? dueAtUtc : (existing?.scheduleAnchorAtUtc || existing?.dueAtUtc || dueAtUtc);
  // A sync id and stamp like any other reminder, so the phone apps' synced
  // copies receive it (recordReminderSyncChange below needs both).
  const stamp = serverLwwStamp();
  const reminder = await get(
    `INSERT INTO reminders
       (noteId, userId, dueAtUtc, timezone, repeatRule, status, title, body, imageUrl, locationName, latitude, longitude, radiusMeters, locationTrigger, scheduleVersion, scheduleAnchorAtUtc, createdAt, updatedAt, syncId, lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(userId, noteId) DO UPDATE SET
       userId = excluded.userId,
       syncId = COALESCE(NULLIF(reminders.syncId, ''), excluded.syncId),
       dueAtUtc = excluded.dueAtUtc,
       timezone = excluded.timezone,
       repeatRule = excluded.repeatRule,
       status = 'pending',
       title = excluded.title,
       body = excluded.body,
       imageUrl = excluded.imageUrl,
       locationName = excluded.locationName,
       latitude = excluded.latitude,
       longitude = excluded.longitude,
       radiusMeters = excluded.radiusMeters,
       locationTrigger = excluded.locationTrigger,
       scheduleAnchorAtUtc = CASE
         WHEN reminders.dueAtUtc IS NOT excluded.dueAtUtc OR reminders.timezone IS NOT excluded.timezone OR reminders.repeatRule IS NOT excluded.repeatRule
         THEN excluded.scheduleAnchorAtUtc ELSE COALESCE(reminders.scheduleAnchorAtUtc, reminders.dueAtUtc) END,
       scheduleVersion = reminders.scheduleVersion + CASE
         WHEN reminders.dueAtUtc IS NOT excluded.dueAtUtc OR reminders.timezone IS NOT excluded.timezone OR reminders.repeatRule IS NOT excluded.repeatRule
         THEN 1 ELSE 0 END,
       updatedAt = excluded.updatedAt,
       lwwPhysicalMs = excluded.lwwPhysicalMs,
       lwwLogical = excluded.lwwLogical,
       lwwDeviceId = excluded.lwwDeviceId,
       lwwOperationId = excluded.lwwOperationId
     RETURNING *`,
    [
      noteId || null,
      userId,
      dueAtUtc,
      timezone,
      repeatRule,
      plainText(action.title) || null,
      plainText(action.text) || null,
      String(action.imageUrl || '') || null,
      locationName,
      latitude,
      longitude,
      radiusMeters,
      locationTrigger,
      scheduleVersion,
      scheduleAnchorAtUtc,
      now,
      now,
      `reminder-${crypto.randomUUID()}`,
      stamp.physicalMs,
      stamp.logical,
      stamp.deviceId,
      stamp.operationId
    ]
  );
  const saved = reminder || await get('SELECT * FROM reminders WHERE id = ?', [existing?.id]);
  await recordReminderSyncChange(saved, 'upsert');
  return saved;
}

async function smartShareNote(userId, noteId, userIds) {
  const note = await getOwnedNote(noteId, userId);
  if (!note) throw new Error(`Note ${noteId} is not owned by you.`);
  const previousRecipients = await getNoteRecipientIds(noteId);
  for (const targetUserId of new Set(userIds.filter(id => id !== userId))) {
    const exists = await get('SELECT id FROM users WHERE id = ? AND enabled = 1', [targetUserId]);
    if (!exists) throw new Error(`User ${targetUserId} does not exist.`);
    await run(
      `INSERT INTO note_collaborators (noteId, userId, createdAt,directShare) VALUES (?, ?, ?,1)
       ON CONFLICT(noteId,userId) DO UPDATE SET directShare = 1`,
      [noteId, targetUserId, new Date().toISOString()]
    );
  }
  return previousRecipients;
}

async function setOwnedNoteLifecycleState(userId, noteId, updates) {
  const note = await getOwnedNote(noteId, userId);
  if (!note) throw new Error(`Note ${noteId} is not owned by you.`);
  const now = new Date().toISOString();
  const next = {
    archived: updates.archived === undefined ? !!note.archived : !!updates.archived,
    trashed: updates.trashed === undefined ? !!note.trashed : !!updates.trashed
  };
  const trashedAt = nextTrashedAt(note, next);
  await run(
    'UPDATE notes SET archived = ?, trashed = ?, trashedAt = ?, updatedAt = ?, lastEditorUserId = ? WHERE id = ?',
    [next.archived ? 1 : 0, next.trashed ? 1 : 0, trashedAt, now, userId, noteId]
  );
  return {
    noteId,
    archived: next.archived,
    trashed: next.trashed,
    trashedAt: trashedAt || '',
    updatedAt: now
  };
}

async function executeSmartAction(userId, action, state) {
  const result = { type: action.type, ok: true };
  if (action.type === 'create_text_note' || action.type === 'create_todo_note') {
    const noteId = await smartCreateNote(userId, action, state);
    state.createdNoteIds.push(noteId);
    state.lastCreatedNoteId = noteId;
    result.noteId = noteId;
    return result;
  }
  if (action.type === 'append_to_note') {
    const noteId = resolveActionNoteId(action, state);
    await smartAppendToNote(userId, noteId, action.text);
    state.updatedNoteIds.add(noteId);
    result.noteId = noteId;
    return result;
  }
  if (action.type === 'add_checklist_items') {
    const noteId = resolveActionNoteId(action, state);
    await smartAddChecklistItems(userId, noteId, action.items || []);
    state.updatedNoteIds.add(noteId);
    result.noteId = noteId;
    return result;
  }
  if (action.type === 'add_labels') {
    const noteId = resolveActionNoteId(action, state);
    await smartAddLabels(userId, noteId, action.labels || [], state.createdLabelIds, !!action.createMissingLabels);
    state.updatedNoteIds.add(noteId);
    result.noteId = noteId;
    return result;
  }
  if (action.type === 'set_reminder') {
    const reminder = await smartSetReminder(userId, action, state.lastCreatedNoteId);
    state.reminderIds.push(reminder.id);
    state.remindersToSync.push(reminder);
    if (reminder.noteId) state.updatedNoteIds.add(reminder.noteId);
    result.reminderId = reminder.id;
    result.noteId = reminder.noteId || null;
    return result;
  }
  if (action.type === 'share_note') {
    const noteId = resolveActionNoteId(action, state);
    const previousRecipients = await smartShareNote(userId, noteId, action.userIds || []);
    state.updatedNoteIds.add(noteId);
    state.shareBroadcasts.push({ noteId, previousRecipients });
    result.noteId = noteId;
    result.userIds = (action.userIds || []).filter(id => id !== userId);
    return result;
  }
  if (action.type === 'archive_note') {
    const noteId = resolveActionNoteId(action, state);
    const status = await setOwnedNoteLifecycleState(userId, noteId, { archived: true, trashed: false });
    state.updatedNoteIds.add(noteId);
    return { ...result, ...status };
  }
  if (action.type === 'trash_note') {
    const noteId = resolveActionNoteId(action, state);
    const status = await setOwnedNoteLifecycleState(userId, noteId, { archived: false, trashed: true });
    state.updatedNoteIds.add(noteId);
    return { ...result, ...status };
  }
  throw new Error(`Unsupported action type: ${action.type}`);
}

async function syncSmartReminderIntegrations(userId, reminders) {
  if (!reminders.length) return;
  const enrichedReminders = await enrichReminderResponses(reminders);
  const caldav = await get('SELECT * FROM caldav_settings WHERE userId = ? AND enabled = 1', [userId]);
  for (const reminder of enrichedReminders) {
    if (caldav) pushReminderToCaldav(caldav, reminder).catch(err => console.error('CalDAV push failed:', err.message));
    gcalPushReminder(userId, reminder).catch(err => console.error('GCal push failed:', err.message));
  }
}

function encodeNotesCursor(row) {
  if (!row) return null;
  const pinned = row.userPinned !== undefined ? row.userPinned : row.pinned;
  return Buffer.from(JSON.stringify({
    pinned: Number(pinned || 0),
    sortOrder: Number(row.effectiveSortOrder || row.sortOrder || row.id || 0),
    viewOnly: Boolean(row.viewOnly),
    id: Number(row.id)
  })).toString('base64url');
}

function decodeNotesCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    const pinned = Number(parsed.pinned || 0);
    const sortOrder = Number(parsed.sortOrder);
    const id = Number(parsed.id);
    if (!Number.isFinite(pinned) || !Number.isFinite(sortOrder) || !Number.isFinite(id)) return null;
    return { pinned, sortOrder, id };
  } catch {
    return null;
  }
}

async function cleanupUnusedLabels(userId, candidateIds = []) {
  if (!Array.isArray(candidateIds) || !candidateIds.length) return;
  try {
    const notes = await all('SELECT labels FROM notes WHERE ownerUserId = ? UNION ALL SELECT labels FROM user_note_organization WHERE userId = ?', [userId,userId]);
    const usedLabelNames = new Set();
    notes.forEach(note => {
      const labels = parseJson(note.labels, []);
      labels.forEach(l => {
        if (l.name) usedLabelNames.add(l.name);
      });
    });

    const allLabels = await all(
      `SELECT id, name FROM labels
       WHERE userId = ? AND id IN (${candidateIds.map(() => '?').join(',')})`,
      [userId, ...candidateIds]
    );
    for (const label of allLabels) {
      if (!usedLabelNames.has(label.name)) {
        await run('DELETE FROM labels WHERE id = ?', [label.id]);
      }
    }
  } catch (error) {
    console.error('Failed to cleanup labels:', error);
  }
}

async function updateNoteLabelReferencesForUser(userId, labelId, labelValue, options = {}) {
  await sharedOrganization.renameLabel(userId, labelId, labelValue, options.oldName, options.stamp);
  const oldName = String(options.oldName || '').trim().toLowerCase();
  const rows = await all('SELECT id, labels FROM notes WHERE ownerUserId = ?', [userId]);
  const recipientIds = new Set([userId]);
  const changedNoteIds = [];
  const now = new Date().toISOString();

  for (const row of rows) {
    let changed = false;
    let labels = parseJson(row.labels, []);
    if (!Array.isArray(labels)) labels = [];

    if (labelValue === '') {
      const nextLabels = labels.filter(label => {
        const sameId = Number(label?.id) === Number(labelId);
        const sameOldName = oldName && String(label?.name || '').trim().toLowerCase() === oldName;
        return !(sameId || sameOldName);
      });
      changed = nextLabels.length !== labels.length;
      labels = nextLabels;
    } else {
      labels = labels.map(label => {
        const sameId = Number(label?.id) === Number(labelId);
        const sameOldName = oldName && String(label?.name || '').trim().toLowerCase() === oldName;
        if (!sameId && !sameOldName) return label;
        changed = true;
        return { ...label, id: labelId, name: labelValue };
      });
    }

    if (!changed) continue;
    await run('UPDATE notes SET labels = ?, updatedAt = ? WHERE id = ?', [JSON.stringify(labels), now, row.id]);
    changedNoteIds.push(row.id);
    const noteRecipients = await getNoteRecipientIds(row.id);
    noteRecipients.forEach(noteUserId => recipientIds.add(noteUserId));
    await recordNoteSyncChange(row.id, 'upsert', [...noteRecipients]);
  }

  return { recipientIds, changedNoteIds };
}

function noteToParams(note) {
  return [
    String(note.noteTitle || ''),
    String(note.noteBody || ''),
    note.pinned ? 1 : 0,
    String(note.bgColor || ''),
    String(note.bgImage || ''),
    JSON.stringify(note.checkBoxes || []),
    JSON.stringify(note.images || []),
    note.isCbox ? 1 : 0,
    JSON.stringify(note.labels || []),
    note.archived ? 1 : 0,
    note.trashed ? 1 : 0
  ];
}

function nextTrashedAt(previous, next) {
  if (!next.trashed) return null;
  return previous?.trashed ? (previous.trashedAt || new Date().toISOString()) : new Date().toISOString();
}

function trashExpirationCutoff() {
  return new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
}

async function purgeExpiredTrashedNotes() {
  const expired = await all('SELECT * FROM notes WHERE trashed = 1 AND trashedAt IS NOT NULL AND trashedAt <= ?', [trashExpirationCutoff()]);
  for (const note of expired) {
    const recipients = await getNoteRecipientIds(note.id);
    const stamp = serverLwwStamp();
    await recordDependentSyncDeletesForNote(note.id, recipients);
    await deleteAttachmentFilesForNote(note.id);
    await deleteImageFilesForNote(note.id);
    await run('DELETE FROM notes WHERE id = ?', [note.id]);
    await broadcastNoteChange(note.id, 'deleted', recipients, {
      deletedSnapshot: {
        syncId: note.syncId || `note-${crypto.randomUUID()}`,
        lwwPhysicalMs: stamp.physicalMs,
        lwwLogical: stamp.logical,
        lwwDeviceId: stamp.deviceId,
        lwwOperationId: stamp.operationId
      }
    });
  }
}

let trashPurgeRunning = false;
let lastTrashPurgeAt = 0;
function scheduleTrashPurgeIfStale() {
  const now = Date.now();
  if (trashPurgeRunning || now - lastTrashPurgeAt < 60 * 60 * 1000) return;
  trashPurgeRunning = true;
  lastTrashPurgeAt = now;
  setTimeout(() => {
    purgeExpiredTrashedNotes()
      .catch(error => console.error('[Trash purge] failed:', error))
      .finally(() => { trashPurgeRunning = false; });
  }, 10000).unref?.();
}

async function syncNoteImagesForNote(noteId, ownerUserId, note) {
  if (!noteId || !ownerUserId) return;
  const filenames = extractNoteImageFilenames(note);
  const wanted = new Set(filenames);
  const linked = await all('SELECT * FROM note_images WHERE noteId = ?', [noteId]);
  const linkedByFilename = new Map(linked.map(row => [row.storedFilename, row]));
  for (const row of linked) {
    if (wanted.has(row.storedFilename)) continue;
    await run('DELETE FROM note_images WHERE id = ?', [row.id]);
    const stillUsed = await get('SELECT id FROM note_images WHERE storedFilename = ? LIMIT 1', [row.storedFilename]);
    if (stillUsed) continue;
    await run(`UPDATE native_upload_receipts SET state = 'deleted', updatedAt = ?
      WHERE resourceType = 'image' AND resourceSyncId = ? AND state = 'active'`, [new Date().toISOString(), row.storedFilename]);
    const filename = safeStoredImageFilename(row.storedFilename);
    if (filename) removeFileAfterCommit(path.join(uploadDir, filename));
  }
  for (const filename of filenames) {
    const filePath = path.join(uploadDir, filename);
    let stats = null;
    try {
      stats = fs.statSync(filePath);
    } catch {
      continue;
    }
    const existingLinked = linkedByFilename.get(filename);
    if (existingLinked) {
      await run('UPDATE note_images SET fileSize = ?, mimeType = ? WHERE id = ?', [stats.size, imageMimeType(filename), existingLinked.id]);
      continue;
    }
    const existingUnlinked = await get(
      'SELECT id FROM note_images WHERE storedFilename = ? AND noteId IS NULL AND ownerUserId = ? ORDER BY id LIMIT 1',
      [filename, ownerUserId]
    );
    if (existingUnlinked) {
      await run(
        'UPDATE note_images SET noteId = ?, fileSize = ?, mimeType = ? WHERE id = ?',
        [noteId, stats.size, imageMimeType(filename), existingUnlinked.id]
      );
    } else {
      const receipt = await get(`SELECT operationId FROM native_upload_receipts
        WHERE userId = ? AND resourceType = 'image' AND resourceSyncId = ? AND state = 'active'`, [ownerUserId, filename]);
      await run(
        `INSERT OR IGNORE INTO note_images
         (noteId, ownerUserId, storedFilename, originalName, fileSize, mimeType, uploadedAt, uploadOperationId)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [noteId, ownerUserId, filename, filename, stats.size, imageMimeType(filename), new Date().toISOString(), receipt?.operationId || null]
      );
    }
  }
}

async function deleteImageFilesForNote(noteId) {
  const rows = await all('SELECT storedFilename, ownerUserId FROM note_images WHERE noteId = ?', [noteId]);
  await run('DELETE FROM note_images WHERE noteId = ?', [noteId]);
  for (const row of rows) {
    const filename = safeStoredImageFilename(row.storedFilename);
    if (!filename) continue;
    const stillUsed = await get('SELECT id FROM note_images WHERE storedFilename = ? LIMIT 1', [filename]);
    if (stillUsed) continue;
    await run(`UPDATE native_upload_receipts SET state = 'deleted', updatedAt = ?
      WHERE userId = ? AND resourceType = 'image' AND resourceSyncId = ? AND state = 'active'`, [new Date().toISOString(), row.ownerUserId, filename]);
    removeFileAfterCommit(path.join(uploadDir, filename));
  }
}

async function backfillExistingNoteImages() {
  const rows = await all('SELECT id, ownerUserId, noteBody, images FROM notes WHERE ownerUserId IS NOT NULL');
  for (const row of rows) {
    const note = {
      noteBody: canonicalizeNoteHtmlImages(row.noteBody || ''),
      images: canonicalizeNoteImages(parseJson(row.images || '[]', []))
    };
    await syncNoteImagesForNote(row.id, row.ownerUserId, note);
    if (note.noteBody !== (row.noteBody || '') || JSON.stringify(note.images) !== (row.images || '[]')) {
      await run('UPDATE notes SET noteBody = ?, images = ? WHERE id = ?', [note.noteBody, JSON.stringify(note.images), row.id]);
    }
  }
}

async function runStartupMaintenance() {
  const imageBackfillCompleted = await getAppSetting('noteImagesBackfillCompleted', '');
  if (!imageBackfillCompleted) {
    await backfillExistingNoteImages();
    await setAppSetting('noteImagesBackfillCompleted', new Date().toISOString());
  }

  const now = new Date().toISOString();
  await run(
    `UPDATE notes
     SET trashedAt = COALESCE(updatedAt, createdAt, ?)
     WHERE trashed = 1 AND trashedAt IS NULL`,
    [now]
  );
  await run('UPDATE notes SET trashedAt = NULL WHERE trashed = 0');
  await purgeExpiredTrashedNotes();
}

function scheduleStartupMaintenance() {
  setTimeout(() => {
    runStartupMaintenance()
      .catch(error => console.error('[Startup maintenance] failed:', error));
  }, 5000).unref?.();
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

// JSON/empty write routes must commit before acknowledging success. Holding the
// database queue for the whole handler also makes their permission checks atomic.
function databaseRoute(handler) {
  return asyncRoute(async (req, res) => {
    const send = res.send, end = res.end;
    let reply;
    const rejected = Symbol('rejected response');
    res.send = (...args) => { reply = () => send.apply(res, args); return res; };
    res.end = (...args) => { reply = () => end.apply(res, args); return res; };
    try {
      await withDatabaseTransaction(async () => {
        await handler(req, res);
        if (res.statusCode >= 400) throw rejected;
      });
    } catch (error) {
      if (error !== rejected) throw error;
    } finally {
      res.send = send;
      res.end = end;
    }
    if (reply) reply();
  });
}

// ─── Rate limiting ─────────────────────────────────────────────────────────
const { rateLimit, prune: pruneRateLimits } = createRequestLimits();
setInterval(pruneRateLimits, 60_000).unref?.();

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, key: 'login' });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, key: 'register' });
const setupLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, key: 'setup' });
const oauthRegistrationLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, key: 'oauth-register' });
const oauthAuthorizationLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, key: 'oauth-authorize' });
const inviteLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, key: 'invite' });
const inviteAcceptLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, key: 'invite-accept' });
const credentialChangeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, key: 'credential-change', perUser: true });
const backupLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 6, key: 'backup', perUser: true });
const importLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 6, key: 'takeout-import', perUser: true });
const previewLimiter = rateLimit({ windowMs: 60 * 1000, max: 600, key: 'outbound-preview', perUser: true });
const integrationLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, key: 'integration-test', perUser: true });
const oauthTokenLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, key: 'oauth-token' });

const totpFailures = new Map(); // userId -> { count, lockedUntil }
function checkTotpLock(userId) {
  const entry = totpFailures.get(userId);
  if (entry?.lockedUntil && entry.lockedUntil > Date.now()) {
    return Math.ceil((entry.lockedUntil - Date.now()) / 1000);
  }
  return 0;
}
function recordTotpFailure(userId) {
  const entry = totpFailures.get(userId) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= 5) {
    entry.lockedUntil = Date.now() + 15 * 60 * 1000;
    entry.count = 0;
  }
  totpFailures.set(userId, entry);
}
function clearTotpFailures(userId) { totpFailures.delete(userId); }

async function resolveSessionFromToken(token) {
  if (!token) return null;
  const now = Date.now();
  const session = await get(
    `SELECT users.*, sessions.expiresAt AS sessionExpiresAt FROM sessions
     JOIN users ON users.id = sessions.userId
     WHERE sessions.token = ? AND users.enabled = 1
       AND (sessions.expiresAt IS NULL OR sessions.expiresAt > ?)`,
    [token, new Date(now).toISOString()]
  );
  const expires = Date.parse(session?.sessionExpiresAt || '');
  // Renew a session that's been used, and bring one in if the server's
  // session length was shortened since it was last renewed.
  if (Number.isFinite(expires) && (expires < now + SESSION_TTL_MS - SESSION_RENEW_AFTER_MS || expires > now + SESSION_TTL_MS)) {
    session.sessionExpiresAt = new Date(now + SESSION_TTL_MS).toISOString();
    await run('UPDATE sessions SET expiresAt = ? WHERE token = ?', [session.sessionExpiresAt, token]);
  }
  return session;
}

function mcpTokenHash(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

async function resolveMcpToken(token) {
  if (String(token || '').startsWith('kept_oauth_')) {
    return await resolveOAuthAccessToken(token, { get });
  }
  if (!String(token || '').startsWith('kept_mcp_')) return null;
  return await get(
    `SELECT users.*, mcp_tokens.id AS mcpTokenId, mcp_tokens.tokenPrefix
     FROM mcp_tokens
     JOIN users ON users.id = mcp_tokens.userId
     WHERE mcp_tokens.tokenHash = ? AND users.enabled = 1 AND users.mcpEnabled = 1`,
    [mcpTokenHash(token)]
  );
}

function isAllowedMcpApiRequest(method, requestPath) {
  const pathOnly = String(requestPath || '').split('?')[0];
  const rules = [
    ['GET', /^\/api\/mcp\/(?:status|locked-notes\/\d+\/unlock)$/],
    ['GET', /^\/api\/(?:oauth\/me|labels|users\/search|notes|notes\/search|reminders)$/],
    ['GET', /^\/api\/(?:notes\/\d+|notes\/\d+\/collaborators|attachments\/\d+|uploads\/images\/[^/]+)$/],
    ['POST', /^\/api\/(?:labels|labels\/find-or-create|notes|reminders|uploads\/images)$/],
    ['POST', /^\/api\/(?:notes\/\d+\/attachments|notes\/\d+\/checklist-items|notes\/\d+\/collaborators\/rejoin|mcp\/locked-notes\/\d+\/unlock)$/],
    ['PUT', /^\/api\/notes\/\d+(?:\/collaborators)?$/],
    ['PATCH', /^\/api\/(?:notes\/\d+|notes\/\d+\/checklist-items\/\d+|reminders\/\d+|labels\/\d+)$/],
    ['DELETE', /^\/api\/(?:notes\/\d+|notes\/\d+\/attachments\/\d+|notes\/\d+\/checklist-items\/\d+|reminders\/\d+|labels\/\d+)$/]
  ];
  return rules.some(([allowedMethod, pattern]) => method === allowedMethod && pattern.test(pathOnly));
}

function hasOAuthScope(access, scope) {
  return String(access?.oauthScope || '').split(/\s+/).includes(scope);
}

function sendAuthenticationRequired(req, res) {
  const origin = stripTrailingSlashes(process.env.BASE_URL || `${req.protocol}://${req.get('host')}`);
  res.set('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api"`);
  return res.status(401).json({ error: 'Authentication required.' });
}

function auditExternalRequest(req, res) {
  if (!req.mcpToken || req.method === 'GET') return;
  res.on('finish', () => {
    const table = req.mcpToken.type === 'oauth' ? 'oauth_audit_events' : 'mcp_audit_events';
    const idColumn = req.mcpToken.type === 'oauth' ? 'grantId' : 'mcpTokenId';
    run(
      `INSERT INTO ${table} (userId, ${idColumn}, method, path, status, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [req.user.id, req.mcpToken.id, req.method, req.path, res.statusCode, new Date().toISOString()]
    ).catch(() => undefined);
  });
}

function trackExternalAccessUse(access) {
  const now = new Date().toISOString();
  if (access.oauthClientId) {
    return run('UPDATE oauth_grants SET lastUsedAt = ? WHERE id = ?', [now, access.oauthGrantId]);
  }
  return run('UPDATE mcp_tokens SET lastUsedAt = ? WHERE id = ?', [now, access.mcpTokenId]);
}

async function requireAuth(req, res, next) {
  if (Object.prototype.hasOwnProperty.call(req.query, 'token')) return sendAuthenticationRequired(req, res);
  const perfAuthStart = process.hrtime.bigint();
  try {
    const header = req.header('authorization') || '';
    // An explicit header must never fall back to cookie authentication.
    req.browserAuth = !header && !!req.session?.token;
    const token = header ? (header.startsWith('Bearer ') ? header.slice(7) : '') : req.session?.token || '';

    if (!token) return sendAuthenticationRequired(req, res);

    let session = await resolveSessionFromToken(token);
    let mcpAccess = null;
    if (!session) mcpAccess = await resolveMcpToken(token);
    if (!session && !mcpAccess) return sendAuthenticationRequired(req, res);
    if (mcpAccess && !isAllowedMcpApiRequest(req.method, req.originalUrl || req.path)) {
      return res.status(403).json({ error: 'This endpoint is not available to external access tokens.' });
    }
    if (mcpAccess?.oauthClientId) {
      if (!oauthTokenCanCallApi(mcpAccess, req)) {
        return res.status(403).json({ error: 'This OAuth token was issued for a different protected resource.' });
      }
      const requiredScope = ['GET', 'HEAD'].includes(req.method) ? 'kept.read' : 'kept.write';
      if (!hasOAuthScope(mcpAccess, requiredScope)) {
        res.set('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${requiredScope}"`);
        return res.status(403).json({ error: `This OAuth token does not have the ${requiredScope} scope.` });
      }
    }

    session = session || mcpAccess;

    req.user = session;
    req.token = token;
    if (mcpAccess) {
      res.set('Cache-Control', 'private, no-store');
      req.mcpToken = mcpAccess.oauthClientId
        ? { id: mcpAccess.oauthGrantId, type: 'oauth', prefix: mcpAccess.oauthClientId }
        : { id: mcpAccess.mcpTokenId, type: 'mcp', prefix: mcpAccess.tokenPrefix };
      req.mcpCapabilities = {
        allowLockedNotes: !!mcpAccess.mcpAllowLockedNotes,
        allowPermanentDelete: !!mcpAccess.mcpAllowPermanentDelete
      };
      auditExternalRequest(req, res);
      trackExternalAccessUse(mcpAccess).catch(() => undefined);
    }
    if (req.path === '/api/notes' || req.path === '/api/admin/update-status') {
      const authMs = Number(process.hrtime.bigint() - perfAuthStart) / 1e6;
      console.log(`[KeptPerf:server] auth ${req.method} ${req.path} ${authMs.toFixed(1)}ms`);
    }
    if (req.browserAuth) return browserSessions.protect(req, res, next);
    next();
  } catch (error) {
    next(error);
  }
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
  next();
}

async function getAccessibleNote(noteId, userId) {
  return await get(
    `SELECT notes.*, ${sharedOrganization.fields(userId)},
     COALESCE(pos.sortOrder, notes.sortOrder, notes.id) AS effectiveSortOrder,
     CASE WHEN user_pins.noteId IS NOT NULL THEN 1 ELSE 0 END AS userPinned,
     COALESCE(view_state.completedChecklistCollapsed, 0) AS completedChecklistCollapsed,
     ${viewOnlySql('note_collaborators')} AS viewOnly,
     lastEditor.displayName AS lastEditorDisplayName FROM notes
     LEFT JOIN note_collaborators ON note_collaborators.noteId = notes.id AND note_collaborators.userId = ?
     LEFT JOIN user_pins ON user_pins.noteId = notes.id AND user_pins.userId = ?
     LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
     LEFT JOIN user_note_view_states view_state ON view_state.noteId = notes.id AND view_state.userId = ?
     LEFT JOIN users lastEditor ON lastEditor.id = notes.lastEditorUserId
     WHERE notes.id = ? AND (notes.ownerUserId = ? OR note_collaborators.userId IS NOT NULL)`,
    [userId, userId, userId, userId, noteId, userId]
  );
}

// Whether the person in the given note_collaborators row may only view the
// note (#138). Owners can always edit.
// Whichever access is broader wins: a direct Edit share, or a binder this
// person owns or is an Edit member of, lets them edit.
function viewOnlySql(alias) {
  return `CASE WHEN ${alias}.userId <> notes.ownerUserId
    AND NOT (${alias}.directShare = 1 AND ${alias}.access <> 'view')
    AND NOT EXISTS (SELECT 1 FROM binder_note_grants view_grant JOIN binders view_binder ON view_binder.id = view_grant.binderId
      LEFT JOIN binder_members view_member ON view_member.binderId = view_grant.binderId AND view_member.userId = view_grant.userId
      WHERE view_grant.noteId = notes.id AND view_grant.userId = ${alias}.userId
        AND (view_binder.userId = view_grant.userId OR COALESCE(view_member.access, 'edit') <> 'view'))
    THEN 1 ELSE 0 END`;
}

const VIEW_ONLY_ERROR = 'This note is view only.';

// What a viewer's save may change: only their own pin. Anything else that
// differs from the stored note is an edit, and is refused.
function viewerChangesContent(note, next) {
  const stored = canonicalizeNotePayload(dbNoteToApi(note));
  return ['noteTitle', 'noteBody', 'bgColor', 'bgImage', 'checkBoxes', 'images', 'isCbox', 'encryptedContent', 'trashed']
    .some(field => next[field] !== undefined && JSON.stringify(next[field] ?? null) !== JSON.stringify(stored[field] ?? null));
}

// A viewer's save that changes nothing but their own pin.
async function saveViewerPin(note, userId, pinned) {
  if (pinned) await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [userId, note.id]);
  else await run('DELETE FROM user_pins WHERE userId = ? AND noteId = ?', [userId, note.id]);
  await recordNoteSyncChange(note.id, 'upsert', [userId]);
  broadcastRealtime([userId], { type: 'notes-changed', action: 'updated', noteId: note.id });
}

async function getOwnedNote(noteId, userId) {
  return await get('SELECT * FROM notes WHERE id = ? AND ownerUserId = ?', [noteId, userId]);
}

// What a binder gives someone on a note in it (#138): its owner and Edit
// members can edit, View members can only view. Edit wins if there are several.
function binderAccessSql(noteIdSql, userIdSql) {
  return `(SELECT MIN(CASE WHEN grant_binder.userId = grant_row.userId OR COALESCE(grant_member.access, 'edit') <> 'view' THEN 'edit' ELSE 'view' END)
    FROM binder_note_grants grant_row JOIN binders grant_binder ON grant_binder.id = grant_row.binderId
    LEFT JOIN binder_members grant_member ON grant_member.binderId = grant_row.binderId AND grant_member.userId = grant_row.userId
    WHERE grant_row.noteId = ${noteIdSql} AND grant_row.userId = ${userIdSql})`;
}

// A person's own share of the note: View only when it was shared directly as
// View. A binder's access comes separately, as binderAccess; broader wins.
function directCollaboratorAccess(row) {
  return row.access === 'view' && (!row.sharedViaBinder || row.directShare) ? 'view' : 'edit';
}

async function getCollaboratorsForNote(noteId) {
  const rows = await all(
    `SELECT users.id, users.username, users.displayName, users.avatarDataUrl, users.avatarPreset,
       note_collaborators.directShare, note_collaborators.access, (SELECT b.name FROM binder_note_grants g JOIN binders b ON b.id = g.binderId
         WHERE g.noteId = note_collaborators.noteId AND g.userId = users.id) AS sharedViaBinder,
       ${binderAccessSql('note_collaborators.noteId', 'users.id')} AS binderAccess
     FROM note_collaborators
     JOIN users ON users.id = note_collaborators.userId
     WHERE note_collaborators.noteId = ?
     ORDER BY users.displayName, users.username`,
    [noteId]
  );
  return rows.map(u => ({
    ...publicCollaborator(u), directShare:!!u.directShare, sharedViaBinder:u.sharedViaBinder || undefined,
    binderAccess: u.sharedViaBinder ? (u.binderAccess || 'edit') : undefined,
    access: directCollaboratorAccess(u),
    online: realtimeClients.has(u.id)
  }));
}

async function hydrateNoteUserFields(rows, requesterUserId) {
  const userIds = new Set();
  for (const row of rows || []) {
    if (row.ownerUserId) userIds.add(row.ownerUserId);
    if (row.collaboratorIds) {
      for (const id of String(row.collaboratorIds).split(',')) {
        const n = Number(id);
        if (n) userIds.add(n);
      }
    }
  }
  if (!userIds.size) return rows || [];

  const ids = Array.from(userIds);
  const placeholders = ids.map(() => '?').join(',');
  const userRows = await all(
    `SELECT id, username, displayName, avatarDataUrl, avatarPreset FROM users WHERE id IN (${placeholders})`,
    ids
  );
  const userMap = new Map(userRows.map(user => [user.id, user]));
  const noteIds = rows.map(row => row.id);
  const sharing = new Map((await all(`SELECT c.noteId,c.userId,c.directShare,c.access,b.name AS sharedViaBinder,
    ${binderAccessSql('c.noteId', 'c.userId')} AS binderAccess
    FROM note_collaborators c LEFT JOIN binder_note_grants g ON g.noteId = c.noteId AND g.userId = c.userId
    LEFT JOIN binders b ON b.id = g.binderId WHERE c.noteId IN (${noteIds.map(()=>'?').join(',')})`,noteIds))
    .map(row => [`${row.noteId}:${row.userId}`,row]));
  const me = Number(requesterUserId);

  for (const row of rows || []) {
    const owner = userMap.get(row.ownerUserId);
    if (owner) {
      row.ownerDisplayName = owner.displayName;
      row.ownerUsername = owner.username;
      row.ownerAvatarPreset = owner.avatarPreset || 'cat';
      row.ownerAvatarDataUrl = owner.id === me ? '' : (owner.avatarDataUrl || '');
    }

    const collabIds = row.collaboratorIds
      ? String(row.collaboratorIds).split(',').map(Number).filter(Boolean)
      : [];
    row.collaborators = JSON.stringify(collabIds.map(id => {
      const user = userMap.get(id);
      if (!user) return null;
      const share = sharing.get(`${row.id}:${user.id}`) || {};
      return {
        id: user.id,
        directShare: share.directShare !== 0,
        sharedViaBinder: share.sharedViaBinder || undefined,
        binderAccess: share.sharedViaBinder ? (share.binderAccess || 'edit') : undefined,
        access: directCollaboratorAccess({ ...share, directShare: share.directShare !== 0 }),
        username: user.username,
        displayName: user.displayName,
        avatarDataUrl: user.id === me ? '' : (user.avatarDataUrl || ''),
        avatarPreset: user.avatarPreset || 'cat',
        online: realtimeClients.has(user.id)
      };
    }).filter(Boolean));
  }

  return rows || [];
}

const realtimeClients = new Map();

function addRealtimeClient(userId, socket) {
  if (!realtimeClients.has(userId)) {
    realtimeClients.set(userId, new Set());
    broadcastRealtimeToAll({ type: 'global-presence', userId, online: true });
  }
  realtimeClients.get(userId).add(socket);
  socket.on('close', () => {
    const sockets = realtimeClients.get(userId);
    if (!sockets) return;
    sockets.delete(socket);
    if (!sockets.size) {
      realtimeClients.delete(userId);
      broadcastRealtimeToAll({ type: 'global-presence', userId, online: false });
    }
  });
}

function closeRealtimeClientsForUser(userId, reason = 'Account disabled.') {
  const sockets = realtimeClients.get(userId);
  if (!sockets) return;
  sockets.forEach(socket => {
    try {
      socket.close(1008, reason);
    } catch {}
  });
  realtimeClients.delete(userId);
  broadcastRealtimeToAll({ type: 'global-presence', userId, online: false });
}

function broadcastRealtime(userIds, payload) {
  const transaction = databaseTransactionContext.getStore();
  if (transaction?.active) {
    const recipients = [...(userIds || [])];
    const message = { ...payload };
    transaction.afterCommit.push(() => broadcastRealtime(recipients, message));
    return;
  }
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
  const message = JSON.stringify({ ...payload, at: new Date().toISOString() });

  uniqueUserIds.forEach(userId => {
    const sockets = realtimeClients.get(userId);
    if (!sockets) return;
    sockets.forEach(socket => {
      if (socket.readyState === WebSocket.OPEN) socket.send(message);
    });
  });
}

function broadcastRealtimeToAll(data) {
  const message = JSON.stringify({ ...data, at: new Date().toISOString() });
  realtimeClients.forEach((sockets) => {
    sockets.forEach(socket => {
      if (socket.readyState === WebSocket.OPEN) socket.send(message);
    });
  });
}

async function getNoteRecipientIds(noteId) {
  const rows = await all(
    `SELECT ownerUserId AS userId FROM notes WHERE id = ?
     UNION
     SELECT userId FROM note_collaborators WHERE noteId = ?`,
    [noteId, noteId]
  );
  return rows.map(row => row.userId).filter(Boolean);
}

async function moveNoteToTopForUsers(noteId, userIds) {
  const ids = [...new Set((userIds || []).map(Number).filter(Boolean))];
  if (!noteId || !ids.length) return;
  const base = Date.now();
  for (let index = 0; index < ids.length; index += 1) {
    await run(
      'INSERT OR REPLACE INTO user_note_positions (userId, noteId, sortOrder) VALUES (?, ?, ?)',
      [ids[index], noteId, base + ids.length - index]
    );
  }
}

async function broadcastNoteChange(noteId, action, userIds, options = {}) {
  const recipients = userIds || await getNoteRecipientIds(noteId);
  if (action !== 'deleted' && !options.preserveStamp) {
    const stamp = serverLwwStamp();
    await run(
      `UPDATE notes
       SET syncId = CASE WHEN syncId IS NULL OR syncId = '' THEN ? ELSE syncId END,
           lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ?
       WHERE id = ?`,
      [`note-${crypto.randomUUID()}`, stamp.physicalMs, stamp.logical, stamp.deviceId, stamp.operationId, noteId]
    );
  }
  await recordNoteSyncChange(
    noteId,
    action === 'deleted' ? 'delete' : 'upsert',
    recipients,
    options.deletedSnapshot
  );
  const payload = { type: 'notes-changed', action, noteId };
  if (options.syncId) payload.syncId = options.syncId;
  broadcastRealtime(recipients, payload);
  if (action === 'created' || action === 'deleted' || action === 'collaborators-updated') {
    setTimeout(() => {
      broadcastRealtime(recipients, { ...payload, followup: true });
    }, 1200);
  }
}

async function broadcastProfileUpdate(user) {
  const rows = await all(
    `SELECT ? AS userId
     UNION
     SELECT nc.userId
     FROM notes n
     JOIN note_collaborators nc ON nc.noteId = n.id
     WHERE n.ownerUserId = ?
     UNION
     SELECT n.ownerUserId
     FROM notes n
     JOIN note_collaborators nc ON nc.noteId = n.id
     WHERE nc.userId = ?
     UNION
     SELECT nc2.userId
     FROM note_collaborators nc
     JOIN note_collaborators nc2 ON nc2.noteId = nc.noteId
     WHERE nc.userId = ?`,
    [user.id, user.id, user.id, user.id]
  );
  broadcastRealtime(rows.map(row => row.userId), {
    type: 'profile-updated',
    user: publicCollaborator(user)
  });
}

const notePresence = new Map();
const socketPresence = new Map();

async function broadcastPresenceUpdate(noteId) {
  const activeUserIds = Array.from(notePresence.get(noteId) || []);
  let activeEditors = [];
  if (activeUserIds.length > 0) {
    const placeholders = activeUserIds.map(() => '?').join(',');
    activeEditors = await all(
      `SELECT id, username, displayName, avatarDataUrl, avatarPreset
       FROM users WHERE id IN (${placeholders})`,
      activeUserIds
    );
  }
  const recipients = await getNoteRecipientIds(noteId);
  broadcastRealtime(recipients, { type: 'presence-update', noteId, activeEditors });
}

let realtimeServer = null;
function setupRealtime() {
  const wss = new WebSocketServer({ server, path: '/api/realtime', maxPayload: 64 * 1024 });
  realtimeServer = wss;

  wss.on('connection', async (socket, req) => {
    // Malformed/oversized frames must not emit an unhandled process error.
    socket.on('error', () => socket.terminate());
    try {
      const session = await authenticateRealtime(socket, req, { browserSessions, resolveSessionFromToken });
      if (!session) return;

      addRealtimeClient(session.id, socket);

      socket.on('message', async (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'join-note') {
            const noteId = Number(msg.noteId);
            if (!Number.isFinite(noteId) || noteId <= 0) return;
            // Only allow presence join for notes the user actually has access to.
            // Without this, anyone could enumerate note ids and broadcast their
            // presence to every collaborator on those notes.
            const accessible = await getAccessibleNote(noteId, session.id);
            if (!accessible) return;
            socketPresence.set(socket, noteId);
            if (!notePresence.has(noteId)) notePresence.set(noteId, new Set());
            notePresence.get(noteId).add(session.id);
            await broadcastPresenceUpdate(noteId);
          } else if (msg.type === 'leave-note') {
            const noteId = msg.noteId;
            socketPresence.delete(socket);
            if (notePresence.has(noteId)) {
              notePresence.get(noteId).delete(session.id);
              if (notePresence.get(noteId).size === 0) notePresence.delete(noteId);
              await broadcastPresenceUpdate(noteId);
            }
          }
        } catch (e) {
          console.error('Invalid WS message', e);
        }
      });

      socket.on('close', async () => {
        const socketsForUser = realtimeClients.get(session.id);
        if (socketsForUser) {
          socketsForUser.delete(socket);
          if (socketsForUser.size === 0) {
            realtimeClients.delete(session.id);
            broadcastRealtimeToAll({ type: 'global-presence', userId: session.id, online: false });
          }
        }
        const noteId = socketPresence.get(socket);
        if (noteId) {
          socketPresence.delete(socket);
          if (notePresence.has(noteId)) {
            notePresence.get(noteId).delete(session.id);
            if (notePresence.get(noteId).size === 0) notePresence.delete(noteId);
            await broadcastPresenceUpdate(noteId);
          }
        }
      });

      socket.send(JSON.stringify({ type: 'ready', at: new Date().toISOString() }));
    } catch (error) {
      console.error(error);
      socket.close(1011, 'Realtime setup failed.');
    }
  });
}

// ─── CalDAV helpers ────────────────────────────────────────────────────────

function toIcalDate(iso) {
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function buildVCalendar(reminder) {
  const esc = s => String(s || '').replace(/\\/g,'\\\\').replace(/;/g,'\\;').replace(/,/g,'\\,').replace(/\n/g,'\\n');
  const dtend = toIcalDate(new Date(new Date(reminder.dueAtUtc).getTime() + 30 * 60000).toISOString());
  const body = (reminder.body || '').trim();
  const attribution = '— Created by Kept ✨';
  const description = body ? `${body}\n\n\n${attribution}` : attribution;
  return [
    'BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Kept//Kept//EN',
    'BEGIN:VEVENT',
    `UID:kept-reminder-${reminder.id}@kept`,
    `DTSTAMP:${toIcalDate(new Date().toISOString())}`,
    `DTSTART:${toIcalDate(reminder.dueAtUtc)}`,
    `DTEND:${dtend}`,
    `SUMMARY:${esc(reminder.title || 'Kept Reminder')}`,
    `DESCRIPTION:${esc(description)}`,
    'END:VEVENT','END:VCALENDAR'
  ].join('\r\n');
}

function caldavRequest(settings, reminderId, method, body) {
  return integrationRequests.caldavRequest(settings, reminderId, method, body).then(result => result.status);
}

async function pushReminderToCaldav(settings, reminder) {
  await caldavRequest(settings, reminder.id, 'PUT', buildVCalendar(reminder));
}

async function deleteReminderFromCaldav(settings, reminderId) {
  await caldavRequest(settings, reminderId, 'DELETE', null);
}

function buildReminderPushPayload(reminder) {
  return JSON.stringify({
    type: 'reminder-fired',
    reminderId: reminder.id,
    noteId: reminder.noteId,
    title: plainText(reminder.title) || 'Reminder',
    body: plainText(reminder.body),
    imageUrl: reminder.imageUrl || null,
    icon: '/assets/images/keep2x.png',
    deepLink: reminder.deepLink || (reminder.noteId ? `kept://note/${reminder.noteId}` : null),
    url: Number.isSafeInteger(reminder.noteId) && reminder.noteId > 0 ? `/?note=${reminder.noteId}` : '/'
  });
}

async function sendReminderPush(reminder) {
  const subscriptions = await all(
    'SELECT id, subscription FROM push_subscriptions WHERE userId = ?',
    [reminder.userId]
  );
  const payload = buildReminderPushPayload(reminder);

  await Promise.all(subscriptions.map(async row => {
    try {
      await integrationRequests.sendWebPush(JSON.parse(row.subscription), payload, webPush);
    } catch (error) {
      const sub = JSON.parse(row.subscription);
      const endpoint = sub.endpoint || '';
      const isApple = endpoint.includes('web.push.apple.com');
      if (error.statusCode === 404 || error.statusCode === 410) {
        await run('DELETE FROM push_subscriptions WHERE id = ?', [row.id]);
        console.warn(`Web Push: ${isApple ? '[Apple]' : ''} subscription gone (${error.statusCode}), removed.`);
      } else {
        console.error(
          `Web Push failed${isApple ? ' [Apple/iOS]' : ''}:`,
          'status=', error.statusCode,
          'body=', error.body,
          'msg=', error.message
        );
      }
    }
  }));
}

function testCaldavConnection(settings) {
  return integrationRequests.caldavRequest(settings, null, 'PROPFIND', null);
}

// ─── ICS feed helpers ─────────────────────────────────────────────────────

function buildIcsFeed(reminders, calName = 'Kept Reminders') {
  const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  const attribution = '— Created by Kept ✨';
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Kept//Kept//EN',
    `X-WR-CALNAME:${esc(calName)}`,
    'X-WR-CALDESC:Reminders from Kept',
    'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'
  ];
  for (const r of reminders) {
    const dtend = toIcalDate(new Date(new Date(r.dueAtUtc).getTime() + 30 * 60000).toISOString());
    const body = (r.body || '').trim();
    const description = body ? `${body}\n\n\n${attribution}` : attribution;
    lines.push('BEGIN:VEVENT',
      `UID:kept-reminder-${r.id}@kept`,
      `DTSTAMP:${toIcalDate(new Date().toISOString())}`,
      `DTSTART:${toIcalDate(r.dueAtUtc)}`,
      `DTEND:${dtend}`,
      `SUMMARY:${esc(r.title || 'Kept Reminder')}`,
      `DESCRIPTION:${esc(description)}`,
      r.status !== 'pending' ? 'STATUS:COMPLETED' : 'STATUS:CONFIRMED',
      'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

async function getOrCreateIcsFeedToken(userId) {
  const user = await get('SELECT icsFeedToken FROM users WHERE id = ?', [userId]);
  if (user?.icsFeedToken) return user.icsFeedToken;
  const token = randomHex(20);
  await run('UPDATE users SET icsFeedToken = ? WHERE id = ?', [token, userId]);
  return token;
}

function parseIcsContent(icsContent) {
  const lines = icsContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const events = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT' && cur) { events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const ci = line.indexOf(':');
    if (ci < 0) continue;
    const key = line.slice(0, ci).replace(/;[^:]+/g, '').toUpperCase();
    const val = line.slice(ci + 1).replace(/\\n/g, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
    if (key === 'DTSTART') cur.dtstart = val;
    if (key === 'SUMMARY') cur.summary = val;
    if (key === 'DESCRIPTION') cur.description = val;
  }
  return events;
}

function parseIcalDate(dtstr) {
  const s = String(dtstr || '').replace(/[-:]/g, '');
  const isUtc = s.endsWith('Z');
  const clean = s.replace('T', '').replace('Z', '');
  const y = clean.slice(0, 4), mo = clean.slice(4, 6), da = clean.slice(6, 8);
  const hr = clean.slice(8, 10) || '00', mi = clean.slice(10, 12) || '00', sc = clean.slice(12, 14) || '00';
  return new Date(`${y}-${mo}-${da}T${hr}:${mi}:${sc}${isUtc ? 'Z' : 'Z'}`);
}

// ─── Google Calendar helpers ───────────────────────────────────────────────

const oauthStates = new Map();
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of oauthStates) { if (v.createdAt < cutoff) oauthStates.delete(k); }
}, 5 * 60 * 1000);

function httpsPost(hostname, path, headers, body) {
  return new Promise((resolve, reject) => {
    const buf = Buffer.from(String(body), 'utf8');
    const req = require('https').request(
      { hostname, path, method: 'POST', headers: { ...headers, 'Content-Length': buf.length } },
      res => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      }
    );
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Request timed out.')); });
    req.on('error', reject);
    req.write(buf);
    req.end();
  });
}

function httpsApiCall(method, path, accessToken, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : null;
    const buf = bodyStr ? Buffer.from(bodyStr, 'utf8') : null;
    const headers = { 'Authorization': `Bearer ${accessToken}` };
    if (buf) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = buf.length; }
    const req = require('https').request(
      { hostname: 'www.googleapis.com', path, method, headers },
      res => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      }
    );
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Request timed out.')); });
    req.on('error', reject);
    if (buf) req.write(buf);
    req.end();
  });
}

async function exchangeGoogleCode(clientId, clientSecret, code, redirectUri) {
  const params = new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' });
  const result = await httpsPost('oauth2.googleapis.com', '/token', { 'Content-Type': 'application/x-www-form-urlencoded' }, params.toString());
  if (result.status !== 200) throw new Error(result.body?.error_description || 'Token exchange failed.');
  return result.body;
}

async function refreshGoogleAccessToken(clientId, clientSecret, refreshToken) {
  const params = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' });
  const result = await httpsPost('oauth2.googleapis.com', '/token', { 'Content-Type': 'application/x-www-form-urlencoded' }, params.toString());
  if (result.status !== 200) throw new Error('Token refresh failed.');
  return result.body;
}

async function getValidGoogleToken(userId) {
  const row = await get('SELECT * FROM google_calendar_tokens WHERE userId = ? AND enabled = 1 AND accessToken IS NOT NULL', [userId]);
  if (!row) return null;
  const expiry = row.tokenExpiry ? new Date(row.tokenExpiry) : null;
  if (!expiry || expiry <= new Date(Date.now() + 60000)) {
    if (!row.refreshToken) return null;
    try {
      const refreshed = await refreshGoogleAccessToken(row.clientId, row.clientSecret, row.refreshToken);
      const newExpiry = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();
      await run('UPDATE google_calendar_tokens SET accessToken = ?, tokenExpiry = ?, updatedAt = ? WHERE userId = ?',
        [refreshed.access_token, newExpiry, new Date().toISOString(), userId]);
      return refreshed.access_token;
    } catch { return null; }
  }
  return row.accessToken;
}

function buildGCalEvent(reminder) {
  const end = new Date(new Date(reminder.dueAtUtc).getTime() + 30 * 60000).toISOString();
  const body = reminder.body || '';
  const attribution = '— Created by Kept ✨';
  const description = body ? `${body}\n\n${attribution}` : attribution;
  return {
    summary: reminder.title || 'Kept Reminder',
    description,
    start: { dateTime: reminder.dueAtUtc, timeZone: reminder.timezone || 'UTC' },
    end: { dateTime: end, timeZone: reminder.timezone || 'UTC' },
    colorId: '6',
    extendedProperties: { private: { keptReminderId: String(reminder.id) } }
  };
}

async function gcalCreateAndStore(userId, reminder, token) {
  const result = await httpsApiCall('POST', '/calendar/v3/calendars/primary/events', token, buildGCalEvent(reminder));
  if ((result.status === 200 || result.status === 201) && result.body?.id) {
    await run('UPDATE reminders SET gcalEventId = ? WHERE id = ?', [result.body.id, reminder.id]);
  }
}

async function gcalPushReminder(userId, reminder) {
  const token = await getValidGoogleToken(userId);
  if (!token) return;
  if (reminder.gcalEventId) {
    const result = await httpsApiCall('PUT', `/calendar/v3/calendars/primary/events/${encodeURIComponent(reminder.gcalEventId)}`, token, buildGCalEvent(reminder));
    if (result.status === 404) await gcalCreateAndStore(userId, reminder, token);
  } else {
    await gcalCreateAndStore(userId, reminder, token);
  }
}

async function gcalDeleteReminder(userId, reminder) {
  if (!reminder.gcalEventId) return;
  const token = await getValidGoogleToken(userId);
  if (!token) return;
  await httpsApiCall('DELETE', `/calendar/v3/calendars/primary/events/${encodeURIComponent(reminder.gcalEventId)}`, token, null);
}

// ─── Reminder scheduler ────────────────────────────────────────────────────

async function processDueReminders(nowDate = new Date()) {
    try {
      const now = nowDate.toISOString();
      const due = await all(
        `SELECT reminders.* FROM reminders
         ${visibleReminderJoin}
         WHERE reminders.status = 'pending'
         AND reminders.dueAtUtc <= ?
         AND ${visibleReminderWhere}`,
        [now]
      );
      const enrichedDue = await enrichReminderResponses(due);
      let processed = 0;
      for (const reminder of enrichedDue) {
        if (!(await reminderIsVisibleToUser(reminder, reminder.userId))) continue;
        const repeat = parseRepeatRule(reminder.repeatRule);
        const nextDueAtUtc = repeat ? nextRepeatDueAt(reminder.dueAtUtc, repeat, reminder.timezone, nowDate.getTime(), reminder.scheduleAnchorAtUtc || reminder.dueAtUtc) : null;
        const stamp = serverLwwStamp();
        const updatedReminder = await withDatabaseTransaction(async () => {
          const updated = await get(
            `UPDATE reminders SET
               status = ?, dueAtUtc = ?, updatedAt = ?,
               lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ?
             WHERE id = ? AND userId = ? AND status = 'pending' AND dueAtUtc = ? AND scheduleVersion = ?
             RETURNING *`,
            [repeat && nextDueAtUtc ? 'pending' : 'fired', repeat && nextDueAtUtc ? nextDueAtUtc : reminder.dueAtUtc,
              now, stamp.physicalMs, stamp.logical, stamp.deviceId, stamp.operationId, reminder.id, reminder.userId,
              reminder.dueAtUtc, Number(reminder.scheduleVersion || 1)]
          );
          if (!updated) return null;
          await persistReminderOccurrence(reminder);
          if (repeat?.moveToTopOnTrigger) await floatReminderNoteToTop(reminder.userId, reminder.noteId);
          await recordReminderSyncChange(updated, 'upsert');
          return updated;
        });
        if (!updatedReminder) continue;
        processed += 1;
        if (!(await reminderIsVisibleToUser(updatedReminder, reminder.userId))) continue;
        broadcastRealtime([reminder.userId], {
          type: 'reminder-fired',
          reminderId: reminder.id,
          noteId: reminder.noteId,
          title: reminder.title,
          body: reminder.body,
          imageUrl: reminder.imageUrl
        });
        sendReminderPush(reminder).catch(err => console.error('Reminder push failed:', err.message));
      }
      return { dueCount: processed };
    } catch (err) {
      console.error('Reminder scheduler error:', err.message);
      throw err;
    }
}

function startReminderScheduler() {
  setInterval(() => { processDueReminders().catch(() => {}); }, 15_000);
}

// CORS configuration.
//
// The SPA is normally same-origin. By default, also allow the exact native
// app origins without cookie credentials; native apps use bearer tokens.
// Two opt-in modes for other cross-origin deployments:
//
//   KEPT_CORS_ALLOW_ALL=1
//     Send `Access-Control-Allow-Origin: *` to every request, no credential
//     mode. Supports bearer-authenticated native/API clients. Browser cookie
//     sessions require an explicit origin allowlist for cross-origin access.
//     An attacker site cannot read cookie-authenticated responses, but this
//     does expose the unauthenticated endpoints (login,
//     register, setup status) to direct browser fetch from anywhere. See
//     docker-compose.yml for the full security tradeoff.
//
//   KEPT_CORS_ORIGINS=https://app.example.com,https://kept.example.com
//     Comma-separated allowlist. Kept also allows exact native-shell origins
//     so the iOS/Android apps can connect while browser access stays pinned
//     to your configured domains. Required for browser cookie sessions
//     when serving the SPA on a separate origin within the same site.
//
// If both are set, the explicit allowlist wins.
const corsAllowlist = String(process.env.KEPT_CORS_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const nativeShellOrigins = new Set([
  'capacitor://localhost',
  'ionic://localhost',
  'http://localhost',
  'https://localhost'
]);
if (corsAllowlist.length) {
  const allowedOrigins = new Set([...corsAllowlist, ...nativeShellOrigins]);
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true); // same-origin / curl
      cb(null, allowedOrigins.has(origin));
    },
    credentials: true
  }));
} else if (process.env.KEPT_CORS_ALLOW_ALL === '1') {
  app.use(cors({ origin: '*' }));
} else {
  app.use(cors({
    origin: (origin, cb) => cb(null, !!origin && nativeShellOrigins.has(origin)),
    credentials: false
  }));
}
app.use('/api', (_req, res, next) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    Pragma: 'no-cache',
    Expires: '0',
    'Surrogate-Control': 'no-store'
  });
  next();
});
// JSON bodies are buffered and parsed before route handlers run, so the size
// allowance depends on who is asking. Anyone may send a small body (login,
// registration, setup, SSO exchange). Only a request whose session or token
// actually resolves may send up to 25 MB (inline images, large sync batches);
// otherwise one unauthenticated client could exhaust the heap with a few
// concurrent 25 MB requests. Remote MCP authenticates before parsing its own
// body and applies its own limit.
const PUBLIC_JSON_LIMIT_BYTES = 64 * 1024;
const publicJsonBody = express.json({ limit: PUBLIC_JSON_LIMIT_BYTES });
const authenticatedJsonBody = express.json({ limit: '25mb' });
async function requestCredentialResolves(req) {
  const header = req.header('authorization') || '';
  const token = header ? (header.startsWith('Bearer ') ? header.slice(7) : '') : req.session?.token || '';
  if (!token) return false;
  return !!(await resolveSessionFromToken(token) || await resolveMcpToken(token));
}
// The cookie session is loaded first so browser requests can qualify.
app.use(browserSessions.middleware);
app.use((req, res, next) => {
  if (/^\/mcp\/?$/i.test(req.path)) return next();
  const declared = Number(req.headers['content-length']);
  const fitsPublicLimit = Number.isFinite(declared) && declared <= PUBLIC_JSON_LIMIT_BYTES && !req.headers['transfer-encoding'];
  if (fitsPublicLimit || !req.is('application/json')) return publicJsonBody(req, res, next);
  requestCredentialResolves(req)
    .then(valid => (valid ? authenticatedJsonBody : publicJsonBody)(req, res, next), next);
});
app.get('/api/auth/browser/session', asyncRoute(browserSessions.status));
app.post('/api/auth/browser/adopt', browserSessions.protect, requireAuth, asyncRoute(async (req, res) => {
  if (req.browserAuth || req.mcpToken) return res.status(400).json({ error: 'A local bearer session is required.' });
  await browserSessions.finishLogin(req, res, req.user, { retireToken: req.token });
}));

mountOAuthAndMcpRoutes(app, {
  get, all, run, asyncRoute, requireAuth, createSession, browserSessions,
  createUser, getAppSetting, withDatabaseTransaction, registerLimiter,
  oauthRegistrationLimiter, oauthAuthorizationLimiter, oauthTokenLimiter,
  // Remote MCP calls Kept's own API over a local port; there is none on a pipe or socket.
  internalBaseUrl: listenTarget.path ? null : `http://127.0.0.1:${port}`
});

app.get('/api/setup/status', asyncRoute(async (_req, res) => {
  const row = await get('SELECT COUNT(*) AS count FROM users');
  res.json({ hasUsers: row.count > 0 });
}));

app.post('/api/setup/admin', setupLimiter, asyncRoute(async (req, res) => {
  const row = await get('SELECT COUNT(*) AS count FROM users');
  if (row.count > 0) return res.status(409).json({ error: 'Initial setup is already complete.' });

  // When a managed-hosting provider configures KEPT_SETUP_TOKEN, the first
  // administrator can only be created by whoever holds that one-time token
  // (e.g. the provisioning client, immediately after the instance comes
  // up) rather than by whoever reaches the instance's URL first. Ordinary
  // self-hosting without this env var is unaffected. The token is never
  // logged, and is useless again the moment row.count > 0 above.
  if (!setupTokenAccepted(req)) return res.status(403).json({ error: SETUP_TOKEN_REQUIRED });

  const { totpSecret, totpToken, ...userData } = req.body;
  let backupCodes = null;

  if (totpSecret) {
    if (!totpToken) return res.status(400).json({ error: 'A 2FA code is required to enable 2FA.' });
    const isValid = verifyTotpToken(totpToken, totpSecret);
    if (!isValid) return res.status(400).json({ error: 'Invalid 2FA code.' });
    backupCodes = generateBackupCodes();
  }

  const user = await createUser({ ...userData, role: 'admin', totpSecret: totpSecret || null, totpBackupCodes: backupCodes ? JSON.stringify(backupCodes) : null });
  await setAppSetting('originalAdminUserId', String(user.id));
  const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
  await createManagedWelcomeNoteIfNeeded(user, baseUrl);
  res.status(201).json({ user: publicUser(user), backupCodes });
}));

const RESTORE_MAX_BYTES = parseByteSize(process.env.KEPT_BACKUP_UPLOAD_MAX, 20 * 1024 ** 3);
const restoreUpload = multer({ dest: path.join(dataDir, 'backups'), limits: { ...MULTIPART_FIELD_LIMITS, fileSize: RESTORE_MAX_BYTES, files: 1, fields: 0 } }).single('backup');
let restoreInProgress = false;
app.post('/api/setup/restore', setupLimiter, asyncRoute(async (req, res, next) => {
  // Check these before accepting any bytes, then recheck users under the
  // exclusive database lock in case account setup raced the upload.
  if (process.env.KEPT_ALLOW_RESTORE !== '1') return res.status(403).json({ error: 'Restore is disabled. Set KEPT_ALLOW_RESTORE=1 on the server to enable.' });
  if ((await get('SELECT COUNT(*) AS count FROM users')).count > 0) return res.status(403).json({ error: 'Initial setup already complete.' });
  if (!setupTokenAccepted(req)) return res.status(403).json({ error: SETUP_TOKEN_REQUIRED });
  if (restoreInProgress) return res.status(409).json({ error: 'Another restore is already in progress.' });
  fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true });
  restoreInProgress = true;
  allowLargeUpload(req, res);
  restoreUpload(req, res, error => {
    if (error) {
      restoreInProgress = false;
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.code === 'LIMIT_FILE_SIZE'
        ? `Backup exceeds the ${formatBytes(RESTORE_MAX_BYTES)} restore upload limit.` : 'Could not upload the backup file.' });
    }
    next();
  });
}), asyncRoute(async (req, res) => {
  let stage, replacements = [], cleanup = true, failure;
  try {
    if (!req.file) throw Object.assign(new Error('Backup file is required.'), { status: 400 });
    stage = await fs.promises.mkdtemp(path.join(dataDir, 'backups', '.restore-'));
    const prepared = await fullBackup.prepareRestore({ source: req.file.path, stage, maxBytes: RESTORE_MAX_BYTES, quotaBytes: STORAGE_QUOTA_BYTES });
    replacements = await fullBackup.stageReplacements({ stage, dbPath, uploadDir, attachmentDir, vapidPath, ...prepared });
    await withDatabaseExclusive(async setConnection => {
      if ((await get('SELECT COUNT(*) AS count FROM users')).count > 0) throw Object.assign(new Error('Initial setup already complete.'), { status: 403 });
      // A token can expire during a long upload.
      if (!setupTokenAccepted(req)) throw Object.assign(new Error(SETUP_TOKEN_REQUIRED), { status: 403 });
      await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
      const previousVapidKeys = vapidKeys;
      try {
        for (const suffix of ['-wal', '-shm']) await fs.promises.rm(dbPath + suffix, { force: true });
        await fullBackup.installReplacements(replacements);
        db = configureDatabase(new sqlite3.Database(dbPath));
        setConnection(db);
        await init();
        if (prepared.vapid) {
          vapidKeys = getVapidKeys();
          webPush.setVapidDetails(vapidSubject, vapidKeys.publicKey, vapidKeys.privateKey);
        }
      } catch (error) {
        vapidKeys = previousVapidKeys;
        webPush.setVapidDetails(vapidSubject, vapidKeys.publicKey, vapidKeys.privateKey);
        await new Promise(resolve => db.close(() => resolve()));
        try {
          for (const suffix of ['-wal', '-shm']) await fs.promises.rm(dbPath + suffix, { force: true });
          await fullBackup.rollbackReplacements(replacements);
        } catch (rollbackError) {
          cleanup = false; // Preserve the previous files for operator recovery.
          console.error('Backup rollback failed:', rollbackError);
          throw rollbackError;
        } finally {
          db = configureDatabase(new sqlite3.Database(dbPath));
          setConnection(db);
          await storageQuota.initialize(await databaseAllocation(db), [uploadDir, attachmentDir, takeoutTmpDir, path.join(dataDir, 'imports', 'workspaces')]);
        }
        throw error;
      }
    });
  } catch (error) {
    failure = error;
  } finally {
    try {
      if (cleanup) await fullBackup.cleanupReplacements(replacements);
      if (stage) await fs.promises.rm(stage, { recursive: true, force: true });
      if (req.file) await fs.promises.rm(req.file.path, { force: true });
    } finally { restoreInProgress = false; }
  }
  if (failure) return res.status(failure.status || 500).json({ error: failure.status ? failure.message : 'Restore failed. The previous server data has been retained.' });
  res.json({ success: true });
}));

const login = asyncRoute(async (req, res) => {
  const username = normalizeUsername(req.body.username);
  const password = String(req.body.password || '');
  const user = await get('SELECT * FROM users WHERE username = ?', [username]);

  if (!user || hashPassword(password, user.passwordSalt) !== user.passwordHash) {
    return res.status(401).json({ error: 'Username or password is incorrect.' });
  }

  if (!user.enabled) {
    return res.status(403).json({ error: 'Your account is pending approval by an administrator.' });
  }

  if (user.totpEnabled) {
    const lockedFor = checkTotpLock(user.id);
    if (lockedFor > 0) {
      return res.status(429).json({ error: `Too many invalid 2FA attempts. Try again in ${Math.ceil(lockedFor / 60)} minutes.` });
    }

    const token = String(req.body.totpToken || '').trim();
    if (!token) {
      return res.status(401).json({ error: '2FA required', requires2FA: true });
    }

    let isValid = false;
    // Check if it's a standard 6-digit TOTP
    if (token.length === 6) {
      isValid = verifyTotpToken(token, user.totpSecret);
    } else if (token.length === 8 && user.totpBackupCodes) {
      // Check backup codes
      let backupCodes = [];
      try { backupCodes = JSON.parse(user.totpBackupCodes); } catch {}
      const codeIndex = backupCodes.indexOf(token.toUpperCase());
      if (codeIndex > -1) {
        isValid = true;
        backupCodes.splice(codeIndex, 1);
        await run('UPDATE users SET totpBackupCodes = ? WHERE id = ?', [JSON.stringify(backupCodes), user.id]);
      }
    }

    if (!isValid) {
      recordTotpFailure(user.id);
      return res.status(401).json({ error: 'Invalid 2FA code or backup code.' });
    }
    clearTotpFailures(user.id);
  }

  if (req.path === '/api/auth/browser/login') return browserSessions.finishLogin(req, res, user);
  res.json(await createSession(user));
});
app.post('/api/auth/login', loginLimiter, requirePasswordLoginEnabled, login);
app.post('/api/auth/browser/login', loginLimiter, requirePasswordLoginEnabled, browserSessions.protect, login);

app.get('/api/setup/2fa/generate', asyncRoute(async (req, res) => {
  const row = await get('SELECT COUNT(*) AS count FROM users');
  if (row.count > 0) return res.status(403).json({ error: 'Initial setup already complete.' });

  // Use the username the operator typed on the setup screen if provided so
  // the authenticator app shows their actual handle, not the generic
  // "admin" placeholder. The user record itself doesn't exist yet, so we
  // accept the value via querystring without DB validation here.
  const requestedUsername = String(req.query.username || '').trim();
  const safeUsername = /^[A-Za-z0-9._-]{1,64}$/.test(requestedUsername) ? requestedUsername : 'admin';

  const secret = generateTotpSecret();
  const otpauthUrl = buildTotpKeyUri(safeUsername, 'Kept', secret);
  const qrCodeUrl = await qrcode.toDataURL(otpauthUrl);

  res.json({ secret, qrCodeUrl });
}));

app.get('/api/auth/2fa/generate', requireAuth, credentialChangeLimiter, asyncRoute(async (req, res) => {
  const secret = generateTotpSecret();
  const otpauthUrl = buildTotpKeyUri(req.user.username, 'Kept', secret);
  const qrCodeUrl = await qrcode.toDataURL(otpauthUrl);

  res.json({ secret, qrCodeUrl });
}));

app.post('/api/auth/2fa/enable', requireAuth, credentialChangeLimiter, asyncRoute(async (req, res) => {
  const { secret, token } = req.body;
  if (!secret || !token) return res.status(400).json({ error: 'Secret and token required.' });

  const isValid = verifyTotpToken(token, secret);
  if (!isValid) return res.status(400).json({ error: 'Invalid 2FA code.' });

  const backupCodes = generateBackupCodes();
  await run('UPDATE users SET totpSecret = ?, totpEnabled = 1, totpBackupCodes = ? WHERE id = ?',
    [secret, JSON.stringify(backupCodes), req.user.id]);

  res.json({ success: true, backupCodes });
}));

app.delete('/api/auth/2fa/disable', requireAuth, credentialChangeLimiter, asyncRoute(async (req, res) => {
  await run('UPDATE users SET totpSecret = NULL, totpEnabled = 0, totpBackupCodes = NULL WHERE id = ?', [req.user.id]);
  res.json({ success: true });
}));

app.post('/api/auth/logout', requireAuth, asyncRoute(async (req, res) => {
  await run('DELETE FROM sessions WHERE token = ?', [req.token]);
  await browserSessions.logout(req, res);
  res.status(204).end();
}));

app.get('/api/users/me/preferences', requireAuth, asyncRoute(async (req, res) => {
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  res.json(publicUser(user));
}));

app.patch('/api/users/me/preferences', requireAuth, asyncRoute(async (req, res) => {
  const assignments = [];
  const params = [];
  if (req.body.defaultNoteColor !== undefined) {
    const color = req.body.defaultNoteColor;
    if (typeof color !== 'string' || (color !== '' && !/^#[0-9a-f]{6}$/i.test(color))) return res.status(400).json({ error: 'Invalid default note colour.' });
    assignments.push('defaultNoteColor = ?'); params.push(noteColour(color.toLowerCase()));
  }
  if (req.body.language !== undefined) {
    const language = normalizeLanguage(req.body.language);
    if (!language) return res.status(400).json({ error: 'Invalid language preference.' });
    assignments.push('language = ?'); params.push(language);
  }
  if (req.body.theme !== undefined) {
    if (!['light', 'dark'].includes(req.body.theme)) return res.status(400).json({ error: 'Invalid theme.' });
    assignments.push('theme = ?');
    params.push(req.body.theme);
    // Older clients only send theme when the user manually toggles appearance.
    if (req.body.followSystemTheme === undefined) {
      assignments.push('followSystemTheme = ?');
      params.push(0);
    }
  }
  if (req.body.followSystemTheme !== undefined) {
    if (typeof req.body.followSystemTheme !== 'boolean') {
      return res.status(400).json({ error: 'followSystemTheme must be a boolean.' });
    }
    assignments.push('followSystemTheme = ?');
    params.push(req.body.followSystemTheme ? 1 : 0);
  }
  if (req.body.showPastReminders !== undefined) {
    if (typeof req.body.showPastReminders !== 'boolean') {
      return res.status(400).json({ error: 'showPastReminders must be a boolean.' });
    }
    assignments.push('showPastReminders = ?');
    params.push(req.body.showPastReminders ? 1 : 0);
  }
  for (const field of ['inheritSharedLabels', 'inheritSharedBinders', 'useTwentyFourHourTime', 'moveCompletedChecklistItemsToBottom']) {
    if (req.body[field] === undefined) continue;
    if (typeof req.body[field] !== 'boolean') return res.status(400).json({ error: `${field} must be a boolean.` });
    assignments.push(`${field} = ?`); params.push(Number(req.body[field]));
  }
  if (assignments.length) {
    params.push(req.user.id);
    await run(`UPDATE users SET ${assignments.join(', ')} WHERE id = ?`, params);
  }
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  await withDatabaseTransaction(async () => {
    await workspaceSync.capture(req.user.id);
    await sharedOrganization.preferencesChanged(req.user.id, req.body);
  });
  res.json(publicUser(user));
}));

function mcpAccessResponse(user, tokenRow) {
  return {
    enabled: !!user.mcpEnabled,
    allowLockedNotes: !!user.mcpAllowLockedNotes,
    allowPermanentDelete: !!user.mcpAllowPermanentDelete,
    token: tokenRow ? {
      prefix: tokenRow.tokenPrefix,
      createdAt: tokenRow.createdAt,
      lastUsedAt: tokenRow.lastUsedAt || null
    } : null
  };
}

function externalCapabilitiesResponse(user) {
  return {
    allowLockedNotes: !!user.mcpAllowLockedNotes,
    allowPermanentDelete: !!user.mcpAllowPermanentDelete
  };
}

function oauthAccessResponse(user, grants) {
  return {
    enabled: !!user.oauthEnabled,
    ...externalCapabilitiesResponse(user),
    connections: grants.map(grant => ({
      id: grant.id,
      clientId: grant.clientId,
      clientName: grant.clientName,
      resource: grant.resource,
      scopes: String(grant.scope || '').split(/\s+/).filter(Boolean),
      authorizedAt: grant.authorizedAt,
      lastUsedAt: grant.lastUsedAt || null
    }))
  };
}

async function oauthGrantsForUser(userId) {
  return await all(
    `SELECT id, clientId, clientName, resource, scope, authorizedAt, lastUsedAt
     FROM oauth_grants WHERE userId = ? ORDER BY authorizedAt DESC`,
    [userId]
  );
}

app.get('/api/users/me/mcp-access', requireAuth, asyncRoute(async (req, res) => {
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  const token = await get('SELECT tokenPrefix, createdAt, lastUsedAt FROM mcp_tokens WHERE userId = ? ORDER BY id DESC LIMIT 1', [req.user.id]);
  res.json(mcpAccessResponse(user, token));
}));

app.post('/api/users/me/mcp-access/enable', requireAuth, asyncRoute(async (req, res) => {
  const rawToken = `kept_mcp_${randomHex(32)}`;
  const now = new Date().toISOString();
  await withDatabaseTransaction(async () => {
    await run(
      `DELETE FROM external_unlock_challenges
       WHERE principalType = 'mcp' AND principalId IN (SELECT id FROM mcp_tokens WHERE userId = ?)`,
      [req.user.id]
    );
    await run('DELETE FROM mcp_tokens WHERE userId = ?', [req.user.id]);
    await run(
      'INSERT INTO mcp_tokens (userId, tokenHash, tokenPrefix, createdAt) VALUES (?, ?, ?, ?)',
      [req.user.id, mcpTokenHash(rawToken), `${rawToken.slice(0, 17)}…`, now]
    );
    await run('UPDATE users SET mcpEnabled = 1 WHERE id = ?', [req.user.id]);
  });
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  const token = await get('SELECT tokenPrefix, createdAt, lastUsedAt FROM mcp_tokens WHERE userId = ? ORDER BY id DESC LIMIT 1', [req.user.id]);
  res.status(201).json({ ...mcpAccessResponse(user, token), accessToken: rawToken });
}));

app.patch('/api/users/me/mcp-access', requireAuth, asyncRoute(async (req, res) => {
  const assignments = [];
  const params = [];
  for (const [field, column] of [
    ['allowLockedNotes', 'mcpAllowLockedNotes'],
    ['allowPermanentDelete', 'mcpAllowPermanentDelete']
  ]) {
    if (req.body?.[field] === undefined) continue;
    if (typeof req.body[field] !== 'boolean') return res.status(400).json({ error: `${field} must be a boolean.` });
    assignments.push(`${column} = ?`);
    params.push(req.body[field] ? 1 : 0);
  }
  if (assignments.length) {
    params.push(req.user.id);
    await run(`UPDATE users SET ${assignments.join(', ')} WHERE id = ?`, params);
  }
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  const token = await get('SELECT tokenPrefix, createdAt, lastUsedAt FROM mcp_tokens WHERE userId = ? ORDER BY id DESC LIMIT 1', [req.user.id]);
  res.json(mcpAccessResponse(user, token));
}));

app.patch('/api/users/me/external-access/capabilities', requireAuth, asyncRoute(async (req, res) => {
  const assignments = [];
  const params = [];
  for (const [field, column] of [
    ['allowLockedNotes', 'mcpAllowLockedNotes'],
    ['allowPermanentDelete', 'mcpAllowPermanentDelete']
  ]) {
    if (req.body?.[field] === undefined) continue;
    if (typeof req.body[field] !== 'boolean') return res.status(400).json({ error: `${field} must be a boolean.` });
    assignments.push(`${column} = ?`);
    params.push(req.body[field] ? 1 : 0);
  }
  if (assignments.length) {
    params.push(req.user.id);
    await run(`UPDATE users SET ${assignments.join(', ')} WHERE id = ?`, params);
  }
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  res.json(externalCapabilitiesResponse(user));
}));

app.delete('/api/users/me/mcp-access', requireAuth, asyncRoute(async (req, res) => {
  await withDatabaseTransaction(async () => {
    await run(
      `DELETE FROM external_unlock_challenges
       WHERE principalType = 'mcp' AND principalId IN (SELECT id FROM mcp_tokens WHERE userId = ?)`,
      [req.user.id]
    );
    await run('DELETE FROM mcp_tokens WHERE userId = ?', [req.user.id]);
    await run('UPDATE users SET mcpEnabled = 0 WHERE id = ?', [req.user.id]);
  });
  res.status(204).end();
}));

app.get('/api/users/me/oauth-access', requireAuth, asyncRoute(async (req, res) => {
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  res.json(oauthAccessResponse(user, await oauthGrantsForUser(req.user.id)));
}));

app.post('/api/users/me/oauth-access/enable', requireAuth, asyncRoute(async (req, res) => {
  await run('UPDATE users SET oauthEnabled = 1 WHERE id = ?', [req.user.id]);
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  res.json(oauthAccessResponse(user, await oauthGrantsForUser(req.user.id)));
}));

app.delete('/api/users/me/oauth-access/connections/:grantId', requireAuth, asyncRoute(async (req, res) => {
  const grantId = Number(req.params.grantId);
  if (!Number.isInteger(grantId) || grantId <= 0) return res.status(400).json({ error: 'Invalid OAuth connection.' });
  const grant = await get('SELECT id FROM oauth_grants WHERE id = ? AND userId = ?', [grantId, req.user.id]);
  if (!grant) return res.status(404).json({ error: 'OAuth connection not found.' });
  await withDatabaseTransaction(async () => {
    await run("DELETE FROM external_unlock_challenges WHERE principalType = 'oauth' AND principalId = ?", [grantId]);
    await run('DELETE FROM oauth_grants WHERE id = ? AND userId = ?', [grantId, req.user.id]);
  });
  res.status(204).end();
}));

app.delete('/api/users/me/oauth-access', requireAuth, asyncRoute(async (req, res) => {
  await withDatabaseTransaction(async () => {
    await run(
      `DELETE FROM external_unlock_challenges
       WHERE principalType = 'oauth' AND principalId IN (SELECT id FROM oauth_grants WHERE userId = ?)`,
      [req.user.id]
    );
    await run('DELETE FROM oauth_grants WHERE userId = ?', [req.user.id]);
    await run('UPDATE users SET oauthEnabled = 0 WHERE id = ?', [req.user.id]);
  });
  res.status(204).end();
}));

// Marks the user as having had their starter/demo notes created. Idempotent —
// only sets the timestamp the first time. The client uses this server-side
// flag (instead of localStorage) so demos appear once across all devices and
// reliably even when first login goes through the 2FA path.
app.post('/api/users/me/mark-demo-notes-created', requireAuth, asyncRoute(async (req, res) => {
  if (!req.user.demoNotesCreatedAt) {
    await run('UPDATE users SET demoNotesCreatedAt = ? WHERE id = ?', [new Date().toISOString(), req.user.id]);
  }
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  res.json(publicUser(user));
}));

app.patch('/api/users/me/profile', requireAuth, databaseRoute(async (req, res) => {
  const displayName = String(req.body.displayName || req.user.displayName).trim() || req.user.username;
  if (displayName.length > 160) return res.status(400).json({error:'Display name is too long.'});
  const avatarDataUrl = String(req.body.avatarDataUrl || '');
  const avatarPreset = req.body.avatarPreset ? String(req.body.avatarPreset) : req.user.avatarPreset;

  if (avatarDataUrl) {
    // Restrict to raster image data URLs. SVG can carry <script> and is
    // rendered to many places (sharing list, collaborator chips, navbar).
    if (!/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(avatarDataUrl)) {
      return res.status(400).json({ error: 'Avatar must be a PNG, JPEG, GIF, or WEBP data URL.' });
    }
  }
  if (avatarDataUrl.length > 5000000) {
    return res.status(400).json({ error: 'Avatar image is too large.' });
  }

  await run('UPDATE users SET displayName = ?, avatarDataUrl = ?, avatarPreset = ? WHERE id = ?', [displayName, avatarDataUrl, avatarPreset, req.user.id]);
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  await broadcastProfileUpdate(user);
  res.json(publicUser(user));
}));

app.delete('/api/users/me', requireAuth, credentialChangeLimiter, asyncRoute(async (req, res) => {
  const currentPassword = String(req.body.currentPassword || '');
  const confirmation = String(req.body.confirmation || '');
  if (confirmation !== 'DELETE') {
    return res.status(400).json({ error: 'Type DELETE to confirm account deletion.' });
  }
  if (hashPassword(currentPassword, req.user.passwordSalt) !== req.user.passwordHash) {
    return res.status(400).json({ error: 'Current password is incorrect.' });
  }

  const deletedUserId = req.user.id;
  await deleteUserAndOwnedData(deletedUserId);
  broadcastRealtime([deletedUserId], { type: 'account-deleted' });
  res.status(204).end();
}));

app.get('/api/users', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const users = await all('SELECT * FROM users ORDER BY username');
  res.json(users.map(publicUser));
}));

app.post('/api/users', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  const user = await createUser({ ...req.body, role });
  res.status(201).json(publicUser(user));
}));

app.delete('/api/users/:id', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const userId = Number(req.params.id);
  if (req.user.id === userId) return res.status(400).json({ error: 'You cannot delete your own account while signed in.' });

  const user = await get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (await isOriginalAdminUser(userId)) {
    return res.status(403).json({ error: 'The original administrator account cannot be deleted.' });
  }

  if (user.role === 'admin') {
    const admins = await get(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
    if (admins.count <= 1) return res.status(400).json({ error: 'At least one administrator account is required.' });
  }

  await deleteUserAndOwnedData(userId);
  res.status(204).end();
}));

app.patch('/api/users/me/password', requireAuth, credentialChangeLimiter, asyncRoute(async (req, res) => {
  const currentPassword = String(req.body.currentPassword || '');
  const newPassword = String(req.body.newPassword || '');

  if (hashPassword(currentPassword, req.user.passwordSalt) !== req.user.passwordHash) {
    return res.status(400).json({ error: 'Current password is incorrect.' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }

  const newSalt = randomHex(16);
  const newHash = hashPassword(newPassword, newSalt);
  await run('UPDATE users SET passwordHash = ?, passwordSalt = ? WHERE id = ?', [newHash, newSalt, req.user.id]);
  // Invalidate all other sessions for this user
  await run('DELETE FROM sessions WHERE userId = ? AND token != ?', [req.user.id, req.token]);
  res.json({ success: true });
}));

app.patch('/api/users/:id/reset-password', requireAuth, requireAdmin, credentialChangeLimiter, asyncRoute(async (req, res) => {
  const userId = Number(req.params.id);
  const newPassword = String(req.body.newPassword || '');

  const user = await get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  const newSalt = randomHex(16);
  const newHash = hashPassword(newPassword, newSalt);
  await run('UPDATE users SET passwordHash = ?, passwordSalt = ? WHERE id = ?', [newHash, newSalt, userId]);
  // Force the target user to re-authenticate everywhere
  await run('DELETE FROM sessions WHERE userId = ?', [userId]);
  closeRealtimeClientsForUser(userId, 'Password was reset.');
  res.json({ success: true });
}));

app.patch('/api/users/:id/toggle-enabled', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const userId = Number(req.params.id);
  const enabled = req.body.enabled ? 1 : 0;

  const user = await get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (req.user.id === userId) return res.status(400).json({ error: 'You cannot disable your own account.' });

  await run('UPDATE users SET enabled = ? WHERE id = ?', [enabled, userId]);
  if (!enabled) {
    await run('DELETE FROM sessions WHERE userId = ?', [userId]);
    closeRealtimeClientsForUser(userId);
  }
  const updated = await get('SELECT * FROM users WHERE id = ?', [userId]);
  res.json(publicUser(updated));
}));

// Promote a user to admin or make an admin a regular user (#210), without
// letting the server lose its last way in.
app.patch('/api/users/:id/role', requireAuth, requireAdmin, databaseRoute(async (req, res) => {
  const userId = Number(req.params.id);
  const role = req.body?.role;
  if (role !== 'admin' && role !== 'user') return res.status(400).json({ error: 'Role must be user or admin.' });
  const user = await get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (req.user.id === userId) return res.status(400).json({ error: 'You cannot change your own role.' });
  if (role === 'user' && user.role === 'admin') {
    if (await isOriginalAdminUser(userId)) {
      return res.status(403).json({ error: 'The original administrator account must stay an administrator.' });
    }
    const others = await get(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND enabled = 1 AND id != ?`, [userId]);
    if (others.count < 1) return res.status(400).json({ error: 'At least one administrator account is required.' });
    // With password sign-in off, the server won't start without an admin linked to SSO.
    const { issuer } = oidcSettings();
    if (passwordLoginDisabled() && user.enabled && await get('SELECT 1 FROM oidc_identities WHERE userId = ? AND issuer = ?', [userId, issuer])) {
      const linked = await get(`SELECT COUNT(*) AS count FROM users JOIN oidc_identities ON oidc_identities.userId = users.id
        WHERE users.role = 'admin' AND users.enabled = 1 AND users.id != ? AND oidc_identities.issuer = ?`, [userId, issuer]);
      if (linked.count < 1) {
        return res.status(400).json({ error: 'Password sign-in is off, so at least one administrator must be linked to single sign-on.' });
      }
    }
  }
  if (user.role !== role) await run('UPDATE users SET role = ? WHERE id = ?', [role, userId]);
  res.json(publicUser(await get('SELECT * FROM users WHERE id = ?', [userId])));
}));

// Public, generic managed-hosting metadata: whether this instance is
// managed, by whom, where to manage the account, and the storage
// allocation. Safe to expose pre-login (mirrors /api/settings/registration)
// since it contains no secrets. All fields are blank/false for ordinary
// self-hosting, where no KEPT_MANAGED_* env vars are set.
app.get('/api/settings/managed-hosting', asyncRoute(async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    managed: MANAGED_HOSTING_ENABLED,
    providerName: MANAGED_HOSTING_ENABLED ? MANAGED_PROVIDER_NAME : '',
    accountUrl: MANAGED_HOSTING_ENABLED ? MANAGED_ACCOUNT_URL : '',
    externalBackups: MANAGED_EXTERNAL_BACKUPS,
    quotaBytes: STORAGE_QUOTA_BYTES,
    notice: managedNotice.notice
  });
}));

// Authenticated storage usage, for the Settings page and for managed
// hosting portals that want to show the same numbers. usedBytes/percentUsed
// are always reported; quotaBytes/remainingBytes are null when no quota is
// configured (ordinary self-hosting).
app.get('/api/settings/storage', requireAuthOrMetricsToken, asyncRoute(async (_req, res) => {
  const usedBytes = await getStorageUsageBytes();
  const quotaBytes = STORAGE_QUOTA_BYTES;
  res.json({
    usedBytes,
    quotaBytes,
    remainingBytes: quotaBytes ? Math.max(0, quotaBytes - usedBytes) : null,
    percentUsed: quotaBytes ? Math.min(100, Math.round((usedBytes / quotaBytes) * 1000) / 10) : null
  });
}));

// Safe health check for managed-hosting provisioners/load balancers: no
// secrets, no user data, just enough to tell "alive" from "broken."
app.get('/api/health', asyncRoute(async (_req, res) => {
  const checks = { database: false, dataDirectoryWritable: false };
  try {
    await get('SELECT 1');
    checks.database = true;
  } catch {}
  try {
    const probePath = path.join(dataDir, `.health-${process.pid}`);
    await fs.promises.writeFile(probePath, '');
    await fs.promises.unlink(probePath);
    checks.dataDirectoryWritable = true;
  } catch {}
  const healthy = checks.database && checks.dataDirectoryWritable;
  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'unhealthy', version: KEPT_VERSION, checks });
}));

app.get('/api/settings/registration', asyncRoute(async (_req, res) => {
  const selfRegistrationEnabled = await getAppSetting('selfRegistrationEnabled', 'false');
  const requireApproval = await getAppSetting('requireApproval', 'true');
  res.json({
    selfRegistrationEnabled: selfRegistrationEnabled === 'true',
    passwordLoginEnabled: !passwordLoginDisabled(),
    requireApproval: requireApproval === 'true'
  });
}));

app.patch('/api/settings/registration', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  if (req.body.selfRegistrationEnabled !== undefined) {
    await setAppSetting('selfRegistrationEnabled', String(!!req.body.selfRegistrationEnabled));
  }
  if (req.body.requireApproval !== undefined) {
    await setAppSetting('requireApproval', String(!!req.body.requireApproval));
  }
  const selfRegistrationEnabled = await getAppSetting('selfRegistrationEnabled', 'false');
  const requireApproval = await getAppSetting('requireApproval', 'true');
  res.json({
    selfRegistrationEnabled: selfRegistrationEnabled === 'true',
    passwordLoginEnabled: !passwordLoginDisabled(),
    requireApproval: requireApproval === 'true'
  });
}));

// ─── Invite a user by email ─────────────────────────────────────────────
// Generic, optional, off by default: needs an admin to explicitly enable
// it (inviteByEmailEnabled), and that toggle only appears at all when
// KEPT_SMTP_* has actually been configured - see server/mailer.js. With
// neither set, this entire feature is invisible; nothing about it is
// specific to any managed-hosting provider.
app.get('/api/settings/invites', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const inviteByEmailEnabled = await getAppSetting('inviteByEmailEnabled', 'false');
  res.json({
    smtpConfigured: mailer.isConfigured(),
    inviteByEmailEnabled: mailer.isConfigured() && inviteByEmailEnabled === 'true' && !passwordLoginDisabled()
  });
}));

app.patch('/api/settings/invites', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  if (!mailer.isConfigured()) {
    return res.status(400).json({ error: 'No email server is configured for this instance.' });
  }
  if (req.body.inviteByEmailEnabled !== undefined) {
    await setAppSetting('inviteByEmailEnabled', String(!!req.body.inviteByEmailEnabled));
  }
  const inviteByEmailEnabled = await getAppSetting('inviteByEmailEnabled', 'false');
  res.json({ smtpConfigured: true, inviteByEmailEnabled: inviteByEmailEnabled === 'true' && !passwordLoginDisabled() });
}));

app.post('/api/users/invite', requireAuth, requireAdmin, inviteLimiter, requirePasswordLoginEnabled, asyncRoute(async (req, res) => {
  const enabled = await getAppSetting('inviteByEmailEnabled', 'false');
  if (!mailer.isConfigured() || enabled !== 'true') {
    return res.status(403).json({ error: 'Inviting users by email is not enabled on this server.' });
  }
  const email = String(req.body.email || '').trim();
  if (!validateEmail(email) || !email) {
    return res.status(400).json({ error: 'A valid email address is required.' });
  }
  if (await emailInUse(email)) return res.status(409).json({ error: 'An account with that email address already exists.' });
  const role = req.body.role === 'admin' ? 'admin' : 'user';

  const token = randomHex(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  await run(
    'INSERT INTO user_invites (email, role, tokenHash, invitedByUserId, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)',
    [email, role, mcpTokenHash(token), req.user.id, now.toISOString(), expiresAt]
  );

  const baseUrl = stripTrailingSlashes(process.env.BASE_URL || `${req.protocol}://${req.get('host')}`);
  const acceptUrl = `${baseUrl}/invite/${token}`;
  await mailer.sendMail({
    to: email,
    subject: `You're invited to a Kept server`,
    text: `${req.user.displayName || req.user.username} invited you to their Kept notes server.\n\n` +
      `Set up your account: ${acceptUrl}\n\n` +
      `Server address: ${baseUrl}\n\n` +
      `This invitation expires in 7 days. If you weren't expecting this, you can ignore this email.`
  });

  res.status(201).json({ email, expiresAt });
}));

app.get('/api/invites/:token', requirePasswordLoginEnabled, asyncRoute(async (req, res) => {
  const invite = await get(
    'SELECT * FROM user_invites WHERE tokenHash = ?',
    [mcpTokenHash(String(req.params.token || ''))]
  );
  if (!invite || invite.acceptedAt) return res.status(404).json({ error: 'This invitation is no longer valid.' });
  if (new Date(invite.expiresAt).getTime() < Date.now()) return res.status(410).json({ error: 'This invitation has expired.' });
  res.json({ email: invite.email, role: invite.role });
}));

app.post('/api/invites/:token/accept', inviteAcceptLimiter, requirePasswordLoginEnabled, asyncRoute(async (req, res) => {
  const invite = await get(
    'SELECT * FROM user_invites WHERE tokenHash = ?',
    [mcpTokenHash(String(req.params.token || ''))]
  );
  if (!invite || invite.acceptedAt) return res.status(404).json({ error: 'This invitation is no longer valid.' });
  if (new Date(invite.expiresAt).getTime() < Date.now()) return res.status(410).json({ error: 'This invitation has expired.' });

  const { username, displayName, password } = req.body;
  let user;
  try {
    user = await createUser({ username, displayName, password, email: invite.email, role: invite.role });
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE constraint failed')) {
      return res.status(409).json({ error: 'That username is already taken.' });
    }
    return res.status(e.status || 500).json({ error: e.message || 'Could not create account.' });
  }
  await run('UPDATE user_invites SET acceptedAt = ?, acceptedUserId = ? WHERE id = ?',
    [new Date().toISOString(), user.id, invite.id]);

  const session = await createSession(user);
  res.status(201).json(session);
}));

app.get('/api/admin/backup/status', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const schedule = await getAppSetting('backupSchedule', 'none');
  const backupTime = await getAppSetting('backupTime', '03:00');
  const lastAutomatedAt = await getAppSetting('lastAutomatedBackupAt', null);
  const lastManualAt = await getAppSetting('lastManualBackupAt', null);
  const backupDir = path.join(dataDir, 'backups');
  const absolutePath = path.resolve(backupDir);
  let files = [];
  if (fs.existsSync(backupDir)) {
    files = fs.readdirSync(backupDir)
      .filter(f => resolveBackupFilePath(f) && fs.lstatSync(path.join(backupDir, f)).isFile())
      .map(f => {
        const stats = fs.statSync(path.join(backupDir, f));
        return { filename: f, size: stats.size, createdAt: stats.birthtime };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  const retention = await getBackupRetentionPolicy();
  res.json({ schedule, backupTime, lastAutomatedAt, lastManualAt, files, absolutePath, retention });
}));

app.post('/api/admin/backup/retention', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  if (MANAGED_EXTERNAL_BACKUPS) return res.status(409).json({ error: 'Backup retention is handled externally.' });
  const retention = backupRetention.normalizeRetentionPolicy(req.body?.retention);
  await setAppSetting('backupRetention', JSON.stringify(retention));
  // Apply now so the admin sees the result; if a backup is running, the
  // policy is applied when that backup finishes instead.
  let deleted = [], applied = true;
  try { deleted = await backupTask(applyBackupRetention); }
  catch (error) { if (error.status !== 409) throw error; applied = false; }
  res.json({ success: true, retention, deleted, applied });
}));


app.post('/api/admin/backup/schedule', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  if (MANAGED_EXTERNAL_BACKUPS) return res.status(409).json({ error: 'Backup scheduling is handled externally.' });
  const { schedule, backupTime } = req.body;
  if (schedule && !['none', 'daily', 'weekly', 'monthly'].includes(schedule)) {
    return res.status(400).json({ error: 'Invalid schedule.' });
  }
  if (schedule) await setAppSetting('backupSchedule', schedule);
  if (backupTime) await setAppSetting('backupTime', backupTime);
  res.json({ success: true, schedule, backupTime });
}));


const runManualBackup = createExclusiveTask('Another backup is already in progress.');
const manualBackupRoute = handler => asyncRoute((req, res) => runManualBackup(handler, req, res));

app.post('/api/admin/backup/now', requireAuth, requireAdmin, backupLimiter, manualBackupRoute(async (_req, res) => {
  try {
    const filename = await performBackup(true);
    res.json({ success: true, filename });
  } catch (e) {
    res.status(e.status || 500).json({ error: 'Backup failed: ' + e.message });
  }
}));

app.post('/api/admin/backup/full', requireAuth, requireAdmin, backupLimiter, manualBackupRoute(async (_req, res) => {
  await backupTask(async () => {
    const result = await fullBackup.createFullBackup({
      backupDir: path.join(dataDir, 'backups'), uploadDir, attachmentDir, version: KEPT_VERSION, vapidKeys,
      snapshot: (destination, copyMedia) => withDatabaseLock(async () => {
        await rawRun(db, 'VACUUM INTO ?', [destination]);
        await copyMedia();
      })
    });
    await setAppSetting('lastManualBackupAt', new Date().toISOString());
    await pruneQuotaBackups();
    await applyBackupRetention();
    res.json({ success: true, ...result });
  });
}));

app.post('/api/admin/users/:id/disable-2fa', requireAuth, requireAdmin, credentialChangeLimiter, asyncRoute(async (req, res) => {
  const userId = parseInt(req.params.id);
  const user = await get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  await run('UPDATE users SET totpSecret = NULL, totpBackupCodes = NULL, totpEnabled = 0 WHERE id = ?', [userId]);
  res.json({ success: true, message: '2FA disabled for user.' });
}));

app.get('/api/admin/update-status', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const trace = createPerfTrace('admin-update-status');
  const latest = getCachedLatestRelease();
  refreshLatestReleaseInBackground();
  trace.mark('cache');

  // Fetch any dismissals this admin has set for the current latest version.
  // A "forever" dismissal silences this version permanently for them; a
  // regular dismissal silences for 30 days.
  let dismissedUntil = null;
  let dismissedForever = false;
  if (latest?.version) {
    const dismissal = await get(
      'SELECT dismissedAt, forever FROM update_dismissals WHERE userId = ? AND version = ?',
      [req.user.id, latest.version]
    );
    trace.mark('dismissal-query', { latest: latest.version, hasDismissal: !!dismissal });
    if (dismissal) {
      dismissedForever = !!dismissal.forever;
      if (!dismissedForever && dismissal.dismissedAt) {
        const until = new Date(new Date(dismissal.dismissedAt).getTime() + 30 * 24 * 60 * 60 * 1000);
        dismissedUntil = until.toISOString();
      }
    }
  } else {
    trace.mark('dismissal-query-skipped');
  }

  const isOutdated = latest?.version ? compareVersion(latest.version, KEPT_VERSION) > 0 : false;
  const now = new Date();
  const suppressed =
    dismissedForever ||
    (dismissedUntil && new Date(dismissedUntil) > now);

  sendJsonWithPerf(res, trace, {
    current: KEPT_VERSION,
    latest: latest?.version || null,
    releaseUrl: latest?.url || null,
    releaseNotes: latest?.notes || null,
    publishedAt: latest?.publishedAt || null,
    isOutdated,
    suppressed: !!suppressed,
    dismissedForever,
    dismissedUntil,
    checkedAt: updateCheckCache.fetchedAt ? new Date(updateCheckCache.fetchedAt).toISOString() : null,
    checkError: updateCheckCache.error
  });
}));

app.post('/api/admin/update-status/dismiss', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const version = String(req.body.version || '').trim().replace(/^v/i, '');
  if (!version) return res.status(400).json({ error: 'version is required.' });
  const forever = !!req.body.forever;
  await run(
    `INSERT INTO update_dismissals (userId, version, dismissedAt, forever)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(userId, version) DO UPDATE SET dismissedAt = excluded.dismissedAt, forever = excluded.forever`,
    [req.user.id, version, new Date().toISOString(), forever ? 1 : 0]
  );
  res.status(204).end();
}));

// "Kept was updated to X" on managed servers, for every signed-in user, for
// a week after the update, until they dismiss that version.
app.get('/api/whats-new', requireAuth, asyncRoute(async (req, res) => {
  if (!MANAGED_HOSTING_ENABLED) return res.json(null);
  let updated = null;
  try { updated = JSON.parse(await getAppSetting('updated_to', 'null')); } catch {}
  const version = typeof updated?.version === 'string' && RELEASE_VERSION.test(updated.version) ? updated.version : '';
  const at = Date.parse(updated?.at || '');
  if (!version || !Number.isFinite(at) || Date.now() - at > WHATS_NEW_DAYS * 24 * 60 * 60 * 1000) return res.json(null);
  if (await get('SELECT 1 FROM whats_new_dismissals WHERE userId = ? AND version = ?', [req.user.id, version])) return res.json(null);
  res.json({ version, releaseUrl: `https://github.com/ericerkz/kept/releases/tag/v${version}` });
}));

app.post('/api/whats-new/dismiss', requireAuth, asyncRoute(async (req, res) => {
  const version = String(req.body?.version || '').trim().replace(/^v/i, '');
  if (!RELEASE_VERSION.test(version) || version.length > 40) return res.status(400).json({ error: 'A valid version is required.' });
  await run(`INSERT INTO whats_new_dismissals (userId, version, dismissedAt) VALUES (?, ?, ?)
     ON CONFLICT(userId, version) DO UPDATE SET dismissedAt = excluded.dismissedAt`, [req.user.id, version, new Date().toISOString()]);
  res.json({ success: true });
}));



function resolveBackupFilePath(filename) {
  // Reject any filename containing path separators or traversal segments
  // before path.join silently normalizes them out of the backup dir.
  if (typeof filename !== 'string') return null;
  if (!/^backup-[A-Za-z0-9._-]+\.(?:sqlite|zip)$/.test(filename)) return null;
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) return null;
  const backupDir = path.resolve(path.join(dataDir, 'backups'));
  const resolved = path.resolve(path.join(backupDir, filename));
  if (resolved !== path.join(backupDir, filename)) return null;
  if (!resolved.startsWith(backupDir + path.sep)) return null;
  if (fs.existsSync(resolved) && !fs.lstatSync(resolved).isFile()) return null;
  return resolved;
}

app.get('/api/admin/backup/download/:filename', requireAuth, requireAdmin, (req, res) => {
  const filePath = resolveBackupFilePath(req.params.filename);
  if (!filePath) return res.status(400).end();
  if (!fs.existsSync(filePath)) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length');
  res.download(filePath);
});

app.delete('/api/admin/backup/:filename', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const filePath = resolveBackupFilePath(req.params.filename);
  if (!filePath) return res.status(400).end();
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  res.status(204).end();
}));

app.post('/api/auth/register', registerLimiter, requirePasswordLoginEnabled, asyncRoute(async (req, res) => {
  const regEnabled = await getAppSetting('selfRegistrationEnabled', 'false');
  if (regEnabled !== 'true') {
    return res.status(403).json({ error: 'Self-registration is not enabled.' });
  }

  const { username, displayName, email, password } = req.body;
  if (!email || !validateEmail(email)) {
    return res.status(400).json({ error: 'A valid email address is required.' });
  }

  const requireApproval = await getAppSetting('requireApproval', 'true');
  const needsApproval = requireApproval === 'true';

  try {
    const user = await createUser({
      username,
      displayName,
      password,
      email,
      role: 'user',
      enabled: !needsApproval
    });
    res.status(201).json({
      success: true,
      needsApproval,
      message: needsApproval
        ? 'Account created. An administrator must approve your account before you can sign in.'
        : 'Account created successfully. You can now sign in.'
    });
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE constraint failed')) {
      return res.status(409).json({ error: 'That username is already taken.' });
    }
    return res.status(e.status || 500).json({ error: e.message || 'Could not create account.' });
  }
}));

// Binder sharing uses server identities; names remain personal organization labels.
app.get('/api/binders', requireAuth, asyncRoute(async (req,res) => {
  const result = await withDatabaseTransaction(async () => {
    const resources = await workspaceSync.resources(req.user.id);
    const result = { binders:resources.binders, sharingSupported:true };
    if (req.query.includeSharing === '1') {
      // Edit-binder previews only expose this person's own sharing choices.
      // Send each profile once, even when it belongs to several binders.
      result.memberships = await all(`SELECT m.binderId,m.userId,m.access FROM binder_members m
        JOIN binders b ON b.id=m.binderId WHERE b.userId=? ORDER BY m.binderId,m.userId`,[req.user.id]);
      result.users = (await all(`SELECT u.* FROM users u WHERE EXISTS
        (SELECT 1 FROM binder_members m JOIN binders b ON b.id=m.binderId WHERE m.userId=u.id AND b.userId=?)
        ORDER BY u.displayName COLLATE NOCASE,u.username`,[req.user.id])).map(publicCollaborator);
    }
    return result;
  });
  res.json(result);
}));

async function accessibleBinder(binderId,userId,ownerOnly = false) {
  return get(`SELECT b.*,u.displayName AS ownerDisplayName,u.username AS ownerUsername FROM binders b
    JOIN users u ON u.id = b.userId WHERE b.id = ? AND (b.userId = ? ${ownerOnly ? '' : 'OR EXISTS (SELECT 1 FROM binder_members m WHERE m.binderId = b.id AND m.userId = ?)'} )`,
    ownerOnly ? [binderId,userId] : [binderId,userId,userId]);
}
async function binderMembers(binderId) {
  return (await all(`SELECT u.*, m.access AS binderAccess FROM users u JOIN binder_members m ON m.userId = u.id WHERE m.binderId = ?
    ORDER BY u.displayName COLLATE NOCASE,u.username`, [binderId]))
    .map(user => ({ ...publicCollaborator(user), access: user.binderAccess === 'view' ? 'view' : 'edit' }));
}
async function publishBinderSharing(binder,recipients) {
  const notes = await all('SELECT id FROM notes WHERE (ownerUserId = ? AND lower(binder) = lower(?)) OR id IN (SELECT noteId FROM binder_notes WHERE binderId=?)', [binder.userId,binder.name,binder.id]);
  for (const note of notes) await broadcastNoteChange(note.id,'collaborators-updated');
  for (const userId of recipients) await workspaceSync.capture(userId);
  broadcastRealtime(recipients,{ type:'notes-changed',action:'binders-updated' });
}
app.get('/api/binders/:id/members', requireAuth, asyncRoute(async (req,res) => {
  const result = await withDatabaseTransaction(async () => {
    const binder = await accessibleBinder(Number(req.params.id),req.user.id);
    return binder ? { binder,members:await binderMembers(binder.id),canManage:binder.userId === req.user.id } : null;
  });
  if (!result) return res.status(404).json({error:'Binder not found.'});
  res.json(result);
}));
app.put('/api/binders/:id/members', requireAuth, databaseRoute(async (req,res) => {
  const binder = await accessibleBinder(Number(req.params.id),req.user.id,true);
  if (!binder) return res.status(404).json({error:'Binder not found.'});
  const recipients = await binderSharing.replaceMembers(binder,req.body.userIds,req.body.viewOnlyUserIds);
  await publishBinderSharing(binder,recipients);
  res.json({ binder,members:await binderMembers(binder.id),canManage:true });
}));
app.delete('/api/binders/:id/membership', requireAuth, databaseRoute(async (req,res) => {
  const binder = await accessibleBinder(Number(req.params.id),req.user.id);
  if (!binder || binder.userId === req.user.id) return res.status(404).json({error:'Shared binder not found.'});
  await run('DELETE FROM binder_members WHERE binderId = ? AND userId = ?', [binder.id,req.user.id]);
  await publishBinderSharing(binder,[binder.userId,req.user.id]);
  res.status(204).end();
}));

app.get('/api/sharing/users', requireAuth, asyncRoute(async (req, res) => {
  const users = await all(
    `SELECT users.id, users.username, users.displayName, users.avatarDataUrl, users.avatarPreset,
            COUNT(notes.id) AS shareCount
     FROM users
     LEFT JOIN note_collaborators ON note_collaborators.userId = users.id
     LEFT JOIN notes ON notes.id = note_collaborators.noteId AND notes.ownerUserId = ?
     WHERE users.id != ?
     GROUP BY users.id
     ORDER BY shareCount DESC, users.displayName COLLATE NOCASE, users.username COLLATE NOCASE`,
    [req.user.id, req.user.id]
  );
  res.json(users.map(u => ({
    ...publicCollaborator(u),
    online: realtimeClients.has(u.id)
  })));
}));

function notePasscodeHash(passcode, salt, algorithm = 'pbkdf2') {
  if (algorithm === 'sha256') {
    return crypto.createHash('sha256').update(`${salt}:${passcode}`).digest('base64url');
  }
  return crypto.pbkdf2Sync(String(passcode), String(salt), 150000, 32, 'sha256').toString('base64url');
}

function verifyNotePasscode(note, passcode) {
  const stored = String(note?.lockHash || '');
  const [algorithm, expected] = stored.split(':', 2);
  if (!expected || !['pbkdf2', 'sha256'].includes(algorithm)) return false;
  const actual = notePasscodeHash(passcode, note.lockSalt || '', algorithm);
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

async function mcpNoteIsUnlocked(req, noteId) {
  if (!req.mcpToken) return true;
  if (!req.mcpCapabilities?.allowLockedNotes) return false;
  const row = await get(
    `SELECT token FROM external_unlock_challenges
     WHERE principalType = ? AND principalId = ? AND noteId = ? AND approved = 1 AND expiresAt > ?
     ORDER BY createdAt DESC LIMIT 1`,
    [req.mcpToken.type, req.mcpToken.id, noteId, new Date().toISOString()]
  );
  return !!row;
}

const EXTERNAL_LOCKED_NOTE_METADATA = new Set([
  'id', 'syncId', 'ownerUserId', 'noteTitle', 'title', 'pinned', 'bgColor',
  'isCbox', 'labels', 'binder', 'locked', 'completedChecklistCollapsed',
  'archived', 'trashed', 'trashedAt', 'sortOrder', 'createdAt', 'updatedAt',
  'collaborators', 'ownerDisplayName', 'ownerUsername', 'ownerAvatarPreset',
  'lastEditorUserId', 'lastEditorDisplayName', 'isDemo', 'isCardPreview',
  'ownerOnline', 'type', 'collaboratorUserIds'
]);

function mcpNoteResponse(note, includeLockedContent) {
  // A locked response is an explicit metadata projection. Extra client fields
  // can contain content too, so clearing only noteBody is not sufficient.
  const result = note.locked && !includeLockedContent
    ? Object.fromEntries(Object.entries(note).filter(([key]) => EXTERNAL_LOCKED_NOTE_METADATA.has(key)))
    : { ...note };
  delete result.lockSalt;
  delete result.lockHash;
  delete result.ownerAvatarDataUrl;
  delete result.lwwPhysicalMs;
  delete result.lwwLogical;
  delete result.lwwDeviceId;
  delete result.lwwOperationId;
  if (result.locked && !includeLockedContent) {
    result.noteBody = '';
    result.checkBoxes = [];
    result.images = [];
    result.attachments = [];
    result.bgImage = '';
    result.previewText = '';
    result.bodyPreview = '';
    result.checklistPreview = [];
    result.linkCount = 0;
    result.attachmentCount = 0;
    result.hasMoreImages = false;
    result.hasAttachments = false;
    result.lockedContentAvailable = false;
  } else if (result.locked) {
    result.lockedContentAvailable = true;
  }
  return result;
}

async function externalNoteAccessAllowed(req, note) {
  return !req.mcpToken || !note.locked || await mcpNoteIsUnlocked(req, note.id);
}

// Shared by all tokens for this account/note and persisted across restarts.
// Call inside withDatabaseTransaction so simultaneous requests cannot bypass it.
async function externalUnlockBudget(userId, noteId) {
  const now = Date.now();
  await run(`INSERT INTO external_unlock_limits (userId, noteId, windowStartMs)
    VALUES (?, ?, ?) ON CONFLICT(userId, noteId) DO UPDATE SET
      windowStartMs = excluded.windowStartMs, failedAttempts = 0
    WHERE external_unlock_limits.windowStartMs <= ?`,
  [userId, noteId, now, now - 15 * 60 * 1000]);
  return get('SELECT * FROM external_unlock_limits WHERE userId = ? AND noteId = ?', [userId, noteId]);
}

function sendExternalUnlockLimit(res, budget) {
  const retryAfter = Math.max(1, Math.ceil((budget.windowStartMs + 15 * 60 * 1000 - Date.now()) / 1000));
  const minutes = Math.ceil(retryAfter / 60);
  res.set('Retry-After', String(retryAfter));
  return res.status(429).send(`Too many incorrect passcodes. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`);
}

const externalUnlockLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, key: 'external-unlock' });

app.get('/api/oauth/me', requireAuth, (req, res) => {
  res.json({
    id: req.user.id,
    username: req.user.username,
    displayName: req.user.displayName,
    email: req.user.email || '',
    role: req.user.role
  });
});

app.get('/api/mcp/status', requireAuth, (req, res) => {
  res.json({
    enabled: true,
    userId: req.user.id,
    allowLockedNotes: !!req.mcpCapabilities?.allowLockedNotes,
    allowPermanentDelete: !!req.mcpCapabilities?.allowPermanentDelete
  });
});

app.post('/api/mcp/locked-notes/:noteId/unlock', requireAuth, asyncRoute(async (req, res) => {
  if (!req.mcpCapabilities?.allowLockedNotes) {
    return res.status(403).json({ error: 'Locked-note access is disabled in Kept settings.' });
  }
  const noteId = Number(req.params.noteId);
  const note = await getAccessibleNote(noteId, req.user.id);
  if (!note) return res.status(404).json({ error: 'Note not found.' });
  if (!note.locked) return res.json({ unlocked: true, expiresAt: null });
  // Only the Kept app holds the key; the server couldn't decrypt it for you.
  if (isEncryptedLock(note)) {
    return res.status(409).json({ code: 'NOTE_ENCRYPTED', error: 'This note is encrypted. Only the Kept app can open it, so external apps can’t unlock it.' });
  }
  if (await mcpNoteIsUnlocked(req, noteId)) return res.json({ unlocked: true, expiresAt: null });

  const challenge = randomHex(32);
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + 10 * 60 * 1000).toISOString();
  const limited = await withDatabaseTransaction(async () => {
    const budget = await externalUnlockBudget(req.user.id, noteId);
    if (budget.failedAttempts >= 5) return budget;
    await run(
      `INSERT INTO external_unlock_challenges
       (token, principalType, principalId, userId, noteId, approved, createdAt, expiresAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      [challenge, req.mcpToken.type, req.mcpToken.id, req.user.id, noteId, createdAt.toISOString(), expiresAt]
    );
    return null;
  });
  if (limited) return sendExternalUnlockLimit(res, limited);
  const publicOrigin = stripTrailingSlashes(process.env.BASE_URL || `${req.protocol}://${req.get('host')}`);
  res.status(201).json({
    unlocked: false,
    unlockUrl: `${publicOrigin}/api/mcp/unlock/${challenge}`,
    expiresAt
  });
}));

app.get('/api/mcp/locked-notes/:noteId/unlock', requireAuth, asyncRoute(async (req, res) => {
  const noteId = Number(req.params.noteId);
  res.json({ unlocked: await mcpNoteIsUnlocked(req, noteId) });
}));

app.get('/api/mcp/unlock/:challenge', asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const challenge = await get(
    `SELECT c.*, n.noteTitle FROM external_unlock_challenges c
     JOIN notes n ON n.id = c.noteId
     WHERE c.token = ? AND c.expiresAt > ?`,
    [String(req.params.challenge || ''), new Date().toISOString()]
  );
  if (!challenge) return res.status(404).send('This unlock request is invalid or has expired.');
  if (challenge.approved) return res.send('This note is already unlocked for external access. You can close this page.');
  const budget = await get('SELECT * FROM external_unlock_limits WHERE userId = ? AND noteId = ?', [challenge.userId, challenge.noteId]);
  if (budget?.failedAttempts >= 5 && budget.windowStartMs + 15 * 60 * 1000 > Date.now()) {
    return sendExternalUnlockLimit(res, budget);
  }
  const safeTitle = escapeHtml(plainText(challenge.noteTitle || '') || 'Locked note');
  res.type('html').send(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unlock Kept note</title><style>body{background:#202124;color:#e8eaed;font:16px system-ui;margin:0;padding:32px}main{max-width:420px;margin:10vh auto}input,button{box-sizing:border-box;font:inherit;width:100%;padding:12px;margin-top:12px}button{background:#fbbc04;border:0;color:#202124;font-weight:700;cursor:pointer}.hint{color:#9aa0a6;font-size:13px}</style></head><body><main><h1>Unlock ${safeTitle}</h1><p>Enter this note's Kept passcode. It is sent directly to your Kept server and is not shared with the connected client or model.</p><form method="post"><input type="password" name="passcode" autocomplete="current-password" required autofocus><button type="submit">Unlock for 5 minutes</button></form><p class="hint">This only unlocks this note for the requesting connection.</p></main></body></html>`);
}));

app.post('/api/mcp/unlock/:challenge', externalUnlockLimiter, express.urlencoded({ extended: false, limit: '8kb' }), asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const outcome = await withDatabaseTransaction(async () => {
    const challenge = await get(
      `SELECT c.*, n.locked, n.lockSalt, n.lockHash FROM external_unlock_challenges c
       JOIN notes n ON n.id = c.noteId
       JOIN users u ON u.id = c.userId
       WHERE c.token = ? AND c.expiresAt > ? AND u.mcpAllowLockedNotes = 1
         AND ((c.principalType = 'mcp' AND u.mcpEnabled = 1)
           OR (c.principalType = 'oauth' AND u.oauthEnabled = 1))`,
      [String(req.params.challenge || ''), new Date().toISOString()]
    );
    if (!challenge) return { status: 404 };
    const budget = await externalUnlockBudget(challenge.userId, challenge.noteId);
    if (budget.failedAttempts >= 5 || Number(challenge.failedAttempts || 0) >= 5) return { budget };
    if (!verifyNotePasscode(challenge, String(req.body?.passcode || ''))) {
      await run('UPDATE external_unlock_limits SET failedAttempts = failedAttempts + 1 WHERE userId = ? AND noteId = ?', [challenge.userId, challenge.noteId]);
      await run('UPDATE external_unlock_challenges SET failedAttempts = failedAttempts + 1 WHERE token = ?', [challenge.token]);
      if (budget.failedAttempts + 1 >= 5) return { budget };
      return { status: 401 };
    }
    // Replaying an already-approved link must not extend its authorization.
    if (!challenge.approved) {
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      await run('UPDATE external_unlock_challenges SET approved = 1, expiresAt = ? WHERE token = ?', [expiresAt, challenge.token]);
    }
    return { status: 200 };
  });
  if (outcome.budget) return sendExternalUnlockLimit(res, outcome.budget);
  if (outcome.status === 404) return res.status(404).send('This unlock request is invalid or has expired.');
  if (outcome.status === 401) return res.status(401).send('Incorrect passcode. Go back and try again.');
  res.send('Note unlocked for external access for five minutes. You can close this page.');
}));

app.get('/api/users/search', requireAuth, asyncRoute(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  const like = `%${q.toLowerCase()}%`;
  const users = await all(
    `SELECT id, username, displayName, avatarDataUrl, avatarPreset
     FROM users
     WHERE id != ? AND enabled = 1
       AND (lower(username) LIKE ? OR lower(displayName) LIKE ? OR lower(COALESCE(email, '')) LIKE ?)
     ORDER BY displayName COLLATE NOCASE, username COLLATE NOCASE
     LIMIT 20`,
    [req.user.id, like, like, like]
  );
  res.json(users.map(publicCollaborator));
}));

app.get('/api/labels/counts', requireAuth, asyncRoute(async (req,res) => {
  const rows=await all(`SELECT CASE WHEN notes.ownerUserId=? OR
      COALESCE((SELECT inheritSharedLabels FROM users WHERE id=?),1)=1 THEN notes.labels
      ELSE COALESCE((SELECT labels FROM user_note_organization WHERE noteId=notes.id AND userId=?),'[]') END AS labels
    FROM notes WHERE notes.trashed=0 AND (notes.ownerUserId=? OR EXISTS
      (SELECT 1 FROM note_collaborators c WHERE c.noteId=notes.id AND c.userId=?))`,
  [req.user.id,req.user.id,req.user.id,req.user.id,req.user.id]);
  const counts=new Map();
  for (const row of rows) {
    const labels=parseJson(row.labels,[]);
    if (!Array.isArray(labels)) continue;
    const names=new Set(labels.filter(label=>label?.added===true && typeof label.name==='string').map(label=>label.name));
    for (const name of names) counts.set(name,(counts.get(name) || 0)+1);
  }
  res.json(Object.fromEntries(counts));
}));

app.get('/api/labels', requireAuth, asyncRoute(async (req, res) => {
  res.json(await all('SELECT id, name, sortOrder FROM labels WHERE userId = ? ORDER BY sortOrder IS NULL, sortOrder, name COLLATE NOCASE, id', [req.user.id]));
}));

app.post('/api/labels/find-or-create', requireAuth, databaseRoute(async (req, res) => {
  const label = await findOrCreateLabelForUser(req.user.id, req.body.name);
  await withDatabaseTransaction(() => workspaceSync.capture(req.user.id));
  res.status(200).json(label);
}));

app.post('/api/labels', requireAuth, databaseRoute(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Label name is required.' });
  const result = await run('INSERT INTO labels (name, userId) VALUES (?, ?)', [name, req.user.id]);
  await withDatabaseTransaction(() => workspaceSync.capture(req.user.id));
  res.status(201).json({ id: result.id, name });
}));

app.patch('/api/labels/:id', requireAuth, databaseRoute(async (req, res) => {
  const labelId = Number(req.params.id);
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Label name is required.' });
  const sortOrder = req.body.sortOrder;
  if (sortOrder !== undefined && sortOrder !== null && (!Number.isSafeInteger(sortOrder) || sortOrder < 0)) {
    return res.status(400).json({ error: 'Invalid label order.' });
  }
  const label = await get('SELECT id, name, sortOrder FROM labels WHERE id = ? AND userId = ?', [labelId, req.user.id]);
  if (!label) return res.status(404).json({ error: 'Label not found.' });
  const duplicate = await get(
    'SELECT id FROM labels WHERE userId = ? AND lower(name) = lower(?) AND id <> ?',
    [req.user.id, name, labelId]
  );
  if (duplicate) return res.status(409).json({ error: 'Label already exists.' });
  await run('UPDATE labels SET name = ? WHERE id = ? AND userId = ?', [name, labelId, req.user.id]);
  if (sortOrder !== undefined) await run('UPDATE labels SET sortOrder = ? WHERE id = ? AND userId = ?', [sortOrder, labelId, req.user.id]);
  if (label.name !== name) {
    const { recipientIds } = await updateNoteLabelReferencesForUser(req.user.id, labelId, name, { oldName: label.name });
    broadcastRealtime([...recipientIds], { type: 'notes-changed', action: 'labels-updated' });
  }
  await withDatabaseTransaction(() => workspaceSync.capture(req.user.id));
  res.json({ id: labelId, name, sortOrder: sortOrder === undefined ? label.sortOrder : sortOrder });
}));

app.delete('/api/labels/:id', requireAuth, databaseRoute(async (req, res) => {
  const labelId = Number(req.params.id);
  const label = await get('SELECT id, name FROM labels WHERE id = ? AND userId = ?', [labelId, req.user.id]);
  if (!label) return res.status(404).json({ error: 'Label not found.' });
  await run('DELETE FROM labels WHERE id = ? AND userId = ?', [labelId, req.user.id]);
  const { recipientIds } = await updateNoteLabelReferencesForUser(req.user.id, labelId, '', { oldName: label.name });
  broadcastRealtime([...recipientIds], { type: 'notes-changed', action: 'labels-updated' });
  await withDatabaseTransaction(() => workspaceSync.capture(req.user.id));
  res.status(204).end();
}));

app.post('/api/uploads/images', requireAuth, upload.single('image'), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Image file is required.' });
  try {
    await assertWithinStorageQuota();
  } catch (quotaError) {
    storageQuota.remove(req.file.path).catch(() => undefined);
    return res.status(quotaError.status || 500).json({ error: quotaError.message });
  }
  const uploadOperationId = String(req.body?.operationId || '').trim();
  if (uploadOperationId && (uploadOperationId.length > 160 || !/^[a-zA-Z0-9._:-]+$/.test(uploadOperationId))) {
    storageQuota.remove(req.file.path).catch(() => undefined);
    return res.status(400).json({ error: 'Invalid image upload operation ID.' });
  }
  const now = new Date().toISOString();
  const contentHash = sha256File(req.file.path);
  const response = {
    url: `${PRIVATE_IMAGE_PREFIX}${req.file.filename}`,
    name: req.file.originalname || req.file.filename,
    size: req.file.size,
    type: req.file.mimetype
  };
  try {
    const result = uploadOperationId ? await withDatabaseTransaction(async () => {
      const receipt = await get(`SELECT * FROM native_upload_receipts
        WHERE userId = ? AND operationId = ? AND resourceType = 'image'`, [req.user.id, uploadOperationId]);
      if (receipt) {
        if (receipt.contentHash !== contentHash) return { status: 409, error: 'Image operation ID was reused with different content.' };
        const filename = safeStoredImageFilename(receipt.resourceSyncId);
        if (receipt.state !== 'active' || !filename || !fs.existsSync(path.join(uploadDir, filename))) {
          return { status: 410, error: 'This image upload was already deleted.' };
        }
        return { status: 200, payload: JSON.parse(receipt.payload) };
      }

      // Backfill receipts created by the earlier operationId-on-note_images implementation.
      const legacy = await get('SELECT * FROM note_images WHERE ownerUserId = ? AND uploadOperationId = ?', [req.user.id, uploadOperationId]);
      if (legacy) {
        const legacyPath = path.join(uploadDir, safeStoredImageFilename(legacy.storedFilename));
        if (!fs.existsSync(legacyPath)) return { status: 410, error: 'This image upload was already deleted.' };
        const legacyHash = sha256File(legacyPath);
        if (legacyHash !== contentHash) return { status: 409, error: 'Image operation ID was reused with different content.' };
        const legacyPayload = { url: `${PRIVATE_IMAGE_PREFIX}${legacy.storedFilename}`, name: legacy.originalName,
          size: legacy.fileSize, type: legacy.mimeType };
        await run(`INSERT INTO native_upload_receipts
          (userId, operationId, resourceType, resourceSyncId, noteId, contentHash, payload, state, createdAt, updatedAt)
          VALUES (?, ?, 'image', ?, ?, ?, ?, 'active', ?, ?)`,
        [req.user.id, uploadOperationId, legacy.storedFilename, legacy.noteId, legacyHash, JSON.stringify(legacyPayload), now, now]);
        return { status: 200, payload: legacyPayload };
      }

      await run(`INSERT INTO note_images (noteId, ownerUserId, storedFilename, originalName, fileSize, mimeType, uploadedAt, uploadOperationId)
        VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, req.file.filename, response.name, req.file.size, req.file.mimetype, now, uploadOperationId]);
      await run(`INSERT INTO native_upload_receipts
        (userId, operationId, resourceType, resourceSyncId, noteId, contentHash, payload, state, createdAt, updatedAt)
        VALUES (?, ?, 'image', ?, NULL, ?, ?, 'active', ?, ?)`,
      [req.user.id, uploadOperationId, req.file.filename, contentHash, JSON.stringify(response), now, now]);
      return { status: 201, payload: response };
    }) : null;

    if (!uploadOperationId) {
      await run(`INSERT INTO note_images (noteId, ownerUserId, storedFilename, originalName, fileSize, mimeType, uploadedAt, uploadOperationId)
        VALUES (NULL, ?, ?, ?, ?, ?, ?, NULL)`,
      [req.user.id, req.file.filename, response.name, req.file.size, req.file.mimetype, now]);
      return res.status(201).json(response);
    }
    if (result.error) {
      storageQuota.remove(req.file.path).catch(() => undefined);
      console.warn('Image upload refused:', result.status, result.error);
      return res.status(result.status).json({ error: result.error });
    }
    if (result.status !== 201) storageQuota.remove(req.file.path).catch(() => undefined);
    res.status(result.status).json(result.payload);
  } catch (error) {
    storageQuota.remove(req.file.path).catch(() => undefined);
    throw error;
  }
}));

app.get('/api/uploads/images/:filename', requireAuth, asyncRoute(async (req, res) => {
  const filename = safeStoredImageFilename(req.params.filename);
  if (!filename) return res.status(400).send('Invalid image filename.');

  const image = await get(
    `SELECT ni.*
     FROM note_images ni
     LEFT JOIN notes n ON n.id = ni.noteId
     LEFT JOIN note_collaborators nc ON nc.noteId = n.id AND nc.userId = ?
     WHERE ni.storedFilename = ?
       AND (
         (ni.noteId IS NULL AND ni.ownerUserId = ?)
         OR n.ownerUserId = ?
         OR nc.userId IS NOT NULL
       )
     LIMIT 1`,
    [req.user.id, filename, req.user.id, req.user.id]
  );
  if (!image) return res.status(404).send('Image not found.');

  if (req.mcpToken) {
    // Check actual content references too: older imports can have incomplete
    // media-index linkage. An unlinked upload alone is not proof of access.
    const references = await all(`SELECT n.id, n.locked FROM notes n
      WHERE (EXISTS (SELECT 1 FROM note_images ni WHERE ni.noteId = n.id AND ni.storedFilename = ?)
        OR instr(n.noteBody, ?) > 0 OR instr(n.images, ?) > 0 OR instr(n.bgImage, ?) > 0)
      AND (n.ownerUserId = ? OR EXISTS (
        SELECT 1 FROM note_collaborators nc WHERE nc.noteId = n.id AND nc.userId = ?))`,
    [filename, filename, filename, filename, req.user.id, req.user.id]);
    let allowed = references.length > 0;
    for (const note of references) {
      // Adding a known locked-image URL to a new unlocked note must not
      // turn that note into a way around the original note's lock.
      if (!await externalNoteAccessAllowed(req, note)) { allowed = false; break; }
    }
    if (!allowed) return res.status(423).send('Unlock the note before reading its image through external access.');
  }

  const filePath = path.join(uploadDir, filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('Image file not found.');

  res.setHeader('Content-Type', image.mimeType || imageMimeType(filename));
  res.vary('Authorization');
  res.vary('Cookie');
  res.setHeader('Cache-Control', req.mcpToken ? 'private, no-store' : 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const preview = await imagePreview(filePath, Number(req.query.preview));
  if (preview) return res.type('image/webp').send(preview);
  res.sendFile(filePath);
}));

// Same disk storage/type checks as attachments, with room for a full note's
// JSON field. This parser runs only after authentication and owner checks.
const uploadEncryptionRemoval = multer({ storage: uploadAttachment.storage, fileFilter: uploadAttachment.fileFilter,
  limits: { ...MULTIPART_FIELD_LIMITS, fields: 1, fieldSize: 25 * 1024 * 1024, files: 1000, fileSize: MAX_FILE_BYTES } });
app.get('/api/notes/encryption-capabilities', requireAuth, (_req, res) => res.json({ version: 1, removal: 'atomic-multipart-v1' }));

require('./encrypted-note-removal').registerEncryptedNoteRemoval(app, {
  requireAuth, asyncRoute, uploadAttachment: uploadEncryptionRemoval, allowLargeUpload, withDatabaseTransaction, getAccessibleNote,
  isEncryptedLock, parseEncryptedEnvelope, canonicalizeNotePayload, run, get, all, crypto,
  safeDownloadName, attachmentResponse, recordAttachmentSyncChange, removeFileAfterCommit,
  attachmentPath, storageQuota, afterDatabaseRollback, serverLwwStamp, storeEncryptedContent,
  syncNoteImagesForNote, broadcastNoteChange, dbNoteToApi
});

// ─── Attachment Endpoints ──────────────────────────────────────────────────

app.post('/api/notes/:noteId/attachments', requireAuth, uploadAttachment.single('file'), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'File is required.' });
  try {
    await assertWithinStorageQuota();
  } catch (quotaError) {
    storageQuota.remove(req.file.path).catch(() => undefined);
    return res.status(quotaError.status || 500).json({ error: quotaError.message });
  }

  const noteId = Number(req.params.noteId);
  const syncId = String(req.body?.syncId || req.query?.syncId || `attachment-${crypto.randomUUID()}`).trim();
  const operationId = String(req.body?.operationId || req.query?.operationId || syncId).trim();
  if (!syncId || syncId.length > 160 || !/^[a-zA-Z0-9._:-]+$/.test(syncId) || !operationId || operationId.length > 160 || !/^[a-zA-Z0-9._:-]+$/.test(operationId)) {
    storageQuota.remove(req.file.path).catch(() => undefined);
    return res.status(400).json({ error: 'Invalid attachment operation or sync ID.' });
  }
  const now = new Date().toISOString();
  const contentHash = sha256File(req.file.path);
  let result;
  try {
    result = await withDatabaseTransaction(async () => {
      const note = await getAccessibleNote(noteId, req.user.id);
      if (!note) return { status: 404, error: 'Note not found.' };
      if (note.viewOnly) return { status: 403, error: VIEW_ONLY_ERROR };
      // An encrypted note's files are sealed in the app; never store one in the clear.
      if (isEncryptedLock(note) && !isEncryptedFileName(req.file.originalname)) {
        return { status: 409, error: 'This note is encrypted. Add files to it in Kept so they are encrypted too.' };
      }
      if (await get("SELECT syncId FROM workspace_tombstones WHERE userId = ? AND resourceType = 'attachment' AND syncId = ?", [req.user.id,syncId])) return {status:410,error:'This attachment was deleted.'};
      const receipt = await get(`SELECT * FROM native_upload_receipts
        WHERE userId = ? AND operationId = ? AND resourceType = 'attachment'`, [req.user.id, operationId]);
      if (receipt) {
        if (receipt.contentHash !== contentHash || receipt.resourceSyncId !== syncId || Number(receipt.noteId) !== noteId) {
          return { status: 409, error: 'Attachment operation ID was reused with different content or destination.' };
        }
        if (receipt.state !== 'active') return { status: 410, error: 'This attachment upload was already deleted.' };
        const existingAttachment = await get('SELECT * FROM note_attachments WHERE syncId = ? AND noteId = ?', [syncId, noteId]);
        if (!existingAttachment || !fs.existsSync(attachmentPath(existingAttachment.storedFilename))) {
          return { status: 410, error: 'This attachment upload is no longer available.' };
        }
        return { status: 200, payload: attachmentResponse(existingAttachment), fileRetained: false };
      }

      const existing = await get(
        `SELECT na.* FROM note_attachments na
         JOIN notes n ON n.id = na.noteId
         LEFT JOIN note_collaborators nc ON nc.noteId = n.id AND nc.userId = ?
         WHERE na.syncId = ? AND (n.ownerUserId = ? OR nc.userId IS NOT NULL)`,
        [req.user.id, syncId, req.user.id]
      );
      if (existing) {
        if (existing.noteId !== noteId) return { status: 409, error: 'Attachment sync ID belongs to a different note.' };
        const existingPath = attachmentPath(existing.storedFilename);
        if (!fs.existsSync(existingPath) || sha256File(existingPath) !== contentHash) {
          return { status: 409, error: 'Attachment sync ID was reused with different content.' };
        }
        const existingPayload = attachmentResponse(existing);
        await run(`INSERT INTO native_upload_receipts
          (userId, operationId, resourceType, resourceSyncId, noteId, contentHash, payload, state, createdAt, updatedAt)
          VALUES (?, ?, 'attachment', ?, ?, ?, ?, 'active', ?, ?)`,
        [req.user.id, operationId, syncId, noteId, contentHash, JSON.stringify(existingPayload), now, now]);
        return { status: 200, payload: existingPayload, fileRetained: false };
      }

      const stamp = serverLwwStamp();
      const inserted = await run(
        `INSERT INTO note_attachments
           (noteId, syncId, originalName, storedFilename, fileSize, mimeType, uploadedAt, lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [noteId, syncId, safeDownloadName(req.file.originalname || req.file.filename), req.file.filename, req.file.size,
          req.file.mimetype, now, stamp.physicalMs, stamp.logical, stamp.deviceId, stamp.operationId]
      );
      const attachment = await get('SELECT * FROM note_attachments WHERE id = ?', [inserted.id]);
      const payload = attachmentResponse(attachment);
      await recordAttachmentSyncChange(attachment, 'upsert');
      // Uploading replacement bytes is not a newer edit to the note body.
      await broadcastNoteChange(noteId, 'updated', undefined, { preserveStamp: isEncryptedFileName(req.file.originalname) || isEncryptedLock(note) });
      const receiptPayload = payload;
      await run(`INSERT INTO native_upload_receipts
        (userId, operationId, resourceType, resourceSyncId, noteId, contentHash, payload, state, createdAt, updatedAt)
        VALUES (?, ?, 'attachment', ?, ?, ?, ?, 'active', ?, ?)`,
      [req.user.id, operationId, syncId, noteId, contentHash, JSON.stringify(receiptPayload), now, now]);
      return { status: 201, payload: receiptPayload, fileRetained: true };
    });
  } catch (error) {
    storageQuota.remove(req.file.path).catch(() => undefined);
    throw error;
  }
  if (!result.fileRetained) storageQuota.remove(req.file.path).catch(() => undefined);
  if (result.error) {
    console.warn('Attachment upload refused:', result.status, result.error);
    return res.status(result.status).json({ error: result.error });
  }
  res.status(result.status).json(result.payload);
}));

app.get('/api/attachments/:attachmentId', requireAuth, asyncRoute(async (req, res) => {
  const attachmentId = Number(req.params.attachmentId);
  const attachment = await get(
    `SELECT na.*, n.ownerUserId FROM note_attachments na
     JOIN notes n ON n.id = na.noteId
     LEFT JOIN note_collaborators nc ON nc.noteId = n.id AND nc.userId = ?
     WHERE na.id = ? AND (n.ownerUserId = ? OR nc.userId IS NOT NULL)`,
    [req.user.id, attachmentId, req.user.id]
  );

  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });

  if (req.mcpToken) {
    const note = await getAccessibleNote(attachment.noteId, req.user.id);
    if (!note || !await externalNoteAccessAllowed(req, note)) {
      return res.status(423).json({ error: 'Unlock the note before reading its attachment through external access.' });
    }
    res.set('Cache-Control', 'private, no-store');
  }

  const filePath = attachmentPath(attachment.storedFilename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found.' });

  // Serve with Content-Disposition to force download and show original filename
  res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName(attachment.originalName)}"`);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(filePath);
}));

app.delete('/api/notes/:noteId/attachments/:attachmentId', requireAuth, databaseRoute(async (req, res) => {
  const noteId = Number(req.params.noteId);
  const attachmentId = Number(req.params.attachmentId);

  const note = await getAccessibleNote(noteId, req.user.id);
  if (!note) return res.status(404).json({ error: 'Note not found.' });
  if (note.viewOnly) return res.status(403).json({ error: VIEW_ONLY_ERROR });

  const attachment = await get(
    `SELECT na.* FROM note_attachments na
     WHERE na.id = ? AND na.noteId = ?`,
    [attachmentId, noteId]
  );

  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });

  if (isEncryptedLock(note) && parseEncryptedEnvelope(note.encryptedContent)?.files.includes(attachment.syncId)) {
    return res.status(409).json({ error: 'Save the encrypted note without this file before deleting its stored copy.' });
  }

  // Only the note owner can delete attachments
  if (note.ownerUserId !== req.user.id) {
    return res.status(403).json({ error: 'Only the note owner can delete attachments.' });
  }

  const filePath = attachmentPath(attachment.storedFilename);
  const recipients = await getNoteRecipientIds(noteId);
  const stamp = serverLwwStamp();
  attachment.syncId = attachment.syncId || `attachment-${crypto.randomUUID()}`;
  attachment.lwwPhysicalMs = stamp.physicalMs;
  attachment.lwwLogical = stamp.logical;
  attachment.lwwDeviceId = stamp.deviceId;
  attachment.lwwOperationId = stamp.operationId;
  const deleted = await withDatabaseTransaction(async () => {
    const current = await get('SELECT * FROM note_attachments WHERE id = ? AND noteId = ?', [attachmentId, noteId]);
    if (!current) return false;
    await run(`UPDATE native_upload_receipts SET state = 'deleted', updatedAt = ?
      WHERE userId = ? AND resourceType = 'attachment' AND resourceSyncId = ? AND state = 'active'`,
    [new Date().toISOString(), req.user.id, current.syncId || attachment.syncId]);
    await run('DELETE FROM note_attachments WHERE id = ?', [attachmentId]);
    await recordAttachmentSyncChange({ ...current, ...attachment }, 'delete', recipients);
    await broadcastNoteChange(noteId, 'updated', undefined, { preserveStamp: isEncryptedLock(note) || isEncryptedFileName(current.originalName) });
    return true;
  });
  if (!deleted) return res.status(404).json({ error: 'Attachment not found.' });
  removeFileAfterCommit(filePath);

  res.status(204).end();
}));


async function syncSnapshotForUser(userId) {
  const notes = await all(
    `SELECT notes.*, ${sharedOrganization.fields(userId)},
            COALESCE(pos.sortOrder, notes.sortOrder) AS effectiveSortOrder,
            CASE WHEN user_pins.noteId IS NOT NULL THEN 1 ELSE 0 END AS userPinned,
            COALESCE(view_state.completedChecklistCollapsed, 0) AS completedChecklistCollapsed,
            lastEditor.displayName AS lastEditorDisplayName,
            ${viewOnlySql('access')} AS viewOnly,
            (SELECT GROUP_CONCAT(nc.userId) FROM note_collaborators nc WHERE nc.noteId = notes.id) AS collaboratorIds
     FROM notes
     LEFT JOIN users lastEditor ON lastEditor.id = notes.lastEditorUserId
     LEFT JOIN user_pins ON user_pins.noteId = notes.id AND user_pins.userId = ?
     LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
     LEFT JOIN user_note_view_states view_state ON view_state.noteId = notes.id AND view_state.userId = ?
     LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
     WHERE notes.ownerUserId = ? OR access.userId IS NOT NULL
     ORDER BY userPinned DESC, effectiveSortOrder DESC, notes.id DESC`,
    [userId, userId, userId, userId, userId]
  );
  await hydrateNoteUserFields(notes, userId);
  const noteIds = notes.map(note => note.id);
  const attachmentsByNoteId = new Map();
  if (noteIds.length) {
    const placeholders = noteIds.map(() => '?').join(',');
    const attachments = await all(
      `SELECT id, syncId, noteId, originalName, fileSize, mimeType, uploadedAt,
              lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId
       FROM note_attachments
       WHERE noteId IN (${placeholders})
       ORDER BY uploadedAt DESC`,
      noteIds
    );
    for (const attachment of attachments) {
      if (!attachmentsByNoteId.has(attachment.noteId)) attachmentsByNoteId.set(attachment.noteId, []);
      attachmentsByNoteId.get(attachment.noteId).push(attachmentResponse(attachment));
    }
  }
  const reminders = await all(`SELECT reminders.* FROM reminders
    WHERE reminders.userId = ? AND ${visibleReminderWhere}`, [userId]);
  const cursorRow = await get('SELECT COALESCE(MAX(sequence), 0) AS cursor FROM sync_changes WHERE userId = ?', [userId]);
  return {
    notes: notes.map(row => {
      const note = dbNoteToApi(row);
      note.attachments = attachmentsByNoteId.get(row.id) || [];
      return note;
    }),
    reminders: await enrichReminderResponses(reminders),
    occurrences: await nativeOccurrencesForUser(userId),
    attachments: Array.from(attachmentsByNoteId.values()).flat(),
    cursor: Number(cursorRow?.cursor || 0),
    serverTime: Date.now()
  };
}

app.get('/api/sync/bootstrap', requireAuth, asyncRoute(async (req, res) => {
  const snapshot = await withDatabaseTransaction(async () => {
    const extra = Number(req.query.protocolVersion) === 2 ? await workspaceSync.resources(req.user.id) : {};
    return { ...await syncSnapshotForUser(req.user.id), ...extra };
  });
  await sendCompressedJson(req, res, snapshot);
}));

app.get('/api/sync/changes', requireAuth, asyncRoute(async (req, res) => {
  const payload = await withDatabaseTransaction(async () => {
  const v2 = Number(req.query.protocolVersion) === 2;
  if (v2) await workspaceSync.capture(req.user.id);
  const since = Math.max(0, Number(req.query.cursor || req.query.since || 0) || 0);
  const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
  const rows = await all(
    `SELECT * FROM sync_changes
     WHERE userId = ? AND sequence > ?
     ORDER BY sequence ASC
     LIMIT ?`,
    [req.user.id, since, limit]
  );
  const cursorRow = await get('SELECT COALESCE(MAX(sequence), 0) AS cursor FROM sync_changes WHERE userId = ?', [req.user.id]);
  const changes = [];
  const positionRows = new Map(rows.filter(row => row.resourceType === 'notePosition').map(row => [row.sequence,parseJson(row.payload || '{}', {})]));
  const accessiblePositions = positionRows.size ? new Set((await all(
    `SELECT notes.id FROM notes LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
     WHERE notes.id IN (SELECT value FROM json_each(?)) AND (notes.ownerUserId = ? OR access.userId IS NOT NULL)`,
    [req.user.id,JSON.stringify([...positionRows.values()].map(position => position.id)),req.user.id]
  )).map(row => row.id)) : new Set();
  for (const row of rows) {
    if (row.resourceType === 'notePosition') {
      const position = positionRows.get(row.sequence);
      const accessible = accessiblePositions.has(position.id);
      const compact = v2 && req.query.notePositions === '1';
      const payload = accessible ? compact ? position : await noteSyncSnapshot(position.id,req.user.id) : null;
      changes.push({ sequence: row.sequence, resourceType: compact ? 'notePosition' : 'note',
        resourceSyncId: row.resourceSyncId, operation: accessible ? 'upsert' : 'delete', payload,
        lww: compact ? {physicalMs:Number(row.lwwPhysicalMs || 0),logical:Number(row.lwwLogical || 0),deviceId:row.lwwDeviceId || '',operationId:row.lwwOperationId || ''} : rowLwwStamp(payload || {}),
        changedAt: row.changedAt });
      continue;
    }
    if (!v2 && !['note','reminder','attachment'].includes(row.resourceType)) continue;
    const change = {
      sequence: row.sequence,
      resourceType: row.resourceType,
      resourceSyncId: row.resourceSyncId,
      operation: row.operation,
      payload: row.resourceType === 'note' && row.operation !== 'delete'
        ? sanitizeNoteContent(parseJson(row.payload || '{}', {})) : parseJson(row.payload || 'null', null),
      lww: {
        physicalMs: Number(row.lwwPhysicalMs || 0),
        logical: Number(row.lwwLogical || 0),
        deviceId: row.lwwDeviceId || '',
        operationId: row.lwwOperationId || ''
      },
      changedAt: row.changedAt
    };
    if (change.operation !== 'delete' && ['note','attachment'].includes(change.resourceType)) {
      const noteId = change.resourceType === 'note' ? change.payload?.id : change.payload?.noteId;
      if (!noteId || !await getAccessibleNote(noteId,req.user.id)) {
        change.operation = 'delete';change.payload = null;
      }
    }
    if (change.resourceType === 'reminder' && change.operation !== 'delete') {
      const reminder = await get('SELECT * FROM reminders WHERE syncId = ? AND userId = ?', [change.resourceSyncId, req.user.id]);
      if (!reminder || !(await reminderIsVisibleToUser(reminder, req.user.id))) {
        change.operation = 'delete';
        change.payload = null;
      }
    }
    changes.push(change);
  }
  return {
    ...(v2 ? { protocolVersion: 2 } : {}),
    changes,
    cursor: rows.length ? Number(rows[rows.length - 1].sequence) : since,
    hasMore: rows.length === limit && Number(rows[rows.length - 1].sequence) < Number(cursorRow?.cursor || 0),
    serverCursor: Number(cursorRow?.cursor || 0),
    serverTime: Date.now()
  };
  });
  await sendCompressedJson(req, res, payload);
}));

// A save from an up-to-date app carries the checklist it started from
// (mutation.baseCheckBoxes). Merge item by item with what is stored now, so
// items added or ticked elsewhere in the meantime aren't lost (#208). Older
// apps send no base and keep whole-note saves. Encrypted notes carry their
// checklist inside the encrypted content, and removing a checklist entirely
// stays a removal.
function mergeSavedChecklist(existing, noteData, mutation, incomingWins) {
  if (!existing || !Array.isArray(mutation.baseCheckBoxes)) return null;
  if (existing.lockHash === 'e2e:v1' || noteData.lockHash === 'e2e:v1') return null;
  if (!noteData.isCbox && !(noteData.checkBoxes || []).length) return null;
  const base = sanitizeNoteContent({ checkBoxes: mutation.baseCheckBoxes.slice(0, 5000) }).checkBoxes;
  const result = mergeChecklists(parseJson(existing.checkBoxes, []), noteData.checkBoxes || [], base, { incomingWins });
  return result ? result.checkBoxes : null;
}

async function applySyncNoteMutation(userId, mutation) {
  const type = String(mutation.type || '');
  const payload = mutation.payload || {};
  if (type === 'note.binder') {
    const row=await get('SELECT id FROM notes WHERE syncId=?',[mutation.syncId]);
    if (!row) return {ok:false,status:404,error:'Note not found.'};
    await binderSharing.move(row.id,userId,payload.binderId,normalizeLwwStamp(mutation.lww || {}),payload.binderName);
    await broadcastNoteChange(row.id,'updated');
    return {ok:true,resourceType:'note',syncId:mutation.syncId,id:row.id};
  }
  if (type === 'note.organization') {
    const row = await get('SELECT id FROM notes WHERE syncId = ?', [mutation.syncId]);
    if (!row) return { ok: false, status: 404, error: 'Note not found.' };
    return sharedOrganization.update(userId, row.id, payload, normalizeLwwStamp(mutation.lww || {}));
  }
  if (type === 'note.view-state') {
    const syncId = String(mutation.syncId || payload.syncId || '');
    const row = await get('SELECT id FROM notes WHERE syncId = ? OR id = ?', [syncId, Number(payload.noteId || mutation.id || 0)]);
    if (!row) return { ok: false, status: 404, error: 'Note not found.', syncId };
    const note = await getAccessibleNote(row.id, userId);
    if (!note) return { ok: false, status: 404, error: 'Note not accessible.', syncId };
    const collapsed = payload.completedChecklistCollapsed === true ? 1 : 0;
    const now = new Date().toISOString();
    await run(`INSERT INTO user_note_view_states (userId, noteId, completedChecklistCollapsed, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(userId, noteId) DO UPDATE SET
        completedChecklistCollapsed = excluded.completedChecklistCollapsed, updatedAt = excluded.updatedAt`,
    [userId, row.id, collapsed, now]);
    await recordNoteSyncChange(row.id, 'upsert', [userId]);
    broadcastRealtime([userId], { type: 'notes-changed', action: 'updated', noteId: row.id });
    return { ok: true, resourceType: 'note-view-state', syncId, id: row.id,
      payload: { syncId, completedChecklistCollapsed: Boolean(collapsed), updatedAt: now } };
  }
  if (type === 'note.reorder') {
    const syncIds = [...new Set(Array.isArray(payload.syncIds) ? payload.syncIds.map(String).filter(Boolean) : [])];
    if (!syncIds.length) return { ok: true, skipped: true, resourceType: 'note-order' };
    const rows = await all(
      `SELECT notes.id, notes.syncId, COALESCE(pos.sortOrder,notes.sortOrder,notes.id) AS sortOrder,
         EXISTS(SELECT 1 FROM user_pins WHERE userId = ? AND noteId = notes.id) AS pinned
       FROM notes
       LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
       LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
       WHERE notes.syncId IN (SELECT value FROM json_each(?))
         AND (notes.ownerUserId = ? OR access.userId IS NOT NULL)`,
      [userId, userId, userId, JSON.stringify(syncIds), userId]
    );
    const bySyncId = new Map(rows.map(row => [row.syncId, row]));
    // New clients identify the one rank they changed locally. Respect a
    // rebalance request too: acknowledging just one rank after the client
    // renumbered all of them would leave its optimistic order inconsistent.
    // Legacy queued operations still receive a complete set of positions.
    const sparse = Array.isArray(payload.positions) && payload.positions.length <= 1;
    const positions = await saveNotePositions(userId, syncIds.map(id => bySyncId.get(id)).filter(Boolean), sparse,
      sparse ? payload.positions[0]?.syncId || payload.movedSyncId : undefined);
    broadcastRealtime([userId], { type: 'notes-changed', action: 'reordered' });
    return { ok: true, resourceType: 'note-order', positions };
  }
  const syncId = String(mutation.syncId || payload.syncId || payload.clientId || `note-${crypto.randomUUID()}`);
  const incomingStamp = normalizeLwwStamp(mutation.lww || payload);
  const existing = mutation.protocolVersion === 2
    ? await get('SELECT * FROM notes WHERE syncId = ?', [syncId])
    : await get('SELECT * FROM notes WHERE syncId = ? OR id = ?', [syncId, Number(payload.id || mutation.id || 0)]);
  if (type === 'note.delete' && existing) {
    const note = await getAccessibleNote(existing.id, userId);
    // Already gone for this user (deleted, or they left it): the delete is done.
    if (!note) return { ok: true, skipped: true, resourceType: 'note', syncId };
    if (note.ownerUserId !== userId) {
      // Same meaning as REST DELETE for a collaborator: leave the note. This
      // runs before the last-write-wins check because leaving changes only the
      // caller's access, not the note, so an owner's later edit must not cancel it.
      const left = await leaveSharedNote(note, userId);
      // Retrying cannot succeed while the binder grants access, so report a
      // permanent refusal and let the client drop the queued change.
      if (!left.ok) return { ok: false, status: 403, error: left.error, syncId };
      return { ok: true, resourceType: 'note', syncId, id: note.id, deleted: true, left: true };
    }
  }
  if (existing && !(await getAccessibleNote(existing.id, userId))) return { ok: false, status: 403, error: 'Note not accessible.', syncId };
  // A viewer's save can only change their own pin (#138). Checked before the
  // checklist merge below, which would otherwise still apply their ticks.
  if (existing && type === 'note.upsert') {
    const viewed = await getAccessibleNote(existing.id, userId);
    if (viewed.viewOnly) {
      if (viewerChangesContent(viewed, canonicalizeNotePayload({ ...dbNoteToApi(viewed), ...payload }))) {
        return { ok: false, status: 403, error: VIEW_ONLY_ERROR, syncId };
      }
      await saveViewerPin(viewed, userId, Object.prototype.hasOwnProperty.call(payload, 'pinned') ? !!payload.pinned : !!viewed.userPinned);
      return { ok: true, resourceType: 'note', syncId, id: viewed.id, payload: dbNoteToApi(await getAccessibleNote(viewed.id, userId)) };
    }
  }
  if (existing && compareLwwStamp(incomingStamp, rowLwwStamp(existing)) < 0) {
    // A newer version is stored. The rest of this save loses, but checklist
    // items it added, ticked or removed still apply to the stored list (#208).
    const merged = type === 'note.upsert' ? mergeSavedChecklist(existing, canonicalizeNotePayload(payload), mutation, false) : null;
    if (merged && JSON.stringify(merged) !== JSON.stringify(parseJson(existing.checkBoxes, []))) {
      await run('UPDATE notes SET checkBoxes = ?, updatedAt = ?, lastEditorUserId = ? WHERE id = ?',
        [JSON.stringify(merged), new Date().toISOString(), userId, existing.id]);
      await broadcastNoteChange(existing.id, 'updated');
      return { ok: true, resourceType: 'note', syncId, id: existing.id, merged: true, superseded: true, payload: dbNoteToApi(await getAccessibleNote(existing.id, userId)) };
    }
    // Devices that say which version they started from get the stored one back,
    // so they can keep their own as a conflicted copy instead of losing it (#225).
    const current = type === 'note.upsert' && typeof mutation.baseOperationId === 'string'
      ? await getAccessibleNote(existing.id, userId) : null;
    return { ok: true, skipped: true, superseded: true, resourceType: 'note', syncId, id: existing.id, ...(current ? { current: dbNoteToApi(current) } : {}) };
  }
  if (type === 'note.delete') {
    const note = existing ? await getAccessibleNote(existing.id, userId) : null;
    if (!note) return { ok: true, skipped: true, resourceType: 'note', syncId };
    const recipients = await getNoteRecipientIds(note.id);
    await recordDependentSyncDeletesForNote(note.id, recipients);
    await deleteAttachmentFilesForNote(note.id);
    await deleteImageFilesForNote(note.id);
    await run('DELETE FROM notes WHERE id = ?', [note.id]);
    await recordNoteSyncChange(note.id, 'delete', recipients, {
      syncId,
      lwwPhysicalMs: incomingStamp.physicalMs,
      lwwLogical: incomingStamp.logical,
      lwwDeviceId: incomingStamp.deviceId,
      lwwOperationId: incomingStamp.operationId
    });
    broadcastRealtime(recipients, { type: 'notes-changed', action: 'deleted', noteId: note.id });
    return { ok: true, resourceType: 'note', syncId, id: note.id, deleted: true };
  }

  const noteData = canonicalizeNotePayload(payload);
  if (mutation.protocolVersion === 2) {
    for (const label of noteData.labels) {
      if (label.syncId) {
        const catalog = await get("SELECT resourceId FROM workspace_catalog WHERE userId = ? AND resourceType = 'label' AND syncId = ? AND deleted = 0", [userId,label.syncId]);
        if (!catalog) return {ok:false,error:'A note label is waiting to synchronize.'};
        label.id = catalog.resourceId;
      }
    }
  }
  const now = new Date().toISOString();
  if (!existing) {
    const encryptionError = await applyNoteEncryption(noteData, { request: payload });
    if (encryptionError) return { ok: false, ...encryptionError, syncId };
    const result = await run(
      `INSERT INTO notes
       (ownerUserId, syncId, noteTitle, noteBody, bgColor, bgImage, checkBoxes, images, isCbox, labels, binder, extraFields, locked, lockSalt, lockHash, archived, trashed, trashedAt, sortOrder, createdAt, updatedAt, lastEditorUserId, isDemo,
        lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        syncId,
        String(noteData.noteTitle || ''),
        noteData.noteBody || '',
        noteData.bgColor || '',
        noteData.bgImage || '',
        JSON.stringify(noteData.checkBoxes || []),
        JSON.stringify(noteData.images || []),
         noteData.isCbox ? 1 : 0,
         JSON.stringify(noteData.labels || []),
         noteData.binder || '',
         JSON.stringify(noteData.extraFields || {}),
         noteData.locked ? 1 : 0,
        noteData.lockSalt || '',
        noteData.lockHash || '',
        noteData.archived ? 1 : 0,
        noteData.trashed ? 1 : 0,
        noteData.trashed ? now : null,
        Number(payload.sortOrder || Date.now()),
        payload.createdAt || now,
        now,
        userId,
        noteData.isDemo ? 1 : 0,
        incomingStamp.physicalMs,
        incomingStamp.logical,
        incomingStamp.deviceId,
        incomingStamp.operationId
      ]
    );
    if (noteData.pinned) await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [userId, result.id]);
    if (noteData.isDemo && noteData.pinned) await positionStarterBelowManagedWelcome(result.id, userId);
    await storeEncryptedContent(result.id, noteData);
    if (payload.binderTargetId !== undefined) await binderSharing.move(result.id,userId,payload.binderTargetId,incomingStamp);
    await syncNoteImagesForNote(result.id, userId, noteImageSource(noteData));
    await recordNoteSyncChange(result.id, 'upsert', [userId]);
    broadcastRealtime([userId], { type: 'notes-changed', action: 'created', noteId: result.id, syncId });
    return { ok: true, resourceType: 'note', syncId, id: result.id, payload: dbNoteToApi(await getAccessibleNote(result.id, userId)) };
  }

  const note = await getAccessibleNote(existing.id, userId);
  if (!note) return { ok: false, status: 403, error: 'Note not accessible.', syncId };
  // Another device changed this note after the saving device last saw it. The
  // newer save still wins; send back the version it replaces so that device
  // can keep it as a conflicted copy (#225). Encrypted notes are left out.
  const baseOperationId = typeof mutation.baseOperationId === 'string' ? mutation.baseOperationId : '';
  const replaced = type === 'note.upsert' && baseOperationId && existing.lwwOperationId && existing.lwwOperationId !== baseOperationId
    && existing.lwwDeviceId !== incomingStamp.deviceId && note.lockHash !== 'e2e:v1' ? dbNoteToApi(note) : undefined;
  const isOwner = note.ownerUserId === userId;
  const shouldPinForUser = Object.prototype.hasOwnProperty.call(payload, 'pinned')
    ? !!payload.pinned
    : !!note.userPinned;
  if (!Object.prototype.hasOwnProperty.call(payload, 'binder')) {
    noteData.binder = note.binder || '';
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'locked')) {
    noteData.locked = Boolean(note.locked);
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'lockSalt')) {
    noteData.lockSalt = note.lockSalt || '';
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'lockHash')) {
    noteData.lockHash = note.lockHash || '';
  }
  if (!isOwner) {
    noteData.labels = parseJson(note.labels, []);
    noteData.binder = note.binder || '';
    noteData.archived = Boolean(note.archived);
    if (!await binderSharing.canTrash(note.id,userId)) noteData.trashed = Boolean(note.trashed);
    // Preserve the owner/global note value; the requester's pin state lives in user_pins.
    noteData.pinned = Boolean(note.pinned);
    noteData.isCbox = Boolean(note.isCbox);
    noteData.locked = Boolean(note.locked);
    noteData.lockSalt = note.lockSalt || '';
    noteData.lockHash = note.lockHash || '';
  }
  if (await binderSharing.preserveBinder(note.id)) noteData.binder = note.binder || '';
  const storedExtraFields = withoutTakeoutSourceFields(parseJson(note.extraFields || '{}', {}));
  noteData.extraFields = isOwner
    ? { ...storedExtraFields, ...noteData.extraFields }
    : storedExtraFields;
  // Keep checklist items added elsewhere since this save's copy was made (#208).
  const mergedCheckBoxes = mergeSavedChecklist(existing, noteData, mutation, true);
  if (mergedCheckBoxes) noteData.checkBoxes = mergedCheckBoxes;
  const encryptionError = await applyNoteEncryption(noteData, { existing: note, request: payload });
  if (encryptionError) return { ok: false, ...encryptionError, syncId };
  const trashedAt = nextTrashedAt(note, noteData);
  const updated = await run(
    `UPDATE notes SET
      noteTitle = ?, noteBody = ?, bgColor = ?, bgImage = ?,
      checkBoxes = ?, images = ?, isCbox = ?, labels = ?, binder = ?, extraFields = ?, locked = ?, lockSalt = ?, lockHash = ?, archived = ?, trashed = ?, trashedAt = ?, updatedAt = ?, lastEditorUserId = ?, isDemo = ?,
      lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ?
     WHERE id = ?`,
    [
      String(noteData.noteTitle || ''),
      noteData.noteBody || '',
      noteData.bgColor || '',
      noteData.bgImage || '',
      JSON.stringify(noteData.checkBoxes || []),
      JSON.stringify(noteData.images || []),
      noteData.isCbox ? 1 : 0,
      JSON.stringify(noteData.labels || []),
      noteData.binder || '',
      JSON.stringify(noteData.extraFields || {}),
      noteData.locked ? 1 : 0,
      noteData.lockSalt || '',
      noteData.lockHash || '',
      noteData.archived ? 1 : 0,
      noteData.trashed ? 1 : 0,
      trashedAt,
      now,
      userId,
      noteData.isDemo ? 1 : 0,
      incomingStamp.physicalMs,
      incomingStamp.logical,
      incomingStamp.deviceId,
      incomingStamp.operationId,
      note.id
    ]
  );
  if (!updated.changes) return { ok: false, status: 409, error: 'The note changed before this update could be saved.', syncId };
  await storeEncryptedContent(note.id, noteData);
  if (shouldPinForUser) await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [userId, note.id]);
  else await run('DELETE FROM user_pins WHERE userId = ? AND noteId = ?', [userId, note.id]);
  await syncNoteImagesForNote(note.id, note.ownerUserId, noteImageSource(noteData));
  await cleanupUnusedLabels(userId);
  await broadcastNoteChange(note.id, 'updated', undefined, { preserveStamp: true });
  return { ok: true, resourceType: 'note', syncId, id: note.id, payload: dbNoteToApi(await getAccessibleNote(note.id, userId)), ...(replaced ? { replaced } : {}) };
}

async function applySyncReminderMutation(userId, mutation) {
  const type = String(mutation.type || '');
  const payload = mutation.payload || {};
  const syncId = String(mutation.syncId || payload.syncId || `reminder-${crypto.randomUUID()}`);
  const incomingStamp = normalizeLwwStamp(mutation.lww || payload);
  let existing = mutation.protocolVersion === 2 ? await get('SELECT * FROM reminders WHERE syncId = ?', [syncId]) : await get('SELECT * FROM reminders WHERE syncId = ? OR id = ?', [syncId, Number(payload.id || mutation.id || 0)]);
  if (existing && existing.userId !== userId) return { ok: false, status: 403, error: 'Reminder not accessible.', syncId };
  // Trashed/archived notes suppress notifications, not their owners' queued edits.
  // Keep the access check separate so offline reminder updates can drain on sync.
  if (existing?.noteId && type !== 'reminder.delete' && !(await getAccessibleNote(existing.noteId, userId))) {
    return { ok: false, status: 404, error: 'The linked note is no longer accessible.', syncId };
  }
  if (existing && mutation.baseScheduleVersion !== undefined && Number(existing.scheduleVersion || 1) !== Number(mutation.baseScheduleVersion)) {
    return { ok: false, status: 409, error: 'Reminder schedule changed.', syncId, latest: await enrichReminderResponse(existing) };
  }
  if (existing && compareLwwStamp(incomingStamp, rowLwwStamp(existing)) < 0) {
    return { ok: true, skipped: true, resourceType: 'reminder', syncId, id: existing.id };
  }
  if (type === 'reminder.delete') {
    if (!existing || existing.userId !== userId) return { ok: true, skipped: true, resourceType: 'reminder', syncId };
    await run('DELETE FROM reminders WHERE id = ?', [existing.id]);
    await recordReminderSyncChange({
      ...existing,
      syncId,
      lwwPhysicalMs: incomingStamp.physicalMs,
      lwwLogical: incomingStamp.logical,
      lwwDeviceId: incomingStamp.deviceId,
      lwwOperationId: incomingStamp.operationId
    }, 'delete');
    return { ok: true, resourceType: 'reminder', syncId, id: existing.id, deleted: true };
  }
  const normalized = normalizeReminderPayload(payload, existing || {});
  if ((mutation.protocolVersion === 2 || !normalized.noteId || normalized.noteId < 0) && payload.noteSyncId) {
    const noteBySyncId = await get(
      `SELECT notes.id FROM notes
       LEFT JOIN note_collaborators nc ON nc.noteId = notes.id AND nc.userId = ?
       WHERE notes.syncId = ? AND (notes.ownerUserId = ? OR nc.userId IS NOT NULL)`,
      [userId, String(payload.noteSyncId), userId]
    );
    normalized.noteId = noteBySyncId?.id || null;
    if (!normalized.noteId) {
      return {
        ok: false,
        status: 409,
        retryable: true,
        error: 'The reminder is waiting for its note to synchronize.',
        syncId
      };
    }
  }
  if (!normalized.dueAtUtc && !normalized.locationName) return { ok: false, status: 400, error: 'Either dueAtUtc or locationName is required.', syncId };
  if (normalized.dueAtUtc && !Number.isFinite(Date.parse(normalized.dueAtUtc))) return { ok: false, status: 400, error: 'dueAtUtc must be a valid date.', syncId };
  if (normalized.locationName && (normalized.latitude == null || normalized.longitude == null)) return { ok: false, status: 400, error: 'Location reminders require latitude and longitude.', syncId };
  if (normalized.noteId) {
    const note = await getAccessibleNote(normalized.noteId, userId);
    if (!note) return { ok: false, status: 404, error: 'Note not found.', syncId };
  }
  if (!existing && normalized.noteId) {
    existing = await get('SELECT * FROM reminders WHERE userId = ? AND noteId = ?', [userId, normalized.noteId]);
    if (existing && mutation.baseScheduleVersion !== undefined && Number(existing.scheduleVersion || 1) !== Number(mutation.baseScheduleVersion)) {
      return { ok: false, status: 409, error: 'Reminder schedule changed.', syncId, latest: await enrichReminderResponse(existing) };
    }
    if (existing && compareLwwStamp(incomingStamp, rowLwwStamp(existing)) < 0) {
      return { ok: true, skipped: true, resourceType: 'reminder', syncId: existing.syncId, id: existing.id };
    }
  }
  const now = new Date().toISOString();
  let scheduleChanged = existing ? reminderScheduleDefinitionChanged(existing, normalized) : false;
  if (existing && mutation.baseScheduleVersion !== undefined) {
    const currentVersion = Number(existing.scheduleVersion || 1);
    const requestedVersion = payload.scheduleVersion === undefined ? currentVersion : Number(payload.scheduleVersion);
    if (!Number.isSafeInteger(requestedVersion) || requestedVersion < currentVersion || requestedVersion > currentVersion + 1) {
      return { ok: false, status: 409, error: 'Reminder schedule version is invalid.', syncId, latest: await enrichReminderResponse(existing) };
    }
    scheduleChanged = requestedVersion === currentVersion + 1;
    if (!scheduleChanged) {
      normalized.dueAtUtc = existing.dueAtUtc;
      normalized.timezone = existing.timezone;
      normalized.repeatRule = existing.repeatRule;
    }
  }
  const scheduleVersion = existing
    ? Number(existing.scheduleVersion || 1) + (scheduleChanged ? 1 : 0)
    : 1;
  const scheduleAnchorAtUtc = scheduleChanged
    ? normalized.dueAtUtc
    : (existing?.scheduleAnchorAtUtc || existing?.dueAtUtc || normalized.dueAtUtc);
  let reminder;
  if (existing) {
    reminder = await get(
      `UPDATE reminders SET
         noteId = ?, userId = ?, dueAtUtc = ?, timezone = ?, repeatRule = ?, status = ?,
         title = ?, body = ?, imageUrl = ?, locationName = ?, latitude = ?, longitude = ?,
         radiusMeters = ?, locationTrigger = ?, scheduleVersion = ?, scheduleAnchorAtUtc = ?, updatedAt = ?,
         lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ?
       WHERE id = ? AND scheduleVersion = ?
       RETURNING *`,
      [
        normalized.noteId,
        userId,
        normalized.dueAtUtc,
        normalized.timezone,
        normalized.repeatRule,
        normalized.status || 'pending',
        normalized.title,
        normalized.body,
        normalized.imageUrl,
        normalized.locationName,
        normalized.latitude,
        normalized.longitude,
        normalized.radiusMeters,
        normalized.locationTrigger,
        scheduleVersion,
        scheduleAnchorAtUtc,
        now,
        incomingStamp.physicalMs,
        incomingStamp.logical,
        incomingStamp.deviceId,
        incomingStamp.operationId,
        existing.id,
        Number(existing.scheduleVersion || 1)
      ]
    );
    if (!reminder) return { ok: false, status: 409, error: 'Reminder schedule changed.', syncId,
      latest: await enrichReminderResponse(await get('SELECT * FROM reminders WHERE id = ?', [existing.id])) };
  } else {
    reminder = await get(
    `INSERT INTO reminders (noteId, userId, dueAtUtc, timezone, repeatRule, status, title, body, imageUrl, locationName, latitude, longitude, radiusMeters, locationTrigger, scheduleVersion, scheduleAnchorAtUtc, createdAt, updatedAt, syncId, lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(userId, noteId) DO UPDATE SET
       userId = excluded.userId,
       dueAtUtc = excluded.dueAtUtc,
       timezone = excluded.timezone,
       repeatRule = excluded.repeatRule,
       status = excluded.status,
       title = excluded.title,
       body = excluded.body,
       imageUrl = excluded.imageUrl,
       locationName = excluded.locationName,
       latitude = excluded.latitude,
       longitude = excluded.longitude,
        radiusMeters = excluded.radiusMeters,
        locationTrigger = excluded.locationTrigger,
        scheduleAnchorAtUtc = CASE
          WHEN reminders.dueAtUtc IS NOT excluded.dueAtUtc OR reminders.timezone IS NOT excluded.timezone OR reminders.repeatRule IS NOT excluded.repeatRule
          THEN excluded.scheduleAnchorAtUtc ELSE COALESCE(reminders.scheduleAnchorAtUtc, reminders.dueAtUtc) END,
        scheduleVersion = reminders.scheduleVersion + CASE
          WHEN reminders.dueAtUtc IS NOT excluded.dueAtUtc OR reminders.timezone IS NOT excluded.timezone OR reminders.repeatRule IS NOT excluded.repeatRule
          THEN 1 ELSE 0 END,
        updatedAt = excluded.updatedAt,
       syncId = COALESCE(reminders.syncId, excluded.syncId),
       lwwPhysicalMs = excluded.lwwPhysicalMs,
       lwwLogical = excluded.lwwLogical,
       lwwDeviceId = excluded.lwwDeviceId,
       lwwOperationId = excluded.lwwOperationId
     RETURNING *`,
    [
      normalized.noteId,
      userId,
      normalized.dueAtUtc,
      normalized.timezone,
      normalized.repeatRule,
      normalized.status || 'pending',
      normalized.title,
      normalized.body,
      normalized.imageUrl,
      normalized.locationName,
      normalized.latitude,
       normalized.longitude,
       normalized.radiusMeters,
       normalized.locationTrigger,
       scheduleVersion,
       scheduleAnchorAtUtc,
       payload.createdAt || now,
      now,
      syncId,
      incomingStamp.physicalMs,
      incomingStamp.logical,
      incomingStamp.deviceId,
      incomingStamp.operationId
    ]
  );
  }
  await recordReminderSyncChange(reminder, 'upsert');
  return { ok: true, resourceType: 'reminder', syncId: reminder.syncId, id: reminder.id, payload: await enrichReminderResponse(reminder) };
}

async function applySyncAttachmentMutation(userId, mutation) {
  const type = String(mutation.type || '');
  const payload = mutation.payload || {};
  const syncId = String(mutation.syncId || payload.syncId || '');
  if (type !== 'attachment.delete' || !syncId) return { ok: false, status: 400, error: 'Unsupported attachment mutation.', syncId };
  const attachment = await get(
    `SELECT na.* FROM note_attachments na
     JOIN notes n ON n.id = na.noteId
     WHERE na.syncId = ? AND n.ownerUserId = ?`,
    [syncId, userId]
  );
  if (!attachment) return { ok: true, skipped: true, resourceType: 'attachment', syncId };
  const parent = await get('SELECT locked, lockHash, encryptedContent FROM notes WHERE id = ?', [attachment.noteId]);
  if (isEncryptedLock(parent) && parseEncryptedEnvelope(parent.encryptedContent)?.files.includes(syncId)) {
    return { ok: false, status: 409, error: 'Save the encrypted note without this file before deleting its stored copy.', syncId };
  }
  const incomingStamp = normalizeLwwStamp(mutation.lww || payload);
  if (compareLwwStamp(incomingStamp, rowLwwStamp(attachment)) < 0) {
    return { ok: true, skipped: true, resourceType: 'attachment', syncId, id: attachment.id };
  }
  const recipients = await getNoteRecipientIds(attachment.noteId);
  const filePath = attachmentPath(attachment.storedFilename);
  await run(`UPDATE native_upload_receipts SET state = 'deleted', updatedAt = ?
    WHERE userId = ? AND resourceType = 'attachment' AND resourceSyncId = ? AND state = 'active'`,
  [new Date().toISOString(), userId, syncId]);
  removeFileAfterCommit(filePath);
  await run('DELETE FROM note_attachments WHERE id = ?', [attachment.id]);
  await recordAttachmentSyncChange({
    ...attachment,
    lwwPhysicalMs: incomingStamp.physicalMs,
    lwwLogical: incomingStamp.logical,
    lwwDeviceId: incomingStamp.deviceId,
    lwwOperationId: incomingStamp.operationId
  }, 'delete', recipients);
  await broadcastNoteChange(attachment.noteId, 'updated', undefined, { preserveStamp: isEncryptedLock(parent) || isEncryptedFileName(attachment.originalName) });
  return { ok: true, resourceType: 'attachment', syncId, id: attachment.id, deleted: true };
}

// Serialize retries of the same operation, not independent note edits.
const nativeOperationsInFlight = new Map();
async function executeSyncMutation(userId, mutation) {
  const operationId = mutation.operationId;
  if (operationId !== undefined && (typeof operationId !== 'string' || !operationId || operationId.length > 160)) {
    return { ok: false, status: 400, error: 'Invalid operationId.' };
  }
  const key = operationId ? `${userId}:${operationId}` : null;
  if (key && nativeOperationsInFlight.has(key)) {
    await nativeOperationsInFlight.get(key);
    return executeSyncMutation(userId, mutation);
  }
  let release;
  if (key) nativeOperationsInFlight.set(key, new Promise(resolve => { release = resolve; }));
  try {
    return await withDatabaseTransaction(async () => {
      const executeCore = async () => {
      const type = String(mutation.type || '');
      let result;
      if (type === 'reminder.action') result = await applyReminderOccurrenceAction(userId, mutation.payload || {});
      else if (type.startsWith('note.')) result = await applySyncNoteMutation(userId, mutation);
      else if (type === 'reminder.occurrence') result = await applyWorkspaceReminderOccurrence(userId,mutation);
      else if (type.startsWith('reminder.')) result = await applySyncReminderMutation(userId, mutation);
      else if (type.startsWith('attachment.')) result = await applySyncAttachmentMutation(userId, mutation);
      else result = { ok: false, status: 400, error: 'Unsupported mutation type.', type };
      return result;
      };
      return mutation.protocolVersion === 2 ? workspaceSync.apply(userId,mutation,executeCore) : executeCore();
    });
  } finally {
    if (key) { nativeOperationsInFlight.delete(key); release(); }
  }
}

async function applyWorkspaceReminderOccurrence(userId,mutation) {
  const payload=mutation.payload || {};
  const reminder=await get('SELECT * FROM reminders WHERE syncId = ? AND userId = ?', [mutation.syncId,userId]);
  if (!reminder || !await reminderIsVisibleToUser(reminder,userId)) return {ok:false,error:'Reminder is not accessible.'};
  const version=Number(reminder.scheduleVersion || 1);
  if (Number(payload.scheduleVersion) !== version || reminder.status === 'dismissed') return {ok:true,skipped:true,id:reminder.id};
  const due=normalizeReminderDueAt(payload.occurrenceDueAtUtc);
  if (!due || !Number.isFinite(Date.parse(due)) || Date.parse(due) > Date.now() ||
    occurrenceId({...reminder,dueAtUtc:due,scheduleVersion:version}) !== payload.occurrenceId ||
    !isRepeatOccurrence(reminder.scheduleAnchorAtUtc || reminder.dueAtUtc,due,parseRepeatRule(reminder.repeatRule),reminder.timezone || 'UTC')) return {ok:false,error:'Invalid reminder occurrence.'};
  await persistReminderOccurrence({...await enrichReminderResponse(reminder),dueAtUtc:due});
  const next=nextRepeatDueAt(due,parseRepeatRule(reminder.repeatRule),reminder.timezone || 'UTC',Date.now(),reminder.scheduleAnchorAtUtc || due);
  if ((next && Date.parse(next) > Date.parse(reminder.dueAtUtc || '')) || (!next && reminder.status === 'pending' && Date.parse(reminder.dueAtUtc) === Date.parse(due))) {
    const stamp=serverLwwStamp();
    await run(`UPDATE reminders SET dueAtUtc = ?,status = ?,updatedAt = ?,lwwPhysicalMs = ?,lwwLogical = ?,lwwDeviceId = ?,lwwOperationId = ?
      WHERE id = ? AND userId = ?`, [next || due,next ? 'pending' : 'fired',new Date().toISOString(),stamp.physicalMs,stamp.logical,stamp.deviceId,stamp.operationId,reminder.id,userId]);
    await recordReminderSyncChange(await get('SELECT * FROM reminders WHERE id = ?', [reminder.id]),'upsert');
  }
  return {ok:true,resourceType:'reminder',syncId:reminder.syncId,id:reminder.id};
}

async function persistReminderOccurrence(reminder) {
  if (!reminder.syncId || !reminder.dueAtUtc) return;
  const id = occurrenceId(reminder);
  const payload = { ...reminder, occurrenceId: id, scheduleVersion: Number(reminder.scheduleVersion || 1) };
  await run(`INSERT OR IGNORE INTO reminder_occurrences
    (occurrenceId, userId, reminderSyncId, dueAtUtc, payload, createdAt) VALUES (?, ?, ?, ?, ?, ?)`,
    [id, reminder.userId, reminder.syncId, reminder.dueAtUtc, JSON.stringify(payload), new Date().toISOString()]);
  await run("DELETE FROM reminder_occurrences WHERE createdAt < datetime('now', '-30 days')");
}

async function nativeOccurrencesForUser(userId) {
  const rows = await all(`SELECT o.* FROM reminder_occurrences o
    JOIN reminders r ON r.syncId = o.reminderSyncId AND r.userId = o.userId
    LEFT JOIN notes n ON n.id = r.noteId
    WHERE o.userId = ? AND (r.noteId IS NULL OR (n.id IS NOT NULL AND n.archived = 0 AND n.trashed = 0
      AND (n.ownerUserId = ? OR EXISTS (SELECT 1 FROM note_collaborators c WHERE c.noteId = n.id AND c.userId = ?))))
      AND r.status != 'dismissed'
    ORDER BY o.dueAtUtc DESC LIMIT 2000`, [userId, userId, userId]);
  return rows.map(row => ({ ...JSON.parse(row.payload), occurrenceId: row.occurrenceId,
    state: row.state, snoozeUntil: row.snoozeUntil }));
}

async function applyReminderOccurrenceAction(userId, payload) {
  if (!['dismissed', 'snoozed'].includes(payload.state)) return { ok: false, status: 400, error: 'Invalid reminder action.' };
  const occurrenceKey = String(payload.occurrenceId || '');
  const existingOccurrence = await get('SELECT * FROM reminder_occurrences WHERE occurrenceId = ? AND userId = ?', [occurrenceKey, userId]);
  const reminderSyncId = String(payload.reminderSyncId || existingOccurrence?.reminderSyncId || '');
  const reminder = await get('SELECT * FROM reminders WHERE syncId = ? AND userId = ?', [reminderSyncId, userId]);
  if (!reminder || reminder.status === 'dismissed') return { ok: false, status: 409, error: 'Reminder occurrence is no longer available.' };
  const scheduleVersion = Number(reminder.scheduleVersion || 1);
  if (payload.scheduleVersion !== undefined && Number(payload.scheduleVersion) !== scheduleVersion) {
    return { ok: false, status: 409, error: 'Reminder occurrence belongs to an older schedule.' };
  }
  const prefix = `${reminderSyncId}@`;
  const suffix = `#v${scheduleVersion}`;
  if (!occurrenceKey.startsWith(prefix) || !occurrenceKey.endsWith(suffix)) {
    return { ok: false, status: 409, error: 'Reminder occurrence identity is invalid.' };
  }
  const occurrenceDueAtUtc = normalizeReminderDueAt(occurrenceKey.slice(prefix.length, -suffix.length));
  if (!occurrenceDueAtUtc || !Number.isFinite(Date.parse(occurrenceDueAtUtc)) ||
      occurrenceId({ syncId: reminderSyncId, dueAtUtc: occurrenceDueAtUtc, scheduleVersion }) !== occurrenceKey ||
      Date.parse(occurrenceDueAtUtc) > Date.now() ||
      !isRepeatOccurrence(reminder.scheduleAnchorAtUtc || reminder.dueAtUtc, occurrenceDueAtUtc,
        parseRepeatRule(reminder.repeatRule), reminder.timezone || 'UTC')) {
    return { ok: false, status: 409, error: 'Reminder occurrence is no longer available.' };
  }
  if (reminder.noteId && !(await reminderIsVisibleToUser(reminder, userId))) return { ok: false, status: 403, error: 'Note not accessible.' };
  let row = existingOccurrence;
  if (!row) {
    const enriched = await enrichReminderResponse(reminder);
    await persistReminderOccurrence({ ...enriched, dueAtUtc: occurrenceDueAtUtc, occurrenceId: occurrenceKey, scheduleVersion });
    row = await get('SELECT * FROM reminder_occurrences WHERE occurrenceId = ? AND userId = ?', [occurrenceKey, userId]);
  }
  const storedOccurrence = parseJson(row.payload, {});
  if (Number(storedOccurrence.scheduleVersion || 1) !== scheduleVersion || storedOccurrence.dueAtUtc !== occurrenceDueAtUtc) {
    return { ok: false, status: 409, error: 'Reminder occurrence belongs to an older schedule.' };
  }
  const snoozeTime = Date.parse(payload.snoozeUntil);
  if (payload.state === 'snoozed' && !Number.isFinite(snoozeTime)) {
    return { ok: false, status: 400, error: 'Snooze time must be a valid date.' };
  }
  await run('UPDATE reminder_occurrences SET state = ?, snoozeUntil = ? WHERE occurrenceId = ? AND userId = ?',
    [payload.state, payload.state === 'snoozed' ? new Date(snoozeTime).toISOString() : null, row.occurrenceId, userId]);
  return { ok: true, resourceType: 'reminder-occurrence', syncId: row.occurrenceId };
}

app.get('/api/client/capabilities', requireAuth, (_req, res) => res.json({
  serverVersion: KEPT_VERSION, nativeProtocolVersion: 3, noteRevisions: false,
  personalReminders: true, reminderOccurrences: true, reminderScheduleDefinitions: true,
  idempotentMutations: false, idempotentUploads: true
}));
app.get('/api/native/reminders/occurrences', requireAuth, asyncRoute(async (req, res) => {
  res.json(await nativeOccurrencesForUser(req.user.id));
}));
if (process.env.KEPT_TEST_MODE === '1') {
  app.post('/api/test/reminders/tick', requireAuth, asyncRoute(async (req, res) => {
    const timestamp = Date.parse(String(req.body?.now || ''));
    if (!Number.isFinite(timestamp)) return res.status(400).json({ error: 'A valid deterministic tick time is required.' });
    const result = await processDueReminders(new Date(timestamp));
    res.json({ ok: true, now: timestamp, ...result });
  }));
}

workspaceImport.mount(app,requireAuth,asyncRoute);

app.post('/api/sync/mutations', requireAuth, asyncRoute(async (req, res) => {
  const v2 = Number(req.body?.protocolVersion) === 2;
  const mutations = Array.isArray(req.body?.mutations) ? req.body.mutations.map(mutation => ({ ...mutation, protocolVersion: v2 ? 2 : 1 })) : [];
  // Legacy clients send their entire offline queue in a single request.
  if (v2 && mutations.length > 500) return res.status(400).json({ error: 'Send at most 500 operations per request.' });
  if (!mutations.length) return res.json({ results: [], serverTime: Date.now() });
  const priority = {
    'label.upsert': -3, 'binder.upsert': -2, 'savedPlace.upsert': -1,
    'note.upsert': 0, 'note.binder': 0,
    'note.view-state': 1,
    'note.delete': 2,
    'note.reorder': 3,
    'reminder.upsert': 4,
    'reminder.delete': 5, 'reminder.occurrence': 6,
    'attachment.delete': 7
  };
  const ordered = mutations
    .map((mutation, index) => ({ mutation, index }))
    .sort((left, right) =>
      (priority[left.mutation.type] ?? 99) - (priority[right.mutation.type] ?? 99) ||
      left.index - right.index
    );
  const results = new Array(mutations.length);
  for (const { mutation, index } of ordered) {
    try {
      results[index] = await executeSyncMutation(req.user.id, mutation);
      // A refused change stays queued on the device and is resent each sync,
      // so say which kind and why (never its content) (#226).
      if (results[index]?.ok === false) console.warn('Sync change refused:', mutation.type, results[index].status || '', results[index].error || '');
    } catch (error) {
      console.error('Sync mutation failed:', error);
      results[index] = { ok: false, status: error.status || 500, ...(error.code === 'STORAGE_QUOTA_EXCEEDED' ? {code:error.code} : {}), error: error.message || 'Sync mutation failed.', type: mutation.type };
    }
  }
  // Opt in explicitly: older v1 and v2 mobile bundles still expect a snapshot.
  // New clients acknowledge these results, then page the existing changes feed
  // from their last applied cursor (never skip intervening remote edits).
  const snapshot = v2 && req.body?.responseMode === 'ack' ? undefined : await withDatabaseTransaction(async () => {
    const extra = v2 ? await workspaceSync.resources(req.user.id) : {};
    return { ...await syncSnapshotForUser(req.user.id), ...extra };
  });
  if (process.env.KEPT_TEST_MODE === '1' && req.get('x-kept-test-drop-response') === '1') {
    req.socket.destroy();
    return;
  }
  res.json({ ...(v2 ? { protocolVersion: 2 } : {}), results, serverTime: Date.now(), ...(snapshot ? { snapshot } : {}) });
}));


app.get('/api/notes', requireAuth, asyncRoute(async (req, res) => {
  const trace = req.query.view === 'card' ? createPerfTrace('notes-card', {
    view: req.query.view || '',
    limit: req.query.limit || '',
    cursor: !!req.query.cursor,
    q: !!req.query.q
  }) : null;
  scheduleTrashPurgeIfStale();
  trace?.mark('scheduled-trash-purge');

  if (req.query.view === 'card') {
    const dateSearch = parseDateSearch(req.query.q);
    if (dateSearch.invalid) return sendJsonWithPerf(res, trace, { notes: [], nextCursor: null });
    if (dateSearch.range && (req.query.dateStart !== undefined || req.query.dateEnd !== undefined)) {
      // Native and browser clients supply their local-day boundaries in UTC.
      // They only narrow this user's existing accessible-note query.
      const start = new Date(String(req.query.dateStart));
      const end = new Date(String(req.query.dateEnd));
      if (!Number.isFinite(+start) || !Number.isFinite(+end) || start >= end) {
        return res.status(400).json({ error: 'Invalid creation-date range.' });
      }
      dateSearch.range = { start, end };
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 80, 1), 200);
    const cursor = decodeNotesCursor(req.query.cursor);
    const searchTokens = searchTokensFromQuery(req.query.q);
    const searchWhere = noteSearchWhere(searchTokens, { protectLockedContent: !!req.mcpToken, organizationVisible: true });
    const searchOperators = searchOperatorsFromQuery(req.query.q);
    const operatorWhere = noteOperatorWhere(searchOperators, true);
    const whereClauses = [];
    if (req.mcpToken && (searchOperators.hasImage || searchOperators.hasCheckbox || searchOperators.hasDrawing || searchOperators.hasUrl || searchOperators.hasAttachment)) {
      whereClauses.push('locked = 0');
    }
    const queryParams = [req.user.id, req.user.id, req.user.id, req.user.id];
    if (dateSearch.range) {
      whereClauses.push('julianday(createdAt) >= julianday(?) AND julianday(createdAt) < julianday(?)');
      queryParams.push(dateSearch.range.start.toISOString(), dateSearch.range.end.toISOString());
    }
    if (cursor) {
      whereClauses.push(`(
        userPinned < ?
        OR (userPinned = ? AND effectiveSortOrder < ?)
        OR (userPinned = ? AND effectiveSortOrder = ? AND id < ?)
      )`);
      queryParams.push(cursor.pinned, cursor.pinned, cursor.sortOrder, cursor.pinned, cursor.sortOrder, cursor.id);
    }
    if (searchWhere.clause) {
      whereClauses.push(searchWhere.clause);
      queryParams.push(...searchWhere.params);
    }
    if (operatorWhere.clauses.length) {
      whereClauses.push(...operatorWhere.clauses);
      queryParams.push(...operatorWhere.params);
    }
    const pageWhere = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';
    let page;
    let hasMore;
    if (!searchTokens.length && !operatorWhere.clauses.length && !dateSearch.range) {
      const keyRows = await all(
        `WITH accessible_notes AS (
          SELECT notes.id,
                 COALESCE(
                   pos.sortOrder,
                   notes.sortOrder,
                   notes.id
                 ) AS effectiveSortOrder,
                 CASE WHEN user_pins.noteId IS NOT NULL THEN 1 ELSE 0 END AS userPinned
          FROM notes
          LEFT JOIN user_pins ON user_pins.noteId = notes.id AND user_pins.userId = ?
          LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
          LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
          WHERE notes.ownerUserId = ? OR access.userId IS NOT NULL
        )
        SELECT * FROM accessible_notes
        ${pageWhere}
        ORDER BY userPinned DESC, effectiveSortOrder DESC, id DESC
        LIMIT ?`,
        [...queryParams, limit + 1]
      );
      trace.mark('key-query', { rows: keyRows.length, limit });
      const pageKeys = keyRows.slice(0, limit);
      hasMore = keyRows.length > limit;
      if (!pageKeys.length) return sendJsonWithPerf(res, trace, { notes: [], nextCursor: null });

      const pageIds = pageKeys.map(row => row.id);
      const idPlaceholders = pageIds.map(() => '?').join(',');
      const rows = await all(
        `SELECT notes.*, ${sharedOrganization.fields(req.user.id)},
                COALESCE(pos.sortOrder, notes.sortOrder, notes.id) AS effectiveSortOrder,
                CASE WHEN user_pins.noteId IS NOT NULL THEN 1 ELSE 0 END AS userPinned,
                COALESCE(view_state.completedChecklistCollapsed, 0) AS completedChecklistCollapsed,
                owner.displayName AS ownerDisplayName,
                owner.username AS ownerUsername,
                owner.avatarPreset AS ownerAvatarPreset,
                ${viewOnlySql('access')} AS viewOnly,
                (SELECT GROUP_CONCAT(nc.userId) FROM note_collaborators nc WHERE nc.noteId = notes.id) AS collaboratorIds,
                lastEditor.displayName AS lastEditorDisplayName,
                (SELECT COUNT(*) FROM note_attachments na WHERE na.noteId = notes.id) AS attachmentCount,
                (SELECT GROUP_CONCAT(na.originalName, ' ') FROM note_attachments na WHERE na.noteId = notes.id) AS attachmentNames
         FROM notes
         LEFT JOIN users owner ON owner.id = notes.ownerUserId
         LEFT JOIN users lastEditor ON lastEditor.id = notes.lastEditorUserId
         LEFT JOIN user_pins ON user_pins.noteId = notes.id AND user_pins.userId = ?
         LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
         LEFT JOIN user_note_view_states view_state ON view_state.noteId = notes.id AND view_state.userId = ?
         LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
         WHERE notes.id IN (${idPlaceholders})`,
        [req.user.id, req.user.id, req.user.id, req.user.id, ...pageIds]
      );
      trace.mark('detail-query', { rows: rows.length });
      const order = new Map(pageKeys.map((row, index) => [row.id, index]));
      page = rows.sort((a, b) => order.get(a.id) - order.get(b.id));
      trace.mark('detail-sort');
    } else {
      const rows = await all(
        `WITH accessible_notes AS (
          SELECT notes.*, ${sharedOrganization.fields(req.user.id)},
                 COALESCE(
                   pos.sortOrder,
                   notes.sortOrder,
                   notes.id
                 ) AS effectiveSortOrder,
                 CASE WHEN user_pins.noteId IS NOT NULL THEN 1 ELSE 0 END AS userPinned,
                 COALESCE(view_state.completedChecklistCollapsed, 0) AS completedChecklistCollapsed,
                 owner.displayName AS ownerDisplayName,
                 owner.username AS ownerUsername,
                 owner.avatarPreset AS ownerAvatarPreset,
                 ${viewOnlySql('access')} AS viewOnly,
                 (SELECT GROUP_CONCAT(nc.userId) FROM note_collaborators nc WHERE nc.noteId = notes.id) AS collaboratorIds,
                 lastEditor.displayName AS lastEditorDisplayName,
                 (SELECT COUNT(*) FROM note_attachments na WHERE na.noteId = notes.id) AS attachmentCount,
                 (SELECT GROUP_CONCAT(na.originalName, ' ') FROM note_attachments na WHERE na.noteId = notes.id) AS attachmentNames
          FROM notes
          LEFT JOIN users owner ON owner.id = notes.ownerUserId
          LEFT JOIN users lastEditor ON lastEditor.id = notes.lastEditorUserId
          LEFT JOIN user_pins ON user_pins.noteId = notes.id AND user_pins.userId = ?
          LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
          LEFT JOIN user_note_view_states view_state ON view_state.noteId = notes.id AND view_state.userId = ?
          LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
          WHERE notes.ownerUserId = ? OR access.userId IS NOT NULL
        )
        SELECT * FROM accessible_notes
        ${pageWhere}
        ORDER BY userPinned DESC, effectiveSortOrder DESC, id DESC
        LIMIT ?`,
        [...queryParams.slice(0, 2), req.user.id, ...queryParams.slice(2), limit + 1]
      );
      trace.mark('search-query', { rows: rows.length, limit, tokens: searchTokens.length });
      page = rows.slice(0, limit);
      hasMore = rows.length > limit;
    }
    const me = req.user.id;
    const userIds = new Set();
    for (const row of page) {
      if (row.ownerUserId) userIds.add(row.ownerUserId);
      if (row.collaboratorIds) {
        for (const id of String(row.collaboratorIds).split(',')) {
          const n = Number(id);
          if (n) userIds.add(n);
        }
      }
    }
    let userMap = new Map();
    if (userIds.size) {
      const ids = Array.from(userIds);
      const placeholders = ids.map(() => '?').join(',');
      const userRows = await all(
        `SELECT id, username, displayName, avatarDataUrl, avatarPreset FROM users WHERE id IN (${placeholders})`,
        ids
      );
      userMap = new Map(userRows.map(u => [u.id, u]));
      trace.mark('user-query', { rows: userRows.length });
    } else {
      trace.mark('user-query-skipped');
    }
    const notes = page.map(row => {
      const owner = userMap.get(row.ownerUserId);
      if (owner) {
        row.ownerDisplayName = owner.displayName;
        row.ownerUsername = owner.username;
        row.ownerAvatarPreset = owner.avatarPreset || 'cat';
        row.ownerAvatarDataUrl = owner.id === me ? '' : (owner.avatarDataUrl || '');
      }
      const collabIds = row.collaboratorIds
        ? String(row.collaboratorIds).split(',').map(Number).filter(Boolean)
        : [];
      row.collaborators = JSON.stringify(collabIds.map(id => {
        const u = userMap.get(id);
        if (!u) return null;
        return {
          id: u.id,
          username: u.username,
          displayName: u.displayName,
          avatarDataUrl: u.id === me ? '' : (u.avatarDataUrl || ''),
          avatarPreset: u.avatarPreset || 'cat',
          online: realtimeClients.has(u.id)
        };
      }).filter(Boolean));
      const note = dbNoteToCard(row, { includeSearchText: !!searchTokens.length });
      note.ownerOnline = realtimeClients.has(note.ownerUserId);
      note.collaborators = (note.collaborators || []).filter(Boolean).map(c => ({
        ...c,
        online: realtimeClients.has(c.id)
      }));
      if (note.ownerUserId === me) {
        note.ownerDisplayName = undefined;
        note.ownerUsername = undefined;
      }
      return note;
    });
    trace.mark('map-cards', { notes: notes.length });
    const attachmentNoteIds = notes.filter(note => note.hasAttachments).map(note => note.id);
    if (attachmentNoteIds.length) {
      const placeholders = attachmentNoteIds.map(() => '?').join(',');
      const attachmentRows = await all(
        `SELECT id, syncId, noteId, originalName, fileSize, mimeType, uploadedAt,
                lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId
         FROM note_attachments
         WHERE noteId IN (${placeholders})
         ORDER BY uploadedAt DESC`,
        attachmentNoteIds
      );
      trace.mark('attachment-query', { rows: attachmentRows.length, notes: attachmentNoteIds.length });
      const attachmentsByNoteId = new Map();
      for (const attachment of attachmentRows) {
        if (!attachmentsByNoteId.has(attachment.noteId)) {
          attachmentsByNoteId.set(attachment.noteId, []);
        }
        attachmentsByNoteId.get(attachment.noteId).push({
          ...attachmentResponse(attachment)
        });
      }
      for (const note of notes) {
        const attachments = attachmentsByNoteId.get(note.id);
        if (!attachments) continue;
        note.attachments = attachments;
        note.hasAttachments = true;
        note.attachmentCount = attachments.length;
      }
    } else {
      trace.mark('attachment-query-skipped');
    }
    return sendJsonWithPerf(res, trace, {
      notes: req.mcpToken ? notes.map(note => mcpNoteResponse(note, false)) : notes,
      nextCursor: hasMore ? encodeNotesCursor(page[page.length - 1]) : null
    });
  }

  // Avatars (data URLs) can be hundreds of KB each. Joining `owner.avatarDataUrl`
  // and per-collaborator avatars onto every note row produces a payload that
  // grows quadratically with note count × avatar size — easily 100 MB+ for a
  // user with hundreds of imported notes and a high-res avatar. Instead we
  // fetch avatars once per distinct user and let the client merge them in.
  const rows = await all(
    `SELECT notes.*, ${sharedOrganization.fields(req.user.id)},
            COALESCE(pos.sortOrder, notes.sortOrder) AS effectiveSortOrder,
            CASE WHEN user_pins.noteId IS NOT NULL THEN 1 ELSE 0 END AS userPinned,
            COALESCE(view_state.completedChecklistCollapsed, 0) AS completedChecklistCollapsed,
            owner.displayName AS ownerDisplayName,
            owner.username AS ownerUsername,
            owner.avatarPreset AS ownerAvatarPreset,
            ${viewOnlySql('access')} AS viewOnly,
            (SELECT GROUP_CONCAT(nc.userId) FROM note_collaborators nc WHERE nc.noteId = notes.id) AS collaboratorIds,
            lastEditor.displayName AS lastEditorDisplayName
     FROM notes
     LEFT JOIN users owner ON owner.id = notes.ownerUserId
     LEFT JOIN users lastEditor ON lastEditor.id = notes.lastEditorUserId
     LEFT JOIN user_pins ON user_pins.noteId = notes.id AND user_pins.userId = ?
     LEFT JOIN user_note_positions pos ON pos.noteId = notes.id AND pos.userId = ?
     LEFT JOIN user_note_view_states view_state ON view_state.noteId = notes.id AND view_state.userId = ?
     LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
     WHERE notes.ownerUserId = ? OR access.userId IS NOT NULL
     ORDER BY effectiveSortOrder DESC, notes.id DESC`,
    [req.user.id, req.user.id, req.user.id, req.user.id, req.user.id]
  );

  // Collect every userId we'll need to resolve (owners + collaborators)
  // and fetch each user record once. This caps the avatar payload at
  // (number of distinct users) × (avatar size), independent of note count.
  const userIds = new Set();
  for (const row of rows) {
    if (row.ownerUserId) userIds.add(row.ownerUserId);
    if (row.collaboratorIds) {
      for (const id of String(row.collaboratorIds).split(',')) {
        const n = Number(id);
        if (n) userIds.add(n);
      }
    }
  }
  let userMap = new Map();
  if (userIds.size) {
    const ids = Array.from(userIds);
    const placeholders = ids.map(() => '?').join(',');
    const userRows = await all(
      `SELECT id, username, displayName, avatarDataUrl, avatarPreset FROM users WHERE id IN (${placeholders})`,
      ids
    );
    userMap = new Map(userRows.map(u => [u.id, u]));
  }

  // Avatars are big (data-URL PNGs can be 600KB+). The previous version
  // duplicated the requesting user's own avatar onto every owned note,
  // exploding the response to 200MB+. The client already has its own
  // session avatar, so we only need to ship avatars for OTHER users
  // (shared-note owners and collaborators that aren't the requester).
  const me = req.user.id;

  // Fetch attachments for all notes
  const noteIds = rows.map(r => r.id);
  const attachmentsByNoteId = new Map();
  if (noteIds.length) {
    const placeholders = noteIds.map(() => '?').join(',');
    const attachments = await all(
      `SELECT id, syncId, noteId, originalName, fileSize, mimeType, uploadedAt,
              lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId
       FROM note_attachments WHERE noteId IN (${placeholders}) ORDER BY uploadedAt DESC`,
      noteIds
    );
    for (const att of attachments) {
      if (!attachmentsByNoteId.has(att.noteId)) {
        attachmentsByNoteId.set(att.noteId, []);
      }
      attachmentsByNoteId.get(att.noteId).push(attachmentResponse(att));
    }
  }

  res.json(rows.map(row => {
    const owner = userMap.get(row.ownerUserId);
    if (owner && owner.id !== me) {
      row.ownerAvatarDataUrl = owner.avatarDataUrl || '';
    } else {
      row.ownerAvatarDataUrl = '';
    }

    const collabIds = row.collaboratorIds
      ? String(row.collaboratorIds).split(',').map(Number).filter(Boolean)
      : [];
    row.collaborators = JSON.stringify(collabIds.map(id => {
      const u = userMap.get(id);
      if (!u) return null;
      return {
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        // Skip the avatar payload for the requester themselves; the
        // client already has it from the session.
        avatarDataUrl: u.id === me ? '' : (u.avatarDataUrl || ''),
        avatarPreset: u.avatarPreset || 'cat'
      };
    }).filter(Boolean));

    const note = dbNoteToApi(row);
    note.attachments = attachmentsByNoteId.get(row.id) || [];
    note.ownerOnline = realtimeClients.has(note.ownerUserId);
    note.collaborators = note.collaborators.filter(Boolean).map(c => ({
      ...c,
      online: realtimeClients.has(c.id)
    }));
    return req.mcpToken ? mcpNoteResponse(note, false) : note;
  }));
}));

app.get('/api/notes/search', requireAuth, asyncRoute(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  const notes = await accessibleNoteSummaries(req.user.id, { query: q, limit: 20, protectLockedContent: !!req.mcpToken });
  if (!req.mcpToken) return res.json(notes);
  res.json(notes.map(note => mcpNoteResponse(note, false)));
}));

app.get('/api/ai/context', requireAuth, asyncRoute(async (req, res) => {
  const query = String(req.query.query || req.query.q || '').trim();
  const labels = await all('SELECT id, name FROM labels WHERE userId = ? ORDER BY name COLLATE NOCASE', [req.user.id]);
  const users = await all(
    `SELECT id, username, displayName, avatarDataUrl, avatarPreset
     FROM users
     WHERE id != ? AND enabled = 1
     ORDER BY displayName COLLATE NOCASE, username COLLATE NOCASE
     LIMIT 50`,
    [req.user.id]
  );
  const recentNotes = await accessibleNoteSummaries(req.user.id, { limit: 20 });
  let candidateNotes = query
    ? await accessibleNoteSummaries(req.user.id, { query, limit: 20 })
    : recentNotes;
  if (!candidateNotes.length) candidateNotes = recentNotes;

  let currentOpenNote = null;
  const currentOpenNoteId = Number(req.query.currentOpenNoteId || 0);
  if (currentOpenNoteId) {
    const rows = await accessibleNoteSummaryRows(req.user.id, { noteId: currentOpenNoteId, limit: 1 });
    currentOpenNote = rows[0] ? noteSummaryFromRow(rows[0]) : null;
  }

  res.json({
    currentUser: publicUser(req.user),
    labels,
    users: users.map(publicCollaborator),
    recentNotes,
    candidateNotes,
    currentOpenNote
  });
}));

app.post('/api/ai/action-plan/validate', requireAuth, databaseRoute(async (req, res) => {
  const transcript = String(req.body.transcript || '');
  const actionPlan = req.body.actionPlan;
  const validation = await validateKeptActionPlan(req.user.id, transcript, actionPlan);
  await insertAiActionHistory(
    req.user.id,
    transcript,
    actionPlan,
    validation.normalizedPlan,
    validation.valid ? 'validated' : 'failed'
  );
  res.json(validation);
}));

app.post('/api/ai/action-plan/execute', requireAuth, databaseRoute(async (req, res) => {
  const transcript = String(req.body.transcript || '');
  const actionPlan = req.body.actionPlan;
  const executeOptions = req.body.executeOptions || req.body.options || {};
  const validation = await validateKeptActionPlan(req.user.id, transcript, actionPlan);
  if (!validation.valid) {
    await insertAiActionHistory(req.user.id, transcript, actionPlan, validation.normalizedPlan, 'failed');
    return res.status(400).json({ ok: false, errors: validation.errors, validation });
  }
  if (validation.requiresConfirmation && executeOptions.confirmed !== true) {
    await insertAiActionHistory(req.user.id, transcript, actionPlan, validation.normalizedPlan, 'failed');
    return res.status(409).json({
      ok: false,
      errors: ['This action plan requires confirmation before execution.'],
      requiresConfirmation: true,
      normalizedPlan: validation.normalizedPlan
    });
  }

  const allowPartial = !!executeOptions.allowPartial;
  const selected = Array.isArray(executeOptions.selectedActionIndexes)
    ? new Set(executeOptions.selectedActionIndexes.map(Number).filter(Number.isInteger))
    : null;
  const actions = selectedActionsWithDependencies(validation.normalizedPlan.actions, selected);
  const state = {
    createdNoteIds: [],
    updatedNoteIds: new Set(),
    createdLabelIds: new Set(),
    reminderIds: [],
    remindersToSync: [],
    shareBroadcasts: [],
    lastCreatedNoteId: null
  };
  const executed = [];
  const failed = [];

  try {
    await withDatabaseTransaction(async () => {
      for (let index = 0; index < actions.length; index += 1) {
        const action = actions[index];
        try {
          const result = await executeSmartAction(req.user.id, action, state);
          executed.push({ index, ...result });
        } catch (error) {
          failed.push({ index, type: action.type, error: error.message || 'Action failed.' });
          if (!allowPartial) throw error;
        }
      }
    });
  } catch (error) {
    await insertAiActionHistory(req.user.id, transcript, actionPlan, { executed, failed }, 'failed');
    return res.status(400).json({
      ok: false,
      executed: [],
      failed: failed.length ? failed : [{ error: error.message || 'Execution failed.' }],
      createdNoteIds: [],
      updatedNoteIds: [],
      createdLabelIds: [],
      reminderIds: []
    });
  }

  const status = failed.length ? 'partial' : 'success';
  const response = {
    ok: failed.length === 0,
    executed,
    failed,
    createdNoteIds: state.createdNoteIds,
    updatedNoteIds: Array.from(state.updatedNoteIds),
    createdLabelIds: Array.from(state.createdLabelIds),
    reminderIds: state.reminderIds
  };
  await insertAiActionHistory(req.user.id, transcript, actionPlan, response, status);

  for (const noteId of state.createdNoteIds) await broadcastNoteChange(noteId, 'created', [req.user.id]);
  for (const noteId of state.updatedNoteIds) await broadcastNoteChange(noteId, 'updated');
  for (const share of state.shareBroadcasts) await broadcastNoteChange(share.noteId, 'collaborators-updated', share.previousRecipients);
  if (state.createdLabelIds.size) await cleanupUnusedLabels(req.user.id, Array.from(state.createdLabelIds));
  afterDatabaseCommit(() => syncSmartReminderIntegrations(req.user.id, state.remindersToSync));

  res.status(failed.length ? 207 : 200).json(response);
}));

app.post('/api/ai/notes/:id/archive', requireAuth, asyncRoute(async (req, res) => {
  const noteId = Number(req.params.id);
  if (!noteId) return res.status(400).json({ error: 'noteId is required.' });
  try {
    const status = await setOwnedNoteLifecycleState(req.user.id, noteId, { archived: true, trashed: false });
    await broadcastNoteChange(noteId, 'updated');
    res.json({ ok: true, ...status });
  } catch (error) {
    if (/not owned by you/i.test(error.message || '')) return res.status(404).json({ error: 'Note not found.' });
    throw error;
  }
}));

app.post('/api/ai/notes/:id/trash', requireAuth, asyncRoute(async (req, res) => {
  const noteId = Number(req.params.id);
  if (!noteId) return res.status(400).json({ error: 'noteId is required.' });
  try {
    const status = await setOwnedNoteLifecycleState(req.user.id, noteId, { archived: false, trashed: true });
    await broadcastNoteChange(noteId, 'updated');
    res.json({ ok: true, ...status });
  } catch (error) {
    if (/not owned by you/i.test(error.message || '')) return res.status(404).json({ error: 'Note not found.' });
    throw error;
  }
}));

app.get('/api/notes/:id', requireAuth, asyncRoute(async (req, res) => {
  const row = await getAccessibleNote(Number(req.params.id), req.user.id);
  if (!row) return res.status(404).json({ error: 'Note not found.' });
  const note = dbNoteToApi(row);

  // Fetch attachments for this note
  const attachments = await all(
    `SELECT id, syncId, originalName, fileSize, mimeType, uploadedAt FROM note_attachments WHERE noteId = ? ORDER BY uploadedAt DESC`,
    [note.id]
  );
  note.attachments = attachments.map(att => ({
    id: att.id,
    syncId: att.syncId,
    originalName: att.originalName,
    fileSize: att.fileSize,
    mimeType: att.mimeType,
    uploadedAt: att.uploadedAt
  }));
  note.hasAttachments = note.attachments.length > 0;
  note.attachmentCount = note.attachments.length;
  note.collaborators = await getCollaboratorsForNote(note.id);
  note.ownerOnline = realtimeClients.has(note.ownerUserId);

  if (req.mcpToken) {
    const includeLockedContent = !note.locked || await mcpNoteIsUnlocked(req, note.id);
    return res.json(mcpNoteResponse(note, includeLockedContent));
  }
  res.json(note);
}));

app.get('/api/notes/:id/collaborators', requireAuth, asyncRoute(async (req, res) => {
  const note = await getOwnedNote(Number(req.params.id), req.user.id);
  if (!note) return res.status(404).json({ error: 'Note not found.' });
  res.json(await getCollaboratorsForNote(Number(req.params.id)));
}));

app.put('/api/notes/:id/collaborators', requireAuth, databaseRoute(async (req, res) => {
  const noteId = Number(req.params.id);
  const note = await getOwnedNote(noteId, req.user.id);
  if (!note) return res.status(404).json({ error: 'Note not found.' });
  if (!await externalNoteAccessAllowed(req, note)) {
    return res.status(423).json({ error: 'Unlock the note before changing its collaborators through external access.' });
  }
  if (!note.syncId) {
    note.syncId = `note-${crypto.randomUUID()}`;
    await run('UPDATE notes SET syncId = ? WHERE id = ?', [note.syncId, noteId]);
  }
  const previousRecipients = await getNoteRecipientIds(noteId);
  const previousCollaborators = await all('SELECT userId,directShare FROM note_collaborators WHERE noteId = ?', [noteId]);
  const previousCollaboratorIds = new Set(previousCollaborators.map(row => Number(row.userId)).filter(Boolean));

  const userIds = Array.isArray(req.body.userIds) ? req.body.userIds.map(Number).filter(Boolean) : [];
  const nextSet = new Set(userIds.filter(userId => userId !== req.user.id));
  const explicitDirect = Array.isArray(req.body.directUserIds) ? new Set(req.body.directUserIds.map(Number)) : null;
  // Who may only view (#138). New people can edit unless listed here; older
  // apps don't send it, and leave everyone's access as it was.
  const viewOnly = Array.isArray(req.body.viewOnlyUserIds) ? new Set(req.body.viewOnlyUserIds.map(Number)) : null;
  const newlyAddedUserIds = [];
  await run('UPDATE note_collaborators SET directShare = 0 WHERE noteId = ?', [noteId]);
  for (const userId of nextSet) {
    const exists = await get('SELECT id FROM users WHERE id = ?', [userId]);
    if (exists) {
      const inherited = await get('SELECT noteId FROM binder_note_grants WHERE noteId = ? AND userId = ?', [noteId,userId]);
      // Older clients send the effective people list back unchanged. That must
      // not silently promote inherited binder access into a permanent share.
      const direct = explicitDirect ? explicitDirect.has(userId) : !inherited || previousCollaborators.some(row => row.userId === userId && row.directShare);
      if (!direct) continue;
      const access = viewOnly ? (viewOnly.has(userId) ? 'view' : 'edit') : null;
      await run(
        `INSERT INTO note_collaborators (noteId, userId, createdAt,directShare,access) VALUES (?, ?, ?,1,COALESCE(?,'edit'))
       ON CONFLICT(noteId,userId) DO UPDATE SET directShare = 1, access = COALESCE(?, note_collaborators.access)`,
        [noteId, userId, new Date().toISOString(), access, access]
      );
      if (!previousCollaboratorIds.has(userId)) newlyAddedUserIds.push(userId);
    }
  }
  await moveNoteToTopForUsers(noteId, newlyAddedUserIds);
  // Owner revocation is final, including a previous voluntary-removal Undo.
  await run('DELETE FROM note_collaborator_rejoin_grants WHERE noteId = ?', [noteId]);

  await binderSharing.reconcileNote(noteId);
  const collaborators = await getCollaboratorsForNote(noteId);
  const nextRecipients = await getNoteRecipientIds(noteId);
  await broadcastNoteChange(noteId, 'collaborators-updated', nextRecipients);
  res.json(collaborators);
}));

app.post('/api/notes/:id/collaborators/rejoin', requireAuth, databaseRoute(async (req, res) => {
  const noteId = Number(req.params.id);
  const note = await get('SELECT id FROM notes WHERE id = ?', [noteId]);
  if (!note) return res.status(404).json({ error: 'Note not found.' });

  // Only allow rejoin if this user was recently a collaborator on this note
  // (granted only for voluntary self-removal). Without this check any
  // authenticated user could attach themselves to any note id.
  const cutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const grant = await get(
    'SELECT noteId, access FROM note_collaborator_rejoin_grants WHERE noteId = ? AND userId = ? AND grantedAt >= ?',
    [noteId, req.user.id, cutoff]
  );
  if (!grant) return res.status(403).json({ error: 'Rejoin not permitted.' });

  const access = grant.access === 'view' ? 'view' : 'edit';
  await run(
    `INSERT INTO note_collaborators (noteId, userId, createdAt,directShare,access) VALUES (?, ?, ?,1,?)
       ON CONFLICT(noteId,userId) DO UPDATE SET directShare = 1, access = excluded.access`,
    [noteId, req.user.id, new Date().toISOString(), access]
  );
  await moveNoteToTopForUsers(noteId, [req.user.id]);
  await run('DELETE FROM note_collaborator_rejoin_grants WHERE noteId = ? AND userId = ?', [noteId, req.user.id]);
  await broadcastNoteChange(noteId, 'collaborators-updated');
  res.status(204).end();
}));

app.patch('/api/notes/reorder', requireAuth, databaseRoute(async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return res.status(400).json({ error: 'No note ids provided.' });

  const accessibleRows = await all(
    `SELECT notes.id,notes.syncId FROM notes
     LEFT JOIN note_collaborators access ON access.noteId = notes.id AND access.userId = ?
     WHERE (notes.ownerUserId = ? OR access.userId IS NOT NULL)
     AND notes.id IN (SELECT value FROM json_each(?))`,
    [req.user.id, req.user.id, JSON.stringify(ids)]
  );
  const accessible = new Map(accessibleRows.map(row => [row.id,row]));
  await saveNotePositions(req.user.id, [...new Set(ids)].map(id => accessible.get(id)).filter(Boolean));
  broadcastRealtime([req.user.id], { type: 'notes-changed', action: 'reordered' });
  res.status(204).end();
}));

app.post('/api/notes', requireAuth, databaseRoute(async (req, res) => {
  const noteData = canonicalizeNotePayload({ ...req.body, bgColor: req.body.bgColor ?? req.user.defaultNoteColor ?? '' });
  noteData.binder = await existingBinderName(req.user.id, noteData.binder);
  const encryptionError = await applyNoteEncryption(noteData, { request: req.body });
  if (encryptionError) return res.status(encryptionError.status).json({ error: encryptionError.error });
  const now = new Date().toISOString();
  const trashedAt = noteData.trashed ? now : null;
  const syncId = String(noteData.syncId || noteData.clientId || `note-${crypto.randomUUID()}`);
  const result = await run(
    `INSERT INTO notes
      (ownerUserId, syncId, noteTitle, noteBody, bgColor, bgImage, checkBoxes, images, isCbox, labels, binder, extraFields, locked, lockSalt, lockHash, archived, trashed, trashedAt, sortOrder, createdAt, updatedAt, lastEditorUserId, isDemo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      req.user.id,
      syncId,
      String(noteData.noteTitle || ''),
      noteData.noteBody || '',
      noteData.bgColor || '',
      noteData.bgImage || '',
      JSON.stringify(noteData.checkBoxes || []),
      JSON.stringify(noteData.images || []),
      noteData.isCbox ? 1 : 0,
      JSON.stringify(noteData.labels || []),
      noteData.binder || '',
      JSON.stringify(noteData.extraFields || {}),
      noteData.locked ? 1 : 0,
      noteData.lockSalt || '',
      noteData.lockHash || '',
      noteData.archived ? 1 : 0,
      noteData.trashed ? 1 : 0,
      trashedAt,
      Date.now(),
      now,
      now,
      req.user.id,
      noteData.isDemo ? 1 : 0
    ]
  );
  await storeEncryptedContent(result.id, noteData);
  if (req.body.binderTargetId !== undefined) await binderSharing.move(result.id,req.user.id,req.body.binderTargetId);
  await syncNoteImagesForNote(result.id, req.user.id, noteImageSource(noteData));
  if (noteData.pinned) {
    await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [req.user.id, result.id]);
  }
  if (noteData.isDemo && noteData.pinned) await positionStarterBelowManagedWelcome(result.id, req.user.id);
  await broadcastNoteChange(result.id, 'created', [req.user.id], { syncId });
  const created = await getAccessibleNote(result.id, req.user.id);
  const response = dbNoteToApi(created);
  res.status(201).json(req.mcpToken ? mcpNoteResponse(response, true) : response);
}));

app.patch('/api/notes/:id/binder', requireAuth, databaseRoute(async (req,res) => {
  const note=await getAccessibleNote(Number(req.params.id),req.user.id);
  if (!note) return res.status(404).json({error:'Note not found.'});
  if (!await externalNoteAccessAllowed(req,note)) return res.status(423).json({error:'Unlock the note before moving it.'});
  await binderSharing.move(note.id,req.user.id,req.body.binderId,serverLwwStamp(),req.body.binderName);
  await broadcastNoteChange(note.id,'updated');
  res.json(await noteSyncSnapshot(note.id,req.user.id));
}));

app.patch('/api/notes/:id/organization', requireAuth, asyncRoute(async (req, res) => {
  const result = await withDatabaseTransaction(() => sharedOrganization.update(req.user.id, Number(req.params.id), req.body));
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  const note = await noteSyncSnapshot(result.id, req.user.id);
  res.json(req.mcpToken ? mcpNoteResponse(note, !note.locked || await mcpNoteIsUnlocked(req, note.id)) : note);
}));

app.put('/api/notes/:id', requireAuth, databaseRoute(async (req, res) => {
  const note = await getAccessibleNote(Number(req.params.id), req.user.id);
  if (!note) return res.status(404).json({ error: 'Note not found.' });
  if (req.mcpToken && note.locked && !await mcpNoteIsUnlocked(req, note.id)) {
    return res.status(423).json({ error: 'Unlock this note before modifying it through MCP.' });
  }
  const isOwner = note.ownerUserId === req.user.id;
  const next = canonicalizeNotePayload({ ...dbNoteToApi(note), ...req.body });
  const shouldPinForUser = Object.prototype.hasOwnProperty.call(req.body || {}, 'pinned')
    ? !!req.body.pinned
    : !!note.userPinned;
  if (note.viewOnly) {
    if (viewerChangesContent(note, next)) return res.status(403).json({ error: VIEW_ONLY_ERROR });
    await saveViewerPin(note, req.user.id, shouldPinForUser);
    return res.status(204).end();
  }
  if (!isOwner) {
    next.labels = parseJson(note.labels, []);
    next.binder = note.binder || '';
    next.archived = Boolean(note.archived);
    if (!await binderSharing.canTrash(note.id,req.user.id)) next.trashed = Boolean(note.trashed);
    // Preserve the owner/global note value; the requester's pin state lives in user_pins.
    next.pinned = Boolean(note.pinned);
    next.isCbox = Boolean(note.isCbox);
    next.locked = Boolean(note.locked);
    next.lockSalt = note.lockSalt || '';
    next.lockHash = note.lockHash || '';
  }
  if (await binderSharing.preserveBinder(note.id)) next.binder = note.binder || '';
  else if (isOwner) next.binder = await existingBinderName(req.user.id, next.binder);
  const encryptionError = await applyNoteEncryption(next, { existing: note, request: req.body || {} });
  if (encryptionError) return res.status(encryptionError.status).json({ error: encryptionError.error });
  const trashedAt = nextTrashedAt(note, next);
  await run(
    `UPDATE notes SET
      noteTitle = ?, noteBody = ?, bgColor = ?, bgImage = ?,
      checkBoxes = ?, images = ?, isCbox = ?, labels = ?, binder = ?, extraFields = ?, locked = ?, lockSalt = ?, lockHash = ?, archived = ?, trashed = ?, trashedAt = ?, updatedAt = ?, lastEditorUserId = ?, isDemo = ?
     WHERE id = ?`,
    [
      String(next.noteTitle || ''),
      next.noteBody || '',
      next.bgColor || '',
      next.bgImage || '',
      JSON.stringify(next.checkBoxes || []),
      JSON.stringify(next.images || []),
      next.isCbox ? 1 : 0,
      JSON.stringify(next.labels || []),
      next.binder || '',
      JSON.stringify(next.extraFields || {}),
      next.locked ? 1 : 0,
      next.lockSalt || '',
      next.lockHash || '',
      next.archived ? 1 : 0,
      next.trashed ? 1 : 0,
      trashedAt,
      new Date().toISOString(),
      req.user.id,
      next.isDemo ? 1 : 0,
      Number(req.params.id)
    ]
  );
  if (shouldPinForUser) {
    await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [req.user.id, Number(req.params.id)]);
  } else {
    await run('DELETE FROM user_pins WHERE userId = ? AND noteId = ?', [req.user.id, Number(req.params.id)]);
  }
  await storeEncryptedContent(Number(req.params.id), next);
  await syncNoteImagesForNote(Number(req.params.id), note.ownerUserId, noteImageSource(next));
  await broadcastNoteChange(Number(req.params.id), 'updated');
  await cleanupUnusedLabels(req.user.id);
  res.status(204).end();
}));

app.patch('/api/notes/:id/view-state', requireAuth, databaseRoute(async (req, res) => {
  const noteId = Number(req.params.id);
  const note = await getAccessibleNote(noteId, req.user.id);
  if (!note) return res.status(404).json({ error: 'Note not found.' });

  await run(
    `INSERT INTO user_note_view_states (userId, noteId, completedChecklistCollapsed, updatedAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(userId, noteId) DO UPDATE SET
       completedChecklistCollapsed = excluded.completedChecklistCollapsed,
       updatedAt = excluded.updatedAt`,
    [req.user.id, noteId, req.body?.completedChecklistCollapsed ? 1 : 0, new Date().toISOString()]
  );
  await recordNoteSyncChange(noteId, 'upsert', [req.user.id]);
  broadcastRealtime([req.user.id], { type: 'notes-changed', action: 'view-state-updated', noteId });

  res.status(204).end();
}));

app.patch('/api/notes/:id', requireAuth, databaseRoute(async (req, res) => {
  const existing = await getAccessibleNote(Number(req.params.id), req.user.id);
  if (!existing) return res.status(404).json({ error: 'Note not found.' });
  if (req.mcpToken && existing.locked && !await mcpNoteIsUnlocked(req, existing.id)) {
    return res.status(423).json({ error: 'Unlock this note before modifying it through MCP.' });
  }

  const isOwner = existing.ownerUserId === req.user.id;
  const next = canonicalizeNotePayload({ ...dbNoteToApi(existing), ...req.body });
  const shouldPinForUser = Object.prototype.hasOwnProperty.call(req.body || {}, 'pinned')
    ? !!req.body.pinned
    : !!existing.userPinned;
  if (existing.viewOnly) {
    if (viewerChangesContent(existing, next)) return res.status(403).json({ error: VIEW_ONLY_ERROR });
    await saveViewerPin(existing, req.user.id, shouldPinForUser);
    return res.status(204).end();
  }
  if (!isOwner) {
    next.labels = parseJson(existing.labels, []);
    next.binder = existing.binder || '';
    next.archived = Boolean(existing.archived);
    if (!await binderSharing.canTrash(existing.id,req.user.id)) next.trashed = Boolean(existing.trashed);
    // Preserve the owner/global note value; the requester's pin state lives in user_pins.
    next.pinned = Boolean(existing.pinned);
    next.isCbox = Boolean(existing.isCbox);
    next.locked = Boolean(existing.locked);
    next.lockSalt = existing.lockSalt || '';
    next.lockHash = existing.lockHash || '';
  }
  if (await binderSharing.preserveBinder(existing.id)) next.binder = existing.binder || '';
  else if (isOwner) next.binder = await existingBinderName(req.user.id, next.binder);
  const encryptionError = await applyNoteEncryption(next, { existing: existing, request: req.body || {} });
  if (encryptionError) return res.status(encryptionError.status).json({ error: encryptionError.error });
  const trashedAt = nextTrashedAt(existing, next);
  await run(
    `UPDATE notes SET
      noteTitle = ?, noteBody = ?, bgColor = ?, bgImage = ?,
      checkBoxes = ?, images = ?, isCbox = ?, labels = ?, binder = ?, extraFields = ?, locked = ?, lockSalt = ?, lockHash = ?, archived = ?, trashed = ?, trashedAt = ?, updatedAt = ?, lastEditorUserId = ?, isDemo = ?
     WHERE id = ?`,
    [
      String(next.noteTitle || ''),
      next.noteBody || '',
      next.bgColor || '',
      next.bgImage || '',
      JSON.stringify(next.checkBoxes || []),
      JSON.stringify(next.images || []),
      next.isCbox ? 1 : 0,
      JSON.stringify(next.labels || []),
      next.binder || '',
      JSON.stringify(next.extraFields || {}),
      next.locked ? 1 : 0,
      next.lockSalt || '',
      next.lockHash || '',
      next.archived ? 1 : 0,
      next.trashed ? 1 : 0,
      trashedAt,
      new Date().toISOString(),
      req.user.id,
      next.isDemo ? 1 : 0,
      Number(req.params.id)
    ]
  );
  if (shouldPinForUser) {
    await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [req.user.id, Number(req.params.id)]);
  } else {
    await run('DELETE FROM user_pins WHERE userId = ? AND noteId = ?', [req.user.id, Number(req.params.id)]);
  }
  await storeEncryptedContent(Number(req.params.id), next);
  await syncNoteImagesForNote(Number(req.params.id), existing.ownerUserId, noteImageSource(next));
  await broadcastNoteChange(Number(req.params.id), 'updated');
  await cleanupUnusedLabels(req.user.id);
  res.status(204).end();
}));

app.post('/api/notes/:id/clone', requireAuth, databaseRoute(async (req, res) => {
  const row = await getAccessibleNote(Number(req.params.id), req.user.id);
  if (!row) return res.status(404).json({ error: 'Note not found.' });

  const now = new Date().toISOString();
  const note = dbNoteToApi(row);
  // Encrypted files belong to the original note and its envelope can't be
  // rewritten here, so a copy would lose them.
  if (isEncryptedLock(note) && parseEncryptedEnvelope(note.encryptedContent)?.files.length) {
    return res.status(409).json({ error: 'Encrypted notes with images or attachments can’t be copied yet.' });
  }
  const result = await run(
    `INSERT INTO notes
     (ownerUserId, noteTitle, noteBody, bgColor, bgImage, checkBoxes, images, isCbox, labels, binder, extraFields, locked, lockSalt, lockHash, archived, trashed, trashedAt, sortOrder, createdAt, updatedAt, isDemo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      req.user.id,
      String(note.noteTitle || ''),
      note.noteBody || '',
      note.bgColor || '',
      note.bgImage || '',
      JSON.stringify(note.checkBoxes || []),
      JSON.stringify(note.images || []),
      note.isCbox ? 1 : 0,
      JSON.stringify(note.labels || []),
      note.binder || '',
      JSON.stringify(noteExtraFields(note)),
      note.locked ? 1 : 0,
      note.lockSalt || '',
      note.lockHash || '',
      note.archived ? 1 : 0,
      note.trashed ? 1 : 0,
      note.trashed ? now : null,
      Date.now(),
      now,
      now,
      note.isDemo ? 1 : 0
    ]
  );
  // A copy of an encrypted note stays encrypted with the same passcode.
  if (isEncryptedLock(note)) await storeEncryptedContent(result.id, note);
  if (note.pinned) {
    await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [req.user.id, result.id]);
  }
  await syncNoteImagesForNote(result.id, req.user.id, noteImageSource(note));
  await broadcastNoteChange(result.id, 'created', [req.user.id]);
  res.status(201).json({ id: result.id });
}));

app.post('/api/notes/merge', requireAuth, databaseRoute(async (req, res) => {
  const orderedIds = Array.isArray(req.body.orderedIds)
    ? req.body.orderedIds.map(Number).filter(Boolean)
    : [];
  if (orderedIds.length < 2) return res.status(400).json({ error: 'At least two notes are required to merge.' });

  // Owned-only. Refuse if any source isn't owned by the requester (we don't
  // want to trash someone else's shared note as a side effect of merge).
  const placeholders = orderedIds.map(() => '?').join(',');
  const rows = await all(
    `SELECT * FROM notes WHERE id IN (${placeholders}) AND ownerUserId = ?`,
    [...orderedIds, req.user.id]
  );
  if (rows.length !== orderedIds.length) {
    return res.status(403).json({ error: 'You can only merge notes you own.' });
  }
  // Re-order rows to match the user's chosen merge order.
  const byId = new Map(rows.map(r => [r.id, r]));
  const sources = orderedIds.map(id => byId.get(id));
  if (sources.some(s => !s)) return res.status(404).json({ error: 'One or more notes were not found.' });
  // The server can't read encrypted content, so it can't merge it.
  if (sources.some(isEncryptedLock)) {
    return res.status(409).json({ error: 'Encrypted notes can’t be merged. Remove the lock from them first.' });
  }

  // Build the merged note. Hybrid: keep text body AND the checklist as
  // first-class fields so the editor can render both stacked. Drawings get
  // flattened to plain inline images (id !== 'drawing') in the merged note.
  const apiNotes = sources.map(dbNoteToApi);

  const mergedTitle = apiNotes.find(n => n.noteTitle && n.noteTitle.trim())?.noteTitle || '';
  const mergedBgColor = apiNotes.find(n => n.bgColor)?.bgColor || '';
  // Treat empty `url("")` as "no image" — older note saves stored it as that
  // literal CSS value when no background was set, and propagating it would
  // make the merged note think it has a real bgImage and apply the .detail-bg
  // class (which forces a white background).
  const hasRealBgImage = (v) => !!v && v !== 'url("")' && v !== 'url()';
  const mergedBgImage = apiNotes.find(n => hasRealBgImage(n.bgImage))?.bgImage || '';

  const bodyParts = [];
  const mergedCheckBoxes = [];
  const mergedImages = [];
  const labelMap = new Map();

  for (const note of apiNotes) {
    if (note.noteBody && note.noteBody.trim()) bodyParts.push(note.noteBody);
    for (const cb of (note.checkBoxes || [])) mergedCheckBoxes.push(cb);
    for (const img of (note.images || [])) {
      // Flatten drawings — strip the editor-marker id so it loads as a
      // regular inline image. The original drawing note remains in trash and
      // is still editable as a drawing if restored.
      const flattened = img.id === 'drawing'
        ? { ...img, id: `drawing-flat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: (img.name || '').replace(/^Drawing\|/, '') }
        : img;
      mergedImages.push(flattened);
    }
    for (const label of (note.labels || [])) {
      if (label.id && !labelMap.has(label.id)) labelMap.set(label.id, label);
    }
  }
  const mergedBody = bodyParts.join('<br><br>');
  const mergedLabels = Array.from(labelMap.values());
  const mergedBinder = apiNotes.find(n => n.binder)?.binder || '';
  const mergedLock = apiNotes.find(n => n.locked && n.lockSalt && n.lockHash);
  // Merge distinct opaque fields, keeping the first selected source's value on conflict.
  const mergedExtraFields = Object.assign({}, ...apiNotes.slice().reverse().map(noteExtraFields));
  // isCbox=true so the editor's checklist surface activates; the new editor
  // logic will additionally render the body when both are present.
  const isCbox = mergedCheckBoxes.length > 0 ? 1 : 0;

  const now = new Date().toISOString();
  const newNoteId = await withDatabaseTransaction(async () => {
    const result = await run(
      `INSERT INTO notes
       (ownerUserId, noteTitle, noteBody, bgColor, bgImage, checkBoxes, images, isCbox, labels, binder, extraFields, locked, lockSalt, lockHash, archived, trashed, trashedAt, sortOrder, createdAt, updatedAt, lastEditorUserId, isDemo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?, ?, 0)`,
      [
        req.user.id,
        String(mergedTitle || ''),
        mergedBody,
        mergedBgColor,
        mergedBgImage,
        JSON.stringify(mergedCheckBoxes),
        JSON.stringify(mergedImages),
        isCbox,
         JSON.stringify(mergedLabels),
         mergedBinder,
         JSON.stringify(mergedExtraFields),
         mergedLock ? 1 : 0,
        mergedLock?.lockSalt || '',
        mergedLock?.lockHash || '',
        Date.now(),
        now,
        now,
        req.user.id
      ]
    );
    const newNoteId = result.id;
    await syncNoteImagesForNote(newNoteId, req.user.id, { noteBody: mergedBody, images: mergedImages });

    // Re-parent attachments from sources onto the merged note. This avoids
    // re-uploading files and keeps the storedFilename references intact.
    await run(
      `UPDATE note_attachments SET noteId = ? WHERE noteId IN (${placeholders})`,
      [newNoteId, ...orderedIds]
    );

    // Re-parent the earliest pending reminder so it fires against the merged
    // note; delete any other pending reminders from the source notes. The
    // editor UI assumes one reminder per note (single chip, single remove
    // action), so dragging multiple reminders onto the merged note would
    // create "invisible" reminders the user can't see or cancel. We pick
    // the earliest pending one (the most conservative — it fires first)
    // and discard the rest. Non-pending reminders (fired/dismissed/snoozed)
    // are historical and stay with the trashed source notes (cascade-purge
    // when trash expires).
    const pendingReminders = await all(
      `SELECT id, dueAtUtc FROM reminders
       WHERE userId = ? AND status = 'pending' AND noteId IN (${placeholders})
       ORDER BY dueAtUtc ASC`,
      [req.user.id, ...orderedIds]
    );
    if (pendingReminders.length > 0) {
      const keepId = pendingReminders[0].id;
      await run(
        `UPDATE reminders SET noteId = ?, updatedAt = ? WHERE id = ?`,
        [newNoteId, now, keepId]
      );
      if (pendingReminders.length > 1) {
        const drop = pendingReminders.slice(1);
        // Fetch full rows so the external-calendar cleanup has gcalEventId etc.
        const dropPlaceholders = drop.map(() => '?').join(',');
        const dropFull = await all(
          `SELECT * FROM reminders WHERE id IN (${dropPlaceholders})`,
          drop.map(r => r.id)
        );
        await run(
          `DELETE FROM reminders WHERE id IN (${dropPlaceholders})`,
          drop.map(r => r.id)
        );
        // Best-effort cleanup of any externally-synced calendar entries.
        // Failures are logged but don't block the merge — the reminder is
        // already gone from our DB and orphaning a remote event is recoverable.
        const caldav = await get('SELECT * FROM caldav_settings WHERE userId = ? AND enabled = 1', [req.user.id]);
        for (const r of dropFull) {
          if (caldav) {
            afterDatabaseCommit(() => deleteReminderFromCaldav(caldav, r.id).catch(err => console.error('CalDAV delete failed during merge:', err.message)));
          }
          afterDatabaseCommit(() => gcalDeleteReminder(req.user.id, r).catch(err => console.error('GCal delete failed during merge:', err.message)));
        }
      }
    }

    // Trash the source notes (10-day auto-purge as usual).
    await run(
      `UPDATE notes SET trashed = 1, trashedAt = ?, updatedAt = ?, lastEditorUserId = ? WHERE id IN (${placeholders})`,
      [now, now, req.user.id, ...orderedIds]
    );
    // Drop pin state for the trashed sources (per-user pin records).
    await run(
      `DELETE FROM user_pins WHERE userId = ? AND noteId IN (${placeholders})`,
      [req.user.id, ...orderedIds]
    );

    return newNoteId;
  });

  const recipients = new Set([req.user.id]);
  for (const id of orderedIds) {
    const r = await getNoteRecipientIds(id);
    r.forEach(uid => recipients.add(uid));
  }
  await broadcastNoteChange(newNoteId, 'created', [req.user.id]);
  for (const id of orderedIds) {
    await broadcastNoteChange(id, 'updated', Array.from(recipients));
  }

  res.status(201).json({ id: newNoteId });

}));

app.patch('/api/notes/labels/:labelId', requireAuth, databaseRoute(async (req, res) => {
  const labelId = Number(req.params.labelId);
  const labelValue = String(req.body.name || '');
  const rows = await all('SELECT id, labels FROM notes WHERE ownerUserId = ?', [req.user.id]);
  const recipientIds = new Set([req.user.id]);

  for (const row of rows) {
    let labels = parseJson(row.labels, []);
    if (labelValue === '') {
      labels = labels.filter(label => label.id !== labelId);
    } else {
      labels = labels.map(label => label.id === labelId ? { ...label, name: labelValue } : label);
    }
    await run('UPDATE notes SET labels = ?, updatedAt = ? WHERE id = ?', [JSON.stringify(labels), new Date().toISOString(), row.id]);
    const noteRecipients = await getNoteRecipientIds(row.id);
    noteRecipients.forEach(userId => recipientIds.add(userId));
  }

  broadcastRealtime([...recipientIds], { type: 'notes-changed', action: 'labels-updated' });
  res.status(204).end();
}));

// One checklist item at a time, applied to the note as stored now (#208), so an
// integration never writes back a stale copy of the whole list.
//   POST   /api/notes/:id/checklist-items          { text | html, done?, indentLevel?, listId?, beforeItemId? }
//   PATCH  /api/notes/:id/checklist-items/:itemId  { text | html?, done?, indentLevel?, listId?, beforeItemId? }
//   DELETE /api/notes/:id/checklist-items/:itemId
function checklistItemRoute(action) {
  return databaseRoute(async (req, res) => {
    const note = await getAccessibleNote(Number(req.params.id), req.user.id);
    if (!note) return res.status(404).json({ error: 'Note not found.' });
    if (note.viewOnly) return res.status(403).json({ error: VIEW_ONLY_ERROR });
    if (note.lockHash === 'e2e:v1') return res.status(409).json({ error: 'This note is encrypted. Change its checklist in a Kept app.' });
    if (req.mcpToken && note.locked && !await mcpNoteIsUnlocked(req, note.id)) {
      return res.status(423).json({ error: 'Unlock this note before modifying it through MCP.' });
    }
    const body = req.body || {};
    const isOwner = note.ownerUserId === req.user.id;
    if (action === 'add' && !note.isCbox && !isOwner) return res.status(403).json({ error: 'Only the owner can add a checklist to this note.' });
    const data = typeof body.html === 'string' ? sanitizeNoteHtml(body.html)
      : typeof body.text === 'string' ? escapeHtml(body.text).replace(/\r?\n/g, '<br>') : undefined;
    const has = key => Object.prototype.hasOwnProperty.call(body, key);
    const change = { action, itemId: req.params.itemId === undefined ? undefined : Number(req.params.itemId), data,
      ...(has('done') ? { done: !!body.done } : {}), ...(has('indentLevel') ? { indentLevel: body.indentLevel } : {}),
      ...(has('listId') ? { listId: body.listId } : {}), ...(has('beforeItemId') ? { beforeItemId: body.beforeItemId } : {}) };
    let result;
    try { result = applyChecklistItemChange({ checkBoxes: parseJson(note.checkBoxes, []), noteBody: note.noteBody }, change); }
    catch (error) { if (error.status) return res.status(error.status).json({ error: error.message }); throw error; }
    const noteBody = result.noteBody === (note.noteBody || '') ? note.noteBody : sanitizeNoteHtml(result.noteBody);
    await run('UPDATE notes SET checkBoxes = ?, noteBody = ?, isCbox = ?, updatedAt = ?, lastEditorUserId = ? WHERE id = ?',
      [JSON.stringify(result.checkBoxes), noteBody || '', isOwner ? 1 : (note.isCbox ? 1 : 0), new Date().toISOString(), req.user.id, note.id]);
    await broadcastNoteChange(note.id, 'updated');
    res.status(action === 'add' ? 201 : 200).json({ item: action === 'delete' ? undefined : result.item,
      note: dbNoteToApi(await getAccessibleNote(note.id, req.user.id)) });
  });
}
app.post('/api/notes/:id/checklist-items', requireAuth, checklistItemRoute('add'));
app.patch('/api/notes/:id/checklist-items/:itemId', requireAuth, checklistItemRoute('update'));
app.delete('/api/notes/:id/checklist-items/:itemId', requireAuth, checklistItemRoute('delete'));

app.delete('/api/notes/:id', requireAuth, databaseRoute(async (req, res) => {
  const noteId = Number(req.params.id);
  const note = await getAccessibleNote(noteId, req.user.id);
  if (!note) return res.status(404).json({ error: 'Note not found.' });

  const isOwner = note.ownerUserId === req.user.id;
  if (isOwner) {
    if (req.mcpToken && !req.mcpCapabilities?.allowPermanentDelete) {
      return res.status(403).json({ error: 'Permanent deletion through MCP is disabled in Kept settings.' });
    }
    if (req.mcpToken && note.locked && !await mcpNoteIsUnlocked(req, note.id)) {
      return res.status(423).json({ error: 'Unlock this note before permanently deleting it through MCP.' });
    }
    const recipients = await getNoteRecipientIds(noteId);
    const deletedSnapshot = {
      syncId: note.syncId || `note-${crypto.randomUUID()}`,
      ...serverLwwStamp()
    };
    deletedSnapshot.lwwPhysicalMs = deletedSnapshot.physicalMs;
    deletedSnapshot.lwwLogical = deletedSnapshot.logical;
    deletedSnapshot.lwwDeviceId = deletedSnapshot.deviceId;
    deletedSnapshot.lwwOperationId = deletedSnapshot.operationId;
    await recordDependentSyncDeletesForNote(noteId, recipients);
    await deleteAttachmentFilesForNote(noteId);
    await deleteImageFilesForNote(noteId);
    await run('DELETE FROM notes WHERE id = ?', [noteId]);
    await broadcastNoteChange(noteId, 'deleted', recipients, { deletedSnapshot });
  } else {
    const left = await leaveSharedNote(note, req.user.id);
    if (!left.ok) return res.status(409).json({ error: left.error });
  }
  await cleanupUnusedLabels(req.user.id);
  res.status(204).end();
}));

// A collaborator "deleting" a note they don't own removes only their own
// access (unshare). REST DELETE /api/notes/:id and the sync note.delete
// mutation share this so both paths mean the same thing.
async function leaveSharedNote(note, userId) {
  if (await get('SELECT noteId FROM binder_note_grants WHERE noteId = ? AND userId = ?', [note.id, userId])) {
    return { ok: false, inheritedFromBinder: true,
      error: 'This note belongs to a shared binder. Leave that binder to remove your access.' };
  }
  // Grant a rejoin token so the snackbar undo flow can re-add them.
  const revokedStamp = serverLwwStamp();
  // Undo puts them back with the same access, so leaving can't turn View into Edit.
  const access = (await get('SELECT access FROM note_collaborators WHERE noteId = ? AND userId = ?', [note.id, userId]))?.access || 'edit';
  await run('DELETE FROM note_collaborators WHERE noteId = ? AND userId = ?', [note.id, userId]);
  await run(
    'INSERT OR REPLACE INTO note_collaborator_rejoin_grants (noteId, userId, grantedAt, access) VALUES (?, ?, ?, ?)',
    [note.id, userId, new Date().toISOString(), access]
  );
  await recordNoteSyncChange(note.id, 'delete', [userId], {
    syncId: note.syncId,
    lwwPhysicalMs: revokedStamp.physicalMs,
    lwwLogical: revokedStamp.logical,
    lwwDeviceId: revokedStamp.deviceId,
    lwwOperationId: revokedStamp.operationId
  });
  broadcastRealtime([userId], {
    type: 'notes-changed',
    action: 'access-revoked',
    noteId: note.id,
    syncId: note.syncId
  });
  await broadcastNoteChange(note.id, 'updated');
  return { ok: true };
}

// ─── Reminder routes ───────────────────────────────────────────────────────

async function reminderNoteMap(reminders) {
  const noteIds = [...new Set((reminders || []).map(reminder => Number(reminder.noteId || 0)).filter(Boolean))];
  if (!noteIds.length) return new Map();
  const placeholders = noteIds.map(() => '?').join(',');
  const notes = await all(
    `SELECT n.id, n.ownerUserId, n.noteTitle, n.noteBody, n.checkBoxes, n.isCbox, n.locked, n.archived, n.trashed,
            GROUP_CONCAT(c.userId) AS collaboratorIds
     FROM notes n LEFT JOIN note_collaborators c ON c.noteId = n.id
     WHERE n.id IN (${placeholders}) GROUP BY n.id`,
    noteIds
  );
  const notesById = new Map(notes.map(note => [Number(note.id), note]));
  const visible = new Map();
  for (const reminder of reminders || []) {
    const noteId = Number(reminder.noteId || 0);
    const userId = Number(reminder.userId || 0);
    const note = notesById.get(noteId);
    if (!note || !userId || note.archived || note.trashed) continue;
    const collaborators = String(note.collaboratorIds || '').split(',').map(Number);
    if (Number(note.ownerUserId) !== userId && !collaborators.includes(userId)) continue;
    visible.set(`${userId}:${noteId}`, note);
  }
  return visible;
}

function firstDefined(...values) {
  return values.find(value => value !== undefined);
}

function normalizeLocationTrigger(value) {
  const trigger = String(value || '').trim().toLowerCase();
  return ['leave', 'exit', 'depart', 'departure'].includes(trigger) ? 'leave' : 'arrive';
}

function normalizeRepeatRule(value) {
  if (!value) return null;
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  const type = String(parsed?.type || '').trim();
  if (!['none', 'daily', 'weekly', 'monthly', 'custom_days'].includes(type)) return null;
  const intervalDays = Number(parsed.intervalDays || 0);
  if (type === 'none' && !parsed.moveToTopOnTrigger) return null;
  return JSON.stringify({
    type,
    ...(type === 'custom_days' ? { intervalDays: Number.isFinite(intervalDays) && intervalDays > 0 ? Math.floor(intervalDays) : 1 } : {}),
    moveToTopOnTrigger: !!parsed.moveToTopOnTrigger
  });
}

function normalizeReminderDueAt(value) {
  if (!value) return null;
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : String(value);
}

function reminderScheduleDefinition(existing = {}) {
  return {
    dueAtUtc: normalizeReminderDueAt(existing.dueAtUtc),
    timezone: String(existing.timezone || 'UTC'),
    repeatRule: normalizeRepeatRule(existing.repeatRule)
  };
}

function reminderScheduleDefinitionChanged(existing, next) {
  const before = reminderScheduleDefinition(existing);
  const after = reminderScheduleDefinition(next);
  return before.dueAtUtc !== after.dueAtUtc || before.timezone !== after.timezone || before.repeatRule !== after.repeatRule;
}

function parseRepeatRule(value) {
  if (!value) return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    const normalized = normalizeRepeatRule(parsed);
    return normalized ? JSON.parse(normalized) : null;
  } catch {
    return null;
  }
}

async function floatReminderNoteToTop(userId, noteId) {
  if (!userId || !noteId) return;
  const note = await getAccessibleNote(noteId, userId);
  if (!note || note.trashed || note.archived) return;
  await run(
    'INSERT OR REPLACE INTO user_note_positions (userId, noteId, sortOrder) VALUES (?, ?, ?)',
    [userId, noteId, Date.now()]
  );
  broadcastRealtime([userId], { type: 'notes-changed', action: 'reordered' });
}

function normalizeReminderPayload(body = {}, existing = {}) {
  const location = body.location && typeof body.location === 'object' ? body.location : {};
  const repeatRuleRaw = Object.prototype.hasOwnProperty.call(body, 'repeatRule') || Object.prototype.hasOwnProperty.call(body, 'repeat_rule')
    ? firstDefined(body.repeatRule, body.repeat_rule)
    : existing.repeatRule;
  const noteIdRaw = firstDefined(body.noteId, body.note_id, body.noteID, body.note?.id, existing.noteId);
  const locationNameRaw = firstDefined(
    body.locationName,
    body.location_name,
    body.triggerLocationName,
    location.displayName,
    location.locationName,
    location.name,
    location.address,
    existing.locationName
  );
  const latitudeRaw = firstDefined(body.latitude, body.lat, location.latitude, location.lat, existing.latitude);
  const longitudeRaw = firstDefined(body.longitude, body.lng, body.lon, location.longitude, location.lng, location.lon, existing.longitude);
  const radiusRaw = firstDefined(body.radiusMeters, body.radius_meters, body.radius, location.radiusMeters, location.radius_meters, location.radius, existing.radiusMeters);
  const triggerRaw = firstDefined(body.locationTrigger, body.location_trigger, body.triggerType, body.geofenceTrigger, location.locationTrigger, location.triggerType, existing.locationTrigger);
  const dueRaw = firstDefined(body.dueAtUtc, body.due_at_utc, body.dueAt, body.datetime, body.dateTime, existing.dueAtUtc);

  const locationName = locationNameRaw ? String(locationNameRaw) : null;
  const latitude = latitudeRaw != null ? Number(latitudeRaw) : null;
  const longitude = longitudeRaw != null ? Number(longitudeRaw) : null;
  const radiusMeters = radiusRaw != null ? Number(radiusRaw) : (locationName ? 120 : null);

  return {
    noteId: Number(noteIdRaw || 0) || null,
    dueAtUtc: normalizeReminderDueAt(dueRaw),
    timezone: String(firstDefined(body.timezone, body.timeZone, existing.timezone, 'UTC') || 'UTC'),
    repeatRule: normalizeRepeatRule(repeatRuleRaw),
    status: firstDefined(body.status, existing.status, 'pending'),
    title: plainText(firstDefined(body.title, body.notificationTitle, existing.title) || '') || null,
    body: plainText(firstDefined(body.body, body.notificationBody, body.text, existing.body) || '') || null,
    imageUrl: String(firstDefined(body.imageUrl, body.image_url, existing.imageUrl) || '') || null,
    locationName,
    latitude,
    longitude,
    radiusMeters,
    locationTrigger: normalizeLocationTrigger(triggerRaw)
  };
}

function reminderResponse(reminder, notesById = new Map()) {
  const noteId = Number(reminder.noteId || 0) || null;
  const note = noteId ? notesById.get(`${Number(reminder.userId)}:${noteId}`) : null;
  const inaccessibleNote = !!noteId && !note;
  const explicitTitle = plainText(reminder.title || '');
  const explicitBody = plainText(reminder.body || '');
  const noteTitle = plainText(note?.noteTitle || '');
  const noteBody = note ? notePreviewText(note).slice(0, 500) : '';
  const useCurrentNoteContent = !!note && !note.locked;
  const latitude = reminder.latitude != null ? Number(reminder.latitude) : null;
  const longitude = reminder.longitude != null ? Number(reminder.longitude) : null;
  const radiusMeters = reminder.radiusMeters != null ? Number(reminder.radiusMeters) : null;
  const locationName = reminder.locationName || null;
  const locationTrigger = normalizeLocationTrigger(reminder.locationTrigger);
  return {
    ...reminder,
    id: Number(reminder.id),
    syncId: reminder.syncId || '',
    noteId,
    dueAtUtc: reminder.dueAtUtc || null,
    title: inaccessibleNote ? null : useCurrentNoteContent ? (noteTitle || null) : (explicitTitle || noteTitle || null),
    // A locked note's content must not reach the calendar feed, CalDAV, Google
    // Calendar or push: not the note body, and not a body copied into the reminder.
    body: inaccessibleNote || note?.locked ? null : useCurrentNoteContent ? (noteBody || null) : (explicitBody || noteBody || null),
    imageUrl: inaccessibleNote ? null : (reminder.imageUrl || null),
    locationName,
    latitude,
    longitude,
    radiusMeters,
    locationTrigger,
    location: locationName && latitude != null && longitude != null ? {
      displayName: locationName,
      name: locationName,
      latitude,
      longitude,
      radiusMeters: radiusMeters ?? 120,
      triggerType: locationTrigger,
      locationTrigger
    } : null,
    status: reminder.status || 'pending',
    deepLink: noteId && !inaccessibleNote ? `kept://note/${noteId}` : null,
    lwwPhysicalMs: Number(reminder.lwwPhysicalMs || 0),
    lwwLogical: Number(reminder.lwwLogical || 0),
    lwwDeviceId: reminder.lwwDeviceId || 'server',
    lwwOperationId: reminder.lwwOperationId || ''
  };
}

async function recordReminderSyncChange(reminder, operation = 'upsert') {
  if (!reminder?.syncId) return;
  const stamp = rowLwwStamp(reminder);
  const payload = operation === 'delete' ? null : await enrichReminderResponse(reminder);
  await appendSyncChange([reminder.userId], 'reminder', reminder.syncId, operation, payload, stamp);
}

function attachmentResponse(attachment) {
  return {
    id: Number(attachment.id),
    syncId: attachment.syncId || '',
    noteId: Number(attachment.noteId),
    originalName: attachment.originalName,
    fileSize: Number(attachment.fileSize || 0),
    mimeType: attachment.mimeType,
    uploadedAt: attachment.uploadedAt,
    lwwPhysicalMs: Number(attachment.lwwPhysicalMs || 0),
    lwwLogical: Number(attachment.lwwLogical || 0),
    lwwDeviceId: attachment.lwwDeviceId || 'server',
    lwwOperationId: attachment.lwwOperationId || ''
  };
}

async function recordAttachmentSyncChange(attachment, operation = 'upsert', recipients) {
  if (!attachment?.syncId) return;
  const userIds = recipients || await getNoteRecipientIds(attachment.noteId);
  await appendSyncChange(
    userIds,
    'attachment',
    attachment.syncId,
    operation,
    operation === 'delete' ? { syncId: attachment.syncId, noteId: attachment.noteId } : attachmentResponse(attachment),
    rowLwwStamp(attachment)
  );
}

async function recordDependentSyncDeletesForNote(noteId, recipients) {
  const reminders = await all('SELECT * FROM reminders WHERE noteId = ?', [noteId]);
  for (const reminder of reminders) {
    const stamp = serverLwwStamp();
    await recordReminderSyncChange({
      ...reminder,
      syncId: reminder.syncId || `reminder-${crypto.randomUUID()}`,
      lwwPhysicalMs: stamp.physicalMs,
      lwwLogical: stamp.logical,
      lwwDeviceId: stamp.deviceId,
      lwwOperationId: stamp.operationId
    }, 'delete');
  }
  const attachments = await all('SELECT * FROM note_attachments WHERE noteId = ?', [noteId]);
  for (const attachment of attachments) {
    const stamp = serverLwwStamp();
    await recordAttachmentSyncChange({
      ...attachment,
      syncId: attachment.syncId || `attachment-${crypto.randomUUID()}`,
      lwwPhysicalMs: stamp.physicalMs,
      lwwLogical: stamp.logical,
      lwwDeviceId: stamp.deviceId,
      lwwOperationId: stamp.operationId
    }, 'delete', recipients);
  }
}

async function enrichReminderResponses(reminders) {
  const notesById = await reminderNoteMap(reminders);
  return reminders.map(reminder => reminderResponse(reminder, notesById));
}

async function reminderIsVisibleToUser(reminder, userId = reminder?.userId) {
  if (!reminder || !userId) return false;
  if (!reminder.noteId) return true;
  const note = await getAccessibleNote(reminder.noteId, Number(userId));
  return !!note && !note.archived && !note.trashed;
}

async function enrichReminderResponse(reminder) {
  return (await enrichReminderResponses([reminder]))[0];
}

const visibleReminderJoin = 'LEFT JOIN notes reminder_notes ON reminder_notes.id = reminders.noteId';
const visibleReminderWhere = `(reminders.noteId IS NULL OR EXISTS (
  SELECT 1 FROM notes reminder_access_note
  WHERE reminder_access_note.id = reminders.noteId
    AND reminder_access_note.archived = 0 AND reminder_access_note.trashed = 0
    AND (reminder_access_note.ownerUserId = reminders.userId OR EXISTS (
      SELECT 1 FROM note_collaborators reminder_access
      WHERE reminder_access.noteId = reminders.noteId AND reminder_access.userId = reminders.userId
    ))
))`;

app.get('/api/reminders', requireAuth, asyncRoute(async (req, res) => {
  const reminders = await all(
    `SELECT reminders.* FROM reminders
     ${visibleReminderJoin}
     WHERE reminders.userId = ? AND ${visibleReminderWhere}
     ORDER BY reminders.dueAtUtc`,
    [req.user.id]
  );
  let visible = reminders;
  if (req.mcpToken) {
    const access = await Promise.all(reminders.map(async reminder => {
      if (!reminder.noteId) return true;
      const note = await getAccessibleNote(reminder.noteId, req.user.id);
      return !!note && await externalNoteAccessAllowed(req, note);
    }));
    visible = reminders.filter((_reminder, index) => access[index]);
  }
  res.json(await enrichReminderResponses(visible));
}));

// ─── ICS feed routes ───────────────────────────────────────────────────────

function publicApiUrl(req, path) {
  const baseUrl = stripTrailingSlashes(process.env.BASE_URL || `${req.protocol}://${req.get('host')}`);
  return `${baseUrl}/api/${path}`;
}

app.get('/api/reminders/ics-token', requireAuth, asyncRoute(async (req, res) => {
  const token = await getOrCreateIcsFeedToken(req.user.id);
  res.json({ token, url: publicApiUrl(req, `reminders/ics/${token}/kept-reminders.ics`) });
}));

app.post('/api/reminders/ics-token', requireAuth, asyncRoute(async (req, res) => {
  const token = randomHex(20);
  await run('UPDATE users SET icsFeedToken = ? WHERE id = ?', [token, req.user.id]);
  res.json({ token, url: publicApiUrl(req, `reminders/ics/${token}/kept-reminders.ics`) });
}));

// Shared handler for both ICS feed URL shapes. The "trailing filename"
// variant exists because Thunderbird (and a few other clients) names a
// subscribed calendar after the last URL path segment — putting the token
// at the end means users see the token as the default calendar name.
// Putting kept-reminders.ics at the end gives them a friendly default.
const handleIcsFeed = asyncRoute(async (req, res) => {
  const user = await get('SELECT id FROM users WHERE icsFeedToken = ?', [req.params.token]);
  if (!user) return res.status(404).type('text').send('Feed not found.');
  const reminders = await all(
    `SELECT reminders.* FROM reminders
     ${visibleReminderJoin}
     WHERE reminders.userId = ? AND ${visibleReminderWhere}
     ORDER BY reminders.dueAtUtc`,
    [user.id]
  );
  const enrichedReminders = await enrichReminderResponses(reminders);
  res.set({
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'attachment; filename="kept-reminders.ics"',
    'Cache-Control': 'no-cache, no-store'
  });
  res.send(buildIcsFeed(enrichedReminders));
});

// Friendly route: token in the middle, kept-reminders.ics at the end so
// calendar clients pick up a sensible default name from the URL path.
app.get('/api/reminders/ics/:token/kept-reminders.ics', handleIcsFeed);
// Legacy route kept so existing subscriptions don't break.
app.get('/api/reminders/ics/:token', handleIcsFeed);

app.post('/api/reminders/import', requireAuth, asyncRoute(async (req, res) => {
  const icsContent = String(req.body.icsContent || '');
  if (!icsContent) return res.status(400).json({ error: 'icsContent is required.' });
  const events = parseIcsContent(icsContent);
  const now = new Date().toISOString();
  let imported = 0;
  for (const event of events) {
    if (!event.dtstart) continue;
    try {
      const dueAt = parseIcalDate(event.dtstart);
      if (isNaN(dueAt.getTime())) continue;
      const dueAtUtc = dueAt.toISOString();
      const result = await run(
        `INSERT INTO reminders (noteId, userId, dueAtUtc, timezone, repeatRule, status, title, body,
           scheduleVersion, scheduleAnchorAtUtc, createdAt, updatedAt, syncId)
         VALUES (NULL, ?, ?, 'UTC', NULL, 'pending', ?, ?, 1, ?, ?, ?, ?)`,
        [req.user.id, dueAtUtc, plainText(event.summary) || null, plainText(event.description) || null,
          dueAtUtc, now, now, `reminder-${crypto.randomUUID()}`]
      );
      await recordReminderSyncChange(await get('SELECT * FROM reminders WHERE id = ?', [result.id]), 'upsert');
      imported++;
    } catch {}
  }
  res.json({ imported });
}));

app.get('/api/push/vapid-public-key', requireAuth, (_req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

app.post('/api/push/subscriptions', requireAuth, integrationLimiter, asyncRoute(async (req, res) => {
  const subscription = await integrationRequests.validatePushSubscription(req.body.subscription);

  const now = new Date().toISOString();
  await run(
    `INSERT INTO push_subscriptions (userId, endpoint, subscription, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET userId = excluded.userId, subscription = excluded.subscription, updatedAt = excluded.updatedAt`,
    [req.user.id, subscription.endpoint, JSON.stringify(subscription), now, now]
  );
  res.status(201).json({ ok: true });
}));

app.delete('/api/push/subscriptions', requireAuth, asyncRoute(async (req, res) => {
  const endpoint = String(req.body.endpoint || '');
  if (endpoint) {
    await run('DELETE FROM push_subscriptions WHERE userId = ? AND endpoint = ?', [req.user.id, endpoint]);
  }
  res.status(204).end();
}));

function locationSavedPlaceResponse(place) {
  return {
    id: Number(place.id),
    userId: Number(place.userId),
    name: String(place.name || ''),
    address: place.address || '',
    placeType: ['home', 'work', 'gym', 'other'].includes(place.placeType) ? place.placeType : 'other',
    latitude: Number(place.latitude),
    longitude: Number(place.longitude),
    radiusMeters: place.radiusMeters != null ? Number(place.radiusMeters) : 100,
    locationTrigger: place.locationTrigger === 'leave' ? 'leave' : 'arrive',
    mapPreviewUrl: place.mapPreviewUrl || null,
    createdAt: place.createdAt,
    updatedAt: place.updatedAt
  };
}

function parseLocationSavedPlacePayload(body, existing = {}) {
  const placeTypes = ['home', 'work', 'gym', 'other'];
  const triggers = ['arrive', 'leave'];
  const name = body.name !== undefined ? plainText(body.name).slice(0, 120) : existing.name;
  const address = body.address !== undefined ? plainText(body.address).slice(0, 240) : (existing.address || '');
  const placeType = placeTypes.includes(body.placeType) ? body.placeType : (existing.placeType || 'other');
  const latitude = body.latitude !== undefined ? Number(body.latitude) : Number(existing.latitude);
  const longitude = body.longitude !== undefined ? Number(body.longitude) : Number(existing.longitude);
  const radiusMeters = body.radiusMeters !== undefined ? Number(body.radiusMeters) : Number(existing.radiusMeters || 100);
  const locationTrigger = triggers.includes(body.locationTrigger) ? body.locationTrigger : (existing.locationTrigger || 'arrive');
  const mapPreviewUrl = body.mapPreviewUrl !== undefined ? (String(body.mapPreviewUrl || '') || null) : (existing.mapPreviewUrl || null);
  if (!name) return { error: 'name is required.' };
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return { error: 'latitude and longitude are required.' };
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0) return { error: 'radiusMeters must be positive.' };
  return { name, address, placeType, latitude, longitude, radiusMeters, locationTrigger, mapPreviewUrl };
}

app.get('/api/location-saved-places', requireAuth, asyncRoute(async (req, res) => {
  const places = await all(
    `SELECT * FROM location_saved_places WHERE userId = ? ORDER BY updatedAt DESC, id DESC`,
    [req.user.id]
  );
  res.json(places.map(locationSavedPlaceResponse));
}));

app.post('/api/location-saved-places', requireAuth, asyncRoute(async (req, res) => {
  const parsed = parseLocationSavedPlacePayload(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const now = new Date().toISOString();
  const result = await run(
    `INSERT INTO location_saved_places
       (userId, name, address, placeType, latitude, longitude, radiusMeters, locationTrigger, mapPreviewUrl, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [req.user.id, parsed.name, parsed.address, parsed.placeType, parsed.latitude, parsed.longitude, parsed.radiusMeters, parsed.locationTrigger, parsed.mapPreviewUrl, now, now]
  );
  const place = await get('SELECT * FROM location_saved_places WHERE id = ? AND userId = ?', [result.id, req.user.id]);
  await withDatabaseTransaction(() => workspaceSync.capture(req.user.id));
  res.status(201).json(locationSavedPlaceResponse(place));
}));

app.patch('/api/location-saved-places/:id', requireAuth, asyncRoute(async (req, res) => {
  const place = await get('SELECT * FROM location_saved_places WHERE id = ? AND userId = ?', [Number(req.params.id), req.user.id]);
  if (!place) return res.status(404).json({ error: 'Saved place not found.' });
  const parsed = parseLocationSavedPlacePayload(req.body || {}, place);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const now = new Date().toISOString();
  await run(
    `UPDATE location_saved_places
     SET name = ?, address = ?, placeType = ?, latitude = ?, longitude = ?, radiusMeters = ?, locationTrigger = ?, mapPreviewUrl = ?, updatedAt = ?
     WHERE id = ? AND userId = ?`,
    [parsed.name, parsed.address, parsed.placeType, parsed.latitude, parsed.longitude, parsed.radiusMeters, parsed.locationTrigger, parsed.mapPreviewUrl, now, place.id, req.user.id]
  );
  const updated = await get('SELECT * FROM location_saved_places WHERE id = ? AND userId = ?', [place.id, req.user.id]);
  await withDatabaseTransaction(() => workspaceSync.capture(req.user.id));
  res.json(locationSavedPlaceResponse(updated));
}));

app.delete('/api/location-saved-places/:id', requireAuth, asyncRoute(async (req, res) => {
  const place = await get('SELECT * FROM location_saved_places WHERE id = ? AND userId = ?', [Number(req.params.id), req.user.id]);
  if (!place) return res.status(404).json({ error: 'Saved place not found.' });
  await run('DELETE FROM location_saved_places WHERE id = ? AND userId = ?', [place.id, req.user.id]);
  await withDatabaseTransaction(() => workspaceSync.capture(req.user.id));
  res.status(204).end();
}));

app.post('/api/reminders', requireAuth, databaseRoute(async (req, res) => {
  const payload = normalizeReminderPayload(req.body || {});
  if (!payload.dueAtUtc && !payload.locationName) return res.status(400).json({ error: 'Either dueAtUtc or locationName is required.' });
  if (payload.dueAtUtc && !Number.isFinite(Date.parse(payload.dueAtUtc))) return res.status(400).json({ error: 'dueAtUtc must be a valid date.' });
  if (payload.locationName && (payload.latitude == null || payload.longitude == null)) {
    return res.status(400).json({ error: 'Location reminders require locationName, latitude, and longitude.' });
  }
  if (payload.radiusMeters != null && (!Number.isFinite(payload.radiusMeters) || payload.radiusMeters <= 0)) {
    return res.status(400).json({ error: 'radiusMeters must be positive.' });
  }
  const noteIdVal = payload.noteId;
  if (noteIdVal) {
    const note = await getAccessibleNote(noteIdVal, req.user.id);
    if (!note) return res.status(404).json({ error: 'Note not found.' });
    if (!await externalNoteAccessAllowed(req, note)) {
      return res.status(423).json({ error: 'Unlock the note before modifying its reminders through external access.' });
    }
  }
  const now = new Date().toISOString();
  const stamp = serverLwwStamp();
  const syncId = String(req.body.syncId || req.body.clientId || `reminder-${crypto.randomUUID()}`);

  const existing = noteIdVal ? await get('SELECT * FROM reminders WHERE noteId = ? AND userId = ?', [noteIdVal, req.user.id]) : null;
  const scheduleChanged = existing ? reminderScheduleDefinitionChanged(existing, payload) : false;
  const scheduleVersion = existing ? Number(existing.scheduleVersion || 1) + (scheduleChanged ? 1 : 0) : 1;
  const scheduleAnchorAtUtc = scheduleChanged ? payload.dueAtUtc : (existing?.scheduleAnchorAtUtc || existing?.dueAtUtc || payload.dueAtUtc);
  const reminder = await get(
    `INSERT INTO reminders (noteId, userId, dueAtUtc, timezone, repeatRule, status, title, body, imageUrl, locationName, latitude, longitude, radiusMeters, locationTrigger, scheduleVersion, scheduleAnchorAtUtc, createdAt, updatedAt, syncId, lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(userId, noteId) DO UPDATE SET
       userId = excluded.userId,
       syncId = COALESCE(reminders.syncId, excluded.syncId),
       dueAtUtc = excluded.dueAtUtc,
       timezone = excluded.timezone,
       repeatRule = excluded.repeatRule,
       status = 'pending',
       title = excluded.title,
       body = excluded.body,
       imageUrl = excluded.imageUrl,
       locationName = excluded.locationName,
       latitude = excluded.latitude,
       longitude = excluded.longitude,
       radiusMeters = excluded.radiusMeters,
       locationTrigger = excluded.locationTrigger,
       scheduleAnchorAtUtc = CASE
         WHEN reminders.dueAtUtc IS NOT excluded.dueAtUtc OR reminders.timezone IS NOT excluded.timezone OR reminders.repeatRule IS NOT excluded.repeatRule
         THEN excluded.scheduleAnchorAtUtc ELSE COALESCE(reminders.scheduleAnchorAtUtc, reminders.dueAtUtc) END,
       scheduleVersion = reminders.scheduleVersion + CASE
         WHEN reminders.dueAtUtc IS NOT excluded.dueAtUtc OR reminders.timezone IS NOT excluded.timezone OR reminders.repeatRule IS NOT excluded.repeatRule
         THEN 1 ELSE 0 END,
       updatedAt = excluded.updatedAt,
       lwwPhysicalMs = excluded.lwwPhysicalMs,
       lwwLogical = excluded.lwwLogical,
       lwwDeviceId = excluded.lwwDeviceId,
       lwwOperationId = excluded.lwwOperationId
     RETURNING *`,
    [
      noteIdVal,
      req.user.id,
      payload.dueAtUtc,
      payload.timezone,
      payload.repeatRule,
      payload.title,
      payload.body,
      payload.imageUrl,
      payload.locationName,
      payload.latitude,
      payload.longitude,
      payload.radiusMeters,
      payload.locationTrigger,
      scheduleVersion,
      scheduleAnchorAtUtc,
      now,
      now,
      syncId,
      stamp.physicalMs,
      stamp.logical,
      stamp.deviceId,
      stamp.operationId
    ]
  );
  await recordReminderSyncChange(reminder, 'upsert');
  const enrichedReminder = await enrichReminderResponse(reminder);
  const caldav = await get('SELECT * FROM caldav_settings WHERE userId = ? AND enabled = 1', [req.user.id]);
  if (caldav) pushReminderToCaldav(caldav, enrichedReminder).catch(err => console.error('CalDAV push failed:', err.message));
  gcalPushReminder(req.user.id, enrichedReminder).catch(err => console.error('GCal push failed:', err.message));
  res.status(existing ? 200 : 201).json(enrichedReminder);
}));

app.patch('/api/reminders/:id', requireAuth, databaseRoute(async (req, res) => {
  const reminder = await get('SELECT * FROM reminders WHERE id = ? AND userId = ?', [Number(req.params.id), req.user.id]);
  if (!reminder) return res.status(404).json({ error: 'Reminder not found.' });
  if (!(await reminderIsVisibleToUser(reminder, req.user.id))) return res.status(404).json({ error: 'Reminder not found.' });
  if (req.mcpToken && reminder.noteId) {
    const note = await getAccessibleNote(reminder.noteId, req.user.id);
    if (!note || !await externalNoteAccessAllowed(req, note)) {
      return res.status(423).json({ error: 'Unlock the note before modifying its reminders through external access.' });
    }
  }
  const now = new Date().toISOString();
  const stamp = serverLwwStamp();
  const validStatuses = ['pending','fired','dismissed','snoozed'];
  const payload = normalizeReminderPayload(req.body || {}, reminder);
  const status = validStatuses.includes(payload.status) ? payload.status : reminder.status;
  const dueAtUtc = payload.dueAtUtc;
  const timezone = payload.timezone || reminder.timezone || 'UTC';
  const locationName = payload.locationName;
  const latitude = payload.latitude;
  const longitude = payload.longitude;
  const radiusMeters = payload.radiusMeters;
  const locationTrigger = payload.locationTrigger;
  const repeatRule = payload.repeatRule;
  if (dueAtUtc && !Number.isFinite(Date.parse(dueAtUtc))) return res.status(400).json({ error: 'dueAtUtc must be a valid date.' });
  const scheduleChanged = reminderScheduleDefinitionChanged(reminder, { dueAtUtc, timezone, repeatRule });
  const scheduleVersion = Number(reminder.scheduleVersion || 1) + (scheduleChanged ? 1 : 0);
  const scheduleAnchorAtUtc = scheduleChanged ? dueAtUtc : (reminder.scheduleAnchorAtUtc || reminder.dueAtUtc || dueAtUtc);
  const repeat = status === 'fired' ? parseRepeatRule(repeatRule) : null;
  const rolledDueAtUtc = repeat ? nextRepeatDueAt(dueAtUtc, repeat, timezone, Date.now(), reminder.scheduleAnchorAtUtc || dueAtUtc) : null;
  const finalStatus = rolledDueAtUtc ? 'pending' : status;
  const finalDueAtUtc = rolledDueAtUtc || dueAtUtc;

  if (!finalDueAtUtc && !locationName) return res.status(400).json({ error: 'Either dueAtUtc or locationName is required.' });
  if (locationName && (latitude == null || longitude == null)) {
    return res.status(400).json({ error: 'Location reminders require locationName, latitude, and longitude.' });
  }
  if (radiusMeters != null && (!Number.isFinite(radiusMeters) || radiusMeters <= 0)) {
    return res.status(400).json({ error: 'radiusMeters must be positive.' });
  }

  const update = await run(
    `UPDATE reminders SET
       status = ?, dueAtUtc = ?, timezone = ?, repeatRule = ?, locationName = ?, latitude = ?, longitude = ?, radiusMeters = ?, locationTrigger = ?, updatedAt = ?,
       scheduleVersion = ?, scheduleAnchorAtUtc = ?,
       lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ?,
       syncId = CASE WHEN syncId IS NULL OR syncId = '' THEN ? ELSE syncId END
      WHERE id = ? AND scheduleVersion = ?`,
    [finalStatus, finalDueAtUtc, timezone, repeatRule, locationName, latitude, longitude, radiusMeters, locationTrigger, now,
      scheduleVersion, scheduleAnchorAtUtc, stamp.physicalMs, stamp.logical, stamp.deviceId, stamp.operationId,
      `reminder-${crypto.randomUUID()}`, reminder.id, Number(reminder.scheduleVersion || 1)]
  );
  if (!update.changes) return res.status(409).json({ error: 'Reminder schedule changed. Reload before editing.' });
  const updated = await get('SELECT * FROM reminders WHERE id = ?', [reminder.id]);
  await recordReminderSyncChange(updated, 'upsert');
  const enrichedUpdated = await enrichReminderResponse(updated);
  if ((rolledDueAtUtc || finalStatus === 'fired') && repeat?.moveToTopOnTrigger) await floatReminderNoteToTop(req.user.id, reminder.noteId);
  if (finalStatus === 'pending') {
    const caldav = await get('SELECT * FROM caldav_settings WHERE userId = ? AND enabled = 1', [req.user.id]);
    if (caldav) pushReminderToCaldav(caldav, enrichedUpdated).catch(err => console.error('CalDAV push failed:', err.message));
    gcalPushReminder(req.user.id, enrichedUpdated).catch(err => console.error('GCal push failed:', err.message));
  }
  res.json(enrichedUpdated);
}));

app.delete('/api/reminders/:id', requireAuth, databaseRoute(async (req, res) => {
  const reminder = await get('SELECT * FROM reminders WHERE id = ? AND userId = ?', [Number(req.params.id), req.user.id]);
  if (!reminder) return res.status(404).json({ error: 'Reminder not found.' });
  const stamp = serverLwwStamp();
  reminder.syncId = reminder.syncId || `reminder-${crypto.randomUUID()}`;
  reminder.lwwPhysicalMs = stamp.physicalMs;
  reminder.lwwLogical = stamp.logical;
  reminder.lwwDeviceId = stamp.deviceId;
  reminder.lwwOperationId = stamp.operationId;
  await run('DELETE FROM reminders WHERE id = ?', [reminder.id]);
  await recordReminderSyncChange(reminder, 'delete');
  const caldav = await get('SELECT * FROM caldav_settings WHERE userId = ? AND enabled = 1', [req.user.id]);
  if (caldav) deleteReminderFromCaldav(caldav, reminder.id).catch(err => console.error('CalDAV delete failed:', err.message));
  gcalDeleteReminder(req.user.id, reminder).catch(err => console.error('GCal delete failed:', err.message));
  res.status(204).end();
}));

// ─── CalDAV settings routes ────────────────────────────────────────────────

app.get('/api/caldav/settings', requireAuth, asyncRoute(async (req, res) => {
  const s = await get('SELECT * FROM caldav_settings WHERE userId = ?', [req.user.id]);
  if (!s) return res.json(null);
  res.json({ serverUrl: s.serverUrl, calendarUrl: s.calendarUrl, username: s.username, enabled: Boolean(s.enabled) });
}));

app.put('/api/caldav/settings', requireAuth, integrationLimiter, asyncRoute(async (req, res) => {
  const { serverUrl, username, password, enabled } = req.body;
  let { calendarUrl } = req.body;
  if (!calendarUrl || !username || !password) {
    return res.status(400).json({ error: 'calendarUrl, username, and password are required.' });
  }
  calendarUrl = await integrationRequests.validateCaldavUrl(calendarUrl, { resolveAddress: !!enabled });
  const now = new Date().toISOString();
  const existing = await get('SELECT userId FROM caldav_settings WHERE userId = ?', [req.user.id]);
  const isPlaceholder = password === '••••••••';
  if (existing) {
    if (isPlaceholder) {
      await run(`UPDATE caldav_settings SET serverUrl=?, calendarUrl=?, username=?, enabled=?, updatedAt=? WHERE userId=?`,
        [serverUrl || calendarUrl, calendarUrl, username, enabled ? 1 : 0, now, req.user.id]);
    } else {
      await run(`UPDATE caldav_settings SET serverUrl=?, calendarUrl=?, username=?, password=?, enabled=?, updatedAt=? WHERE userId=?`,
        [serverUrl || calendarUrl, calendarUrl, username, password, enabled ? 1 : 0, now, req.user.id]);
    }
  } else {
    await run(`INSERT INTO caldav_settings (userId, serverUrl, calendarUrl, username, password, enabled, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)`,
      [req.user.id, serverUrl || calendarUrl, calendarUrl, username, password, enabled ? 1 : 0, now, now]);
  }
  const s = await get('SELECT * FROM caldav_settings WHERE userId = ?', [req.user.id]);
  // Backfill: PUT every existing pending reminder to the CalDAV server. The
  // reminder id is the URL key, so re-pushing is idempotent (PUT overwrites).
  // Fire-and-forget so the settings save doesn't wait on N HTTP round-trips.
  if (s && s.enabled) {
    backfillCaldavReminders(s).catch(err =>
      console.error('CalDAV backfill failed:', err.message)
    );
  }
  res.json({ serverUrl: s.serverUrl, calendarUrl: s.calendarUrl, username: s.username, enabled: Boolean(s.enabled) });
}));

async function backfillCaldavReminders(settings) {
  const reminders = await all(
    `SELECT reminders.* FROM reminders
     ${visibleReminderJoin}
     WHERE reminders.userId = ?
     AND reminders.status = 'pending'
     AND ${visibleReminderWhere}
     ORDER BY reminders.dueAtUtc`,
    [settings.userId]
  );
  const enrichedReminders = await enrichReminderResponses(reminders);
  for (const reminder of enrichedReminders) {
    try {
      await pushReminderToCaldav(settings, reminder);
    } catch (err) {
      console.error(`CalDAV backfill failed for reminder ${reminder.id}:`, err.message);
    }
  }
}

app.delete('/api/caldav/settings', requireAuth, asyncRoute(async (req, res) => {
  await run('DELETE FROM caldav_settings WHERE userId = ?', [req.user.id]);
  res.status(204).end();
}));

app.post('/api/caldav/test', requireAuth, integrationLimiter, asyncRoute(async (req, res) => {
  const { calendarUrl, username, password } = req.body;
  if (!calendarUrl || !username || !password) {
    return res.status(400).json({ error: 'calendarUrl, username, and password are required.' });
  }
  try {
    const result = await testCaldavConnection({ calendarUrl, username, password });
    res.json({ ok: true, httpStatus: result.status });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
}));

// ─── Google Calendar routes ────────────────────────────────────────────────

app.get('/api/google-calendar/status', requireAuth, asyncRoute(async (req, res) => {
  const row = await get('SELECT clientId, accessToken, enabled FROM google_calendar_tokens WHERE userId = ?', [req.user.id]);
  res.json({
    hasCredentials: !!row,
    connected: !!(row?.accessToken),
    enabled: !!(row?.enabled),
    clientId: row?.clientId || null,
    redirectUrl: publicApiUrl(req, 'auth/google/callback')
  });
}));

app.put('/api/google-calendar/credentials', requireAuth, asyncRoute(async (req, res) => {
  const { clientId, clientSecret, enabled } = req.body;
  if (!clientId || !clientSecret) return res.status(400).json({ error: 'clientId and clientSecret are required.' });
  const now = new Date().toISOString();
  const existing = await get('SELECT userId, clientSecret FROM google_calendar_tokens WHERE userId = ?', [req.user.id]);
  const isPlaceholder = clientSecret === '••••••••';
  if (existing) {
    if (isPlaceholder) {
      await run('UPDATE google_calendar_tokens SET clientId = ?, enabled = ?, updatedAt = ? WHERE userId = ?',
        [clientId, enabled ? 1 : 0, now, req.user.id]);
    } else {
      await run('UPDATE google_calendar_tokens SET clientId = ?, clientSecret = ?, enabled = ?, updatedAt = ? WHERE userId = ?',
        [clientId, clientSecret, enabled ? 1 : 0, now, req.user.id]);
    }
  } else {
    if (isPlaceholder) return res.status(400).json({ error: 'Client secret is required.' });
    await run(
      'INSERT INTO google_calendar_tokens (userId, clientId, clientSecret, enabled, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
      [req.user.id, clientId, clientSecret, enabled ? 1 : 0, now, now]
    );
  }
  res.json({ ok: true });
}));

app.post('/api/auth/google/initiate', requireAuth, asyncRoute(async (req, res) => {
  const row = await get('SELECT clientId FROM google_calendar_tokens WHERE userId = ?', [req.user.id]);
  if (!row?.clientId) return res.status(400).json({ error: 'Google credentials not configured.' });
  const state = randomHex(16);
  oauthStates.set(state, { userId: req.user.id, createdAt: Date.now() });
  const redirectUri = publicApiUrl(req, 'auth/google/callback');
  const params = new URLSearchParams({
    client_id: row.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/calendar.events',
    access_type: 'offline',
    prompt: 'consent',
    state
  });
  res.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
}));

app.get('/api/auth/google/callback', asyncRoute(async (req, res) => {
  const { code, state, error } = req.query;
  if (error || !code || !state) {
    return res.redirect('/settings?google=error&message=' + encodeURIComponent(String(error || 'Authorization cancelled.')));
  }
  const stateData = oauthStates.get(String(state));
  if (!stateData) {
    return res.redirect('/settings?google=error&message=' + encodeURIComponent('Invalid or expired state. Please try again.'));
  }
  oauthStates.delete(String(state));
  const row = await get('SELECT * FROM google_calendar_tokens WHERE userId = ?', [stateData.userId]);
  if (!row) {
    return res.redirect('/settings?google=error&message=' + encodeURIComponent('Credentials not found. Please save them first.'));
  }
  const redirectUri = publicApiUrl(req, 'auth/google/callback');
  try {
    const tokens = await exchangeGoogleCode(row.clientId, row.clientSecret, String(code), redirectUri);
    const expiry = new Date(Date.now() + (tokens.expires_in || 3600) * 1000).toISOString();
    await run(
      'UPDATE google_calendar_tokens SET accessToken = ?, refreshToken = COALESCE(?, refreshToken), tokenExpiry = ?, enabled = 1, updatedAt = ? WHERE userId = ?',
      [tokens.access_token, tokens.refresh_token || null, expiry, new Date().toISOString(), stateData.userId]
    );
    // Backfill: push any existing pending reminders that haven't been synced
    // yet. Fire-and-forget so the OAuth redirect isn't held up by the
    // calendar API round-trips. gcalCreateAndStore writes the event ID back
    // onto each reminder so future updates/deletes find them.
    backfillGoogleCalendarReminders(stateData.userId).catch(err =>
      console.error('GCal backfill failed:', err.message)
    );
    res.redirect('/settings?google=connected');
  } catch (err) {
    res.redirect('/settings?google=error&message=' + encodeURIComponent(err.message));
  }
}));

async function backfillGoogleCalendarReminders(userId) {
  const token = await getValidGoogleToken(userId);
  if (!token) return;
  const reminders = await all(
    `SELECT reminders.* FROM reminders
     ${visibleReminderJoin}
     WHERE reminders.userId = ?
     AND reminders.status = 'pending'
     AND reminders.gcalEventId IS NULL
     AND ${visibleReminderWhere}
     ORDER BY reminders.dueAtUtc`,
    [userId]
  );
  const enrichedReminders = await enrichReminderResponses(reminders);
  for (const reminder of enrichedReminders) {
    try {
      await gcalCreateAndStore(userId, reminder, token);
    } catch (err) {
      console.error(`GCal backfill failed for reminder ${reminder.id}:`, err.message);
    }
  }
}

app.delete('/api/google-calendar/disconnect', requireAuth, asyncRoute(async (req, res) => {
  await run(
    'UPDATE google_calendar_tokens SET accessToken = NULL, refreshToken = NULL, tokenExpiry = NULL, updatedAt = ? WHERE userId = ?',
    [new Date().toISOString(), req.user.id]
  );
  res.status(204).end();
}));

app.delete('/api/google-calendar/credentials', requireAuth, asyncRoute(async (req, res) => {
  await run('DELETE FROM google_calendar_tokens WHERE userId = ?', [req.user.id]);
  res.status(204).end();
}));

// ─── Update check ───────────────────────────────────────────────────────────

const updateCheckCache = { latest: null, fetchedAt: 0, error: null, inFlight: null };
const UPDATE_CHECK_TTL_MS = 12 * 60 * 60 * 1000;

function compareVersion(a, b) {
  // Compare major.minor.patch, treating a missing patch as zero for older releases.
  // Strips leading "v" and any "-prerelease" suffix. Returns -1/0/1.
  const norm = v => String(v || '0.0').replace(/^v/i, '').split('-')[0];
  const pa = norm(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = norm(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0, db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function fetchLatestRelease() {
  return new Promise((resolve, reject) => {
    const req = https.get(GITHUB_RELEASES_URL, {
      headers: {
        'User-Agent': `Kept/${KEPT_VERSION}`,
        Accept: 'application/vnd.github+json'
      },
      timeout: 8000
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`GitHub returned ${res.statusCode}`));
        try {
          const body = JSON.parse(data);
          resolve({
            version: String(body.tag_name || body.name || '').replace(/^v/i, ''),
            url: body.html_url || `https://github.com/ericerkz/kept/releases`,
            notes: String(body.body || '').slice(0, 5000),
            publishedAt: body.published_at || null
          });
        } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    req.on('error', reject);
  });
}

async function getLatestRelease() {
  const now = Date.now();
  if (updateCheckCache.latest && now - updateCheckCache.fetchedAt < UPDATE_CHECK_TTL_MS) {
    return updateCheckCache.latest;
  }
  if (updateCheckCache.inFlight) return updateCheckCache.inFlight;
  updateCheckCache.inFlight = fetchLatestRelease()
    .then(latest => {
      updateCheckCache.latest = latest;
      updateCheckCache.fetchedAt = Date.now();
      updateCheckCache.error = null;
      return latest;
    })
    .catch(e => {
      updateCheckCache.error = e.message;
      return updateCheckCache.latest;
    })
    .finally(() => {
      updateCheckCache.inFlight = null;
    });
  return updateCheckCache.inFlight;
}

function getCachedLatestRelease() {
  const now = Date.now();
  if (updateCheckCache.latest && now - updateCheckCache.fetchedAt < UPDATE_CHECK_TTL_MS) {
    return updateCheckCache.latest;
  }
  return updateCheckCache.latest;
}

function refreshLatestReleaseInBackground() {
  const now = Date.now();
  if (updateCheckCache.inFlight) return;
  if (updateCheckCache.latest && now - updateCheckCache.fetchedAt < UPDATE_CHECK_TTL_MS) return;
  getLatestRelease().catch(() => undefined);
}

// Fire a check at startup so the first admin who logs in sees it without delay.
setTimeout(() => refreshLatestReleaseInBackground(), 5000).unref?.();

// ─── Link preview ────────────────────────────────────────────────────────────

const linkPreviewCache = new Map(); // url -> { data, fetchedAt }

function normalizeIpAddress(address) {
  if (!address) return '';
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return mapped ? mapped[1] : address;
}

function ipToLong(ip) {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) + Number(octet)) >>> 0, 0) >>> 0;
}

function inCidrV4(ip, cidrBase, prefix) {
  const ipNum = ipToLong(ip);
  const baseNum = ipToLong(cidrBase);
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return (ipNum & mask) === (baseNum & mask);
}

function isPrivateOrLocalAddress(address) {
  const normalized = normalizeIpAddress(address);
  const family = net.isIP(normalized);
  if (!family) return true;
  if (family === 4) {
    return (
      inCidrV4(normalized, '0.0.0.0', 8) ||
      inCidrV4(normalized, '10.0.0.0', 8) ||
      inCidrV4(normalized, '100.64.0.0', 10) ||
      inCidrV4(normalized, '127.0.0.0', 8) ||
      inCidrV4(normalized, '169.254.0.0', 16) ||
      inCidrV4(normalized, '172.16.0.0', 12) ||
      inCidrV4(normalized, '192.0.0.0', 24) ||
      inCidrV4(normalized, '192.0.2.0', 24) ||
      inCidrV4(normalized, '192.168.0.0', 16) ||
      inCidrV4(normalized, '198.18.0.0', 15) ||
      inCidrV4(normalized, '198.51.100.0', 24) ||
      inCidrV4(normalized, '203.0.113.0', 24) ||
      inCidrV4(normalized, '224.0.0.0', 4) ||
      inCidrV4(normalized, '240.0.0.0', 4)
    );
  }
  const value = normalized.toLowerCase();
  return (
    value === '::' ||
    value === '::1' ||
    value.startsWith('fc') ||
    value.startsWith('fd') ||
    value.startsWith('fe80:') ||
    value.startsWith('fec0:') ||
    value.startsWith('ff')
  );
}

async function resolvePublicIp(hostname) {
  const lookups = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (!lookups.length) throw new Error('Host resolution failed');
  const sortedLookups = [
    ...lookups.filter(result => result.family === 4),
    ...lookups.filter(result => result.family !== 4)
  ];
  for (const result of sortedLookups) {
    if (!isPrivateOrLocalAddress(result.address)) return result;
  }
  throw new Error('Private network targets are blocked');
}

async function publicRequestOptions(targetUrl, baseOptions = {}) {
  const parsed = new URL(targetUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported protocol');
  const resolved = await resolvePublicIp(parsed.hostname);
  return {
    ...baseOptions,
    lookup: (_hostname, options, callback) => {
      const done = typeof options === 'function' ? options : callback;
      const lookupOptions = typeof options === 'function' ? {} : (options || {});
      if (lookupOptions.all) {
        done(null, [{ address: resolved.address, family: resolved.family }]);
        return;
      }
      done(null, resolved.address, resolved.family);
    }
  };
}

function fetchHtml(url, maxRedirects = 4) {
  return new Promise((resolve, reject) => {
    async function doFetch(currentUrl, hopsLeft) {
      let parsed;
      try { parsed = new URL(currentUrl); } catch (e) { return reject(e); }
      if (!['http:', 'https:'].includes(parsed.protocol)) return reject(new Error('Unsupported protocol'));
      let requestOptions;
      try {
        requestOptions = await publicRequestOptions(currentUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9'
          },
          timeout: 8000
        });
      } catch (e) { return reject(e); }
      const mod = parsed.protocol === 'https:' ? require('https') : require('http');
      const req = mod.get(currentUrl, requestOptions, res => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hopsLeft > 0) {
          res.resume();
          const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, currentUrl).href;
          return doFetch(next, hopsLeft - 1);
        }
        let data = '';
        res.on('data', chunk => { data += chunk; if (data.length > 500000) { req.destroy(); resolve(data); } });
        res.on('end', () => resolve(data));
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
      req.on('error', reject);
    }
    doFetch(url, maxRedirects);
  });
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseAttributes(tag) {
  const attrs = {};
  tag.replace(/([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g, (_m, key, dq, sq, bare) => {
    attrs[key.toLowerCase()] = decodeHtml(dq ?? sq ?? bare ?? '').trim();
    return '';
  });
  return attrs;
}

function absolutizeUrl(value, baseUrl) {
  if (!value) return null;
  const cleaned = decodeHtml(value).trim();
  if (!cleaned || /^data:|^javascript:/i.test(cleaned)) return null;
  try { return new URL(cleaned, baseUrl).href; } catch { return null; }
}

function bestSrcsetUrl(value) {
  let best = null;
  for (const candidate of String(value || '').split(',')) {
    const parts = candidate.trim().split(/\s+/);
    const url = parts[0] || '';
    const descriptor = parts[1] || '';
    let score = 1;
    if (descriptor.endsWith('w')) score = Number.parseInt(descriptor, 10) || 1;
    else if (descriptor.endsWith('x')) score = (Number.parseFloat(descriptor) || 1) * 1000;
    if (url && (!best || score > best.score)) best = { url, score };
  }
  return best?.url || '';
}

function collectJsonLdImages(html, baseUrl) {
  const images = [];
  for (const match of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(decodeHtml(match[1]));
      const stack = Array.isArray(data) ? [...data] : [data];
      while (stack.length) {
        const item = stack.pop();
        if (!item || typeof item !== 'object') continue;
        const image = item.image;
        if (typeof image === 'string') images.push(image);
        else if (Array.isArray(image)) images.push(...image.filter(x => typeof x === 'string'));
        else if (image && typeof image === 'object' && typeof image.url === 'string') images.push(image.url);
        for (const value of Object.values(item)) {
          if (value && typeof value === 'object') stack.push(value);
        }
      }
    } catch {}
  }
  return images.map(image => absolutizeUrl(image, baseUrl)).filter(Boolean);
}

function collectDynamicImageUrls(value, baseUrl) {
  const images = [];
  try {
    const data = JSON.parse(decodeHtml(value));
    if (data && typeof data === 'object') {
      for (const [url, dimensions] of Object.entries(data)) {
        images.push({
          url: absolutizeUrl(url, baseUrl),
          width: Array.isArray(dimensions) ? Number(dimensions[0]) || 0 : 0,
          height: Array.isArray(dimensions) ? Number(dimensions[1]) || 0 : 0
        });
      }
    }
  } catch {}
  return images.filter(image => image.url);
}

function previewImageScore(candidate) {
  const url = String(candidate.url || '');
  const lower = url.toLowerCase();
  let score = candidate.priority || 0;
  const width = Number(candidate.width || 0);
  const height = Number(candidate.height || 0);
  const area = width * height;

  if (area >= 120000) score += 220;
  else if (area >= 40000) score += 140;
  else if (width && height && area < 10000) score -= 500;
  else if (!width && !height) score -= 20;

  if (/\.(?:jpe?g|png|webp|avif)(?:[?#]|$)/.test(lower)) score += 80;
  if (/\/(?:image|images|media|photo|photos|product|products|assets)\//.test(lower)) score += 50;
  if (/(?:og|twitter|social|share|card)[-_./]?image/.test(lower)) score += 80;
  if (/m\.media-amazon\.com|ssl-images-amazon\.com|images-na\.ssl-images-amazon\.com/.test(lower)) score += 140;
  if (/favicon|apple-touch-icon|\/icon[-_.]?|\.ico(?:[?#]|$)/.test(lower)) score -= 700;
  if (/sprite|spacer|blank|transparent|pixel|tracking|loader|placeholder/.test(lower)) score -= 600;
  if (/logo|brand/.test(lower)) score -= 160;
  if (/\/(?:16|24|32|48|64)x(?:16|24|32|48|64)\//.test(lower) || /(?:^|[-_])(?:16|24|32|48|64)(?:[-_.x])/.test(lower)) score -= 350;
  if (/\.svg(?:[?#]|$)/.test(lower)) score -= 120;
  return score;
}

function bestPreviewImage(candidates, baseUrl) {
  const seen = new Set();
  const normalized = [];
  for (const candidate of candidates) {
    const url = absolutizeUrl(candidate.url || candidate, baseUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    normalized.push({ ...candidate, url });
  }
  normalized.sort((a, b) => previewImageScore(b) - previewImageScore(a));
  return normalized[0]?.url || null;
}

function previewScreenshotUrl(baseUrl) {
  if (process.env.KEPT_LINK_PREVIEW_SCREENSHOTS === '0') return null;
  try {
    const target = new URL(baseUrl);
    if (!['http:', 'https:'].includes(target.protocol)) return null;
    target.hash = '';
    return `https://image.thum.io/get/width/640/crop/360/noanimate/${target.href}`;
  } catch {
    return null;
  }
}

function parseOgMeta(html, baseUrl) {
  const meta = new Map();
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    const key = (attrs.property || attrs.name || '').toLowerCase();
    if (key && attrs.content && !meta.has(key)) meta.set(key, attrs.content);
  }
  const getMeta = (...names) => {
    for (const name of names) {
      const value = meta.get(name.toLowerCase());
      if (value) return value;
    }
    return null;
  };
  const titleMatch = html.match(/<title[^>]*>([^<]{1,200})<\/title>/i);

  const imageCandidates = [];
  const addCandidate = (url, priority, dimensions = {}) => {
    if (url) imageCandidates.push({ url, priority, ...dimensions });
  };

  addCandidate(
    getMeta('og:image:secure_url', 'og:image:url', 'og:image'),
    1100,
    { width: Number(getMeta('og:image:width')) || 0, height: Number(getMeta('og:image:height')) || 0 }
  );
  addCandidate(
    getMeta('twitter:image:src', 'twitter:image'),
    1050,
    { width: Number(getMeta('twitter:image:width')) || 0, height: Number(getMeta('twitter:image:height')) || 0 }
  );
  for (const image of collectJsonLdImages(html, baseUrl)) addCandidate(image, 900);

  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    const rel = (attrs.rel || '').toLowerCase();
    if (rel.includes('image_src')) addCandidate(attrs.href, 850);
    else if (rel.includes('apple-touch-icon')) addCandidate(attrs.href, 180);
    else if (rel.includes('icon')) addCandidate(attrs.href, 80);
  }
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    const width = Number(attrs.width || attrs['data-width']) || 0;
    const height = Number(attrs.height || attrs['data-height']) || 0;
    const dimensions = { width, height };
    addCandidate(attrs['data-old-hires'], 760, dimensions);
    addCandidate(attrs['data-a-hires'], 760, dimensions);
    addCandidate(attrs['data-large-image'], 740, dimensions);
    addCandidate(bestSrcsetUrl(attrs.srcset || attrs['data-srcset']), 680, dimensions);
    addCandidate(attrs.src || attrs['data-src'] || attrs['data-original'] || attrs['data-lazy-src'], 620, dimensions);
    for (const image of collectDynamicImageUrls(attrs['data-a-dynamic-image'], baseUrl)) {
      addCandidate(image.url, 820, { width: image.width, height: image.height });
    }
  }

  // Deep Scan for absolute URLs ending in image extensions
  const deepScanRegex = /https?:\/\/[^"'\s]+\.(?:jpg|jpeg|png|webp|avif|svg)(?:\?[^"'\s]*)?/gi;
  const deepMatches = html.match(deepScanRegex);
  if (deepMatches) {
    for (const image of deepMatches) addCandidate(image, 520);
  }

  let bestImage = bestPreviewImage(imageCandidates, baseUrl);

  // Screenshot fallback handles sites that block server-side HTML fetches or
  // do not publish useful OpenGraph imagery. Set
  // KEPT_LINK_PREVIEW_SCREENSHOTS=0 to avoid using the third-party service.
  if (!bestImage) {
    bestImage = previewScreenshotUrl(baseUrl);
  }

  // Final fallback: High-res Google Favicon
  if (!bestImage) {
    try {
      const domain = new URL(baseUrl).hostname;
      bestImage = `https://www.google.com/s2/favicons?domain=${domain}&sz=256`;
    } catch {}
  }

  return {
    title: getMeta('og:title', 'twitter:title') || (titleMatch ? decodeHtml(titleMatch[1]).trim() : null),
    description: getMeta('og:description') || getMeta('description') || null,
    image: bestImage || null,
  };
}

app.get('/api/link-preview', requireAuth, previewLimiter, asyncRoute(async (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'url is required' });
  let parsed;
  try {
    parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol');
  } catch { return res.status(400).json({ error: 'Invalid URL' }); }

  const cached = linkPreviewCache.get(url);
  if (cached && cached.fetchedAt > Date.now() - 3600000) return res.json(cached.data);

  try {
    const html = await fetchHtml(url);
    const meta = parseOgMeta(html, url);
    const domain = parsed.hostname.replace(/^www\./, '');
    const data = { title: meta.title || domain, description: meta.description, image: meta.image, url, domain };
    linkPreviewCache.set(url, { data, fetchedAt: Date.now() });
    res.json(data);
  } catch (err) {
    const domain = parsed.hostname.replace(/^www\./, '');
    const fallback = {
      title: domain,
      description: null,
      image: `https://www.google.com/s2/favicons?domain=${domain}&sz=128`,
      url,
      domain
    };
    res.json(fallback);
  }
}));

mountImageProxyRoutes(app, { requireAuthOrQueryToken: requireAuth, asyncRoute, publicRequestOptions, absolutizeUrl, previewLimiter });

// ─── Google Takeout import ───────────────────────────────────────────────────

const KEEP_COLOR_MAP = {
  DEFAULT: '', WHITE: '', GRAY: '',
  RED: '#f8c7c0', ORANGE: '#fddcbb', YELLOW: '#fff8b8',
  GREEN: '#ccff90', TEAL: '#e6f4d7', BLUE: '#d2e3fc',
  CERULEAN: '#cbf0f8', PURPLE: '#d7aefb', PINK: '#fdcfe8',
  BROWN: '#fddcbb',
};

function parseByteSize(value, fallbackBytes) {
  if (value === undefined || value === null || value === '') return fallbackBytes;
  const raw = String(value).trim();
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/i);
  if (!match) return fallbackBytes;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return fallbackBytes;
  const unit = String(match[2] || 'b').toLowerCase();
  const multiplier = unit === 'gb' || unit === 'gib'
    ? 1024 ** 3
    : unit === 'mb' || unit === 'mib'
      ? 1024 ** 2
      : unit === 'kb' || unit === 'kib'
        ? 1024
        : 1;
  return Math.floor(amount * multiplier);
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes) || 0;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value >= 10 || unitIndex === 0 ? Math.round(value) : value.toFixed(1)} ${units[unitIndex]}`;
}

const TAKEOUT_UPLOAD_MAX_BYTES = parseByteSize(
  process.env.KEPT_TAKEOUT_UPLOAD_MAX || process.env.KEPT_TAKEOUT_UPLOAD_MAX_BYTES,
  5 * 1024 * 1024 * 1024
);

const uploadZip = multer({
  storage: storageQuota.diskStorage({
    destination: (_req, _file, cb) => cb(null, takeoutTmpDir),
    filename: (_req, file, cb) => {
      const originalExt = path.extname(file.originalname || '').toLowerCase() || '.zip';
      cb(null, `takeout-${Date.now()}-${randomHex(12)}${originalExt}`);
    }
  }),
  limits: { ...MULTIPART_FIELD_LIMITS, fileSize: TAKEOUT_UPLOAD_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype === 'application/zip'
      || file.mimetype === 'application/x-zip-compressed'
      || file.originalname?.toLowerCase().endsWith('.zip');
    ok ? cb(null, true) : cb(new Error('Only ZIP files are supported.'));
  }
});

function googleTakeoutUpload(req, res, next) {
  const startedAt = Date.now();
  const receivedAtStart = Number(req.socket?.bytesRead) || 0;
  uploadZip.single('takeout')(req, res, (error) => {
    if (!error) return next();
    if (req.file?.path) storageQuota.remove(req.file.path).catch(() => {});
    if (error.message === 'Request aborted') {
      // The connection closed mid-upload: the browser gave up, a proxy or the
      // network cut it off, or it hit an upload limit (request-deadlines.js).
      // One line that says so is more useful than multer's stack trace.
      const received = Math.max(0, (Number(req.socket?.bytesRead) || 0) - receivedAtStart);
      const declared = Number(req.headers['content-length']) || 0;
      const minutes = ((Date.now() - startedAt) / 60000).toFixed(1);
      const { uploadMs, stallMs } = requestDeadlines.limits;
      const why = req.bodyDeadline === 'stalled' ? `Nothing arrived for ${stallMs / 60000} min, so Kept closed the connection.`
        : req.bodyDeadline === 'upload' ? `It reached Kept's ${uploadMs / 60000}-minute upload limit.`
        : 'The connection was closed before the ZIP finished uploading (by the browser, a proxy or the network).';
      console.warn(`[Takeout import] Upload interrupted after ${minutes} min, ${formatBytes(received)}`
        + `${declared ? ` of ${formatBytes(declared)}` : ''} received. ${why}`);
      if (!res.headersSent && !res.destroyed) res.status(408).json({ error: 'The Takeout upload was interrupted before it finished.' });
      return;
    }
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: `Google Takeout ZIP is too large for this Kept server. The current Takeout upload limit is ${formatBytes(TAKEOUT_UPLOAD_MAX_BYTES)}. If this failed below that size, your proxy/CDN may be rejecting the upload before Kept receives it. Try importing over a direct LAN/SSH connection or raise your proxy upload limit.`
      });
    }
    if (error.message === 'Only ZIP files are supported.') {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  });
}

async function cleanupStaleTakeoutUploads(maxAgeMs = 24 * 60 * 60 * 1000) {
  try {
    const files = await fs.promises.readdir(takeoutTmpDir);
    const cutoff = Date.now() - maxAgeMs;
    await Promise.all(files.map(async (file) => {
      const filePath = path.join(takeoutTmpDir, file);
      const stat = await fs.promises.stat(filePath).catch(() => null);
      if (stat?.isFile() && stat.mtimeMs < cutoff) {
        await storageQuota.remove(filePath).catch(() => {});
      }
    }));
  } catch (error) {
    console.warn('Takeout temp cleanup failed:', error.message);
  }
}

function keepListText(item) {
  return String(item?.text ?? item?.title ?? item?.data ?? item?.name ?? '');
}

// Keep in sync with MAX_INDENT_LEVEL in src/app/utils/checkbox-indent.ts.
const MAX_CHECKBOX_INDENT_LEVEL = 3;

function keepListIndentFromValue(value) {
  if (value === true) return 1;
  const numeric = Math.floor(Number(value));
  if (!Number.isFinite(numeric) || numeric < 1) return 0;
  return Math.min(numeric, MAX_CHECKBOX_INDENT_LEVEL);
}

function keepListIndentLevel(item, fallbackLevel = 0) {
  const explicitKeys = [
    'indentLevel',
    'indentationLevel',
    'indent',
    'level',
    'depth',
    'nestingLevel',
    'childLevel'
  ];
  for (const key of explicitKeys) {
    if (item && item[key] !== undefined && item[key] !== null) {
      return keepListIndentFromValue(item[key]);
    }
  }

  const nestedLevel = Math.max(keepListIndentFromValue(fallbackLevel), 1);

  const parentKeys = ['parentId', 'parentItemId', 'parentListItemId', 'superListItemId', 'parent'];
  if (parentKeys.some(key => item && item[key] !== undefined && item[key] !== null && item[key] !== '')) return nestedLevel;

  const text = keepListText(item);
  if (/^(?:\t| {2,}|\u00a0{2,})/.test(text)) return nestedLevel;

  return keepListIndentFromValue(fallbackLevel);
}

function keepListChildren(item) {
  for (const key of ['children', 'childItems', 'subitems', 'subItems', 'items', 'listContent']) {
    if (Array.isArray(item?.[key]) && item[key].length) return item[key];
  }
  return [];
}

function importedKeepChecklistItems(listContent, fallbackLevel = 0, state = { nextId: 0 }) {
  const checkBoxes = [];
  if (!Array.isArray(listContent)) return checkBoxes;

  for (const item of listContent) {
    const rawText = keepListText(item);
    const indentLevel = keepListIndentLevel(item, fallbackLevel);
    checkBoxes.push({
      id: state.nextId++,
      data: escapeHtml(rawText.replace(/^(?:\t| {2,}|\u00a0{2,})/, '')),
      done: !!(item?.isChecked ?? item?.checked ?? item?.done),
      indentLevel
    });

    const children = keepListChildren(item);
    if (children.length) {
      checkBoxes.push(...importedKeepChecklistItems(children, indentLevel + 1, state));
    }
  }

  return checkBoxes;
}

let takeoutImportInProgress = false;
app.post('/api/import/google-takeout', requireAuth, importLimiter, allowLargeUpload, googleTakeoutUpload, asyncRoute(async (req, res) => {
  const tempPath = req.file?.path;
  const importedFiles = [];
  let committed = false;
  let ownsImport = false;
  let archive;
  try {
    if (!req.file || !tempPath) return res.status(400).json({ error: 'No file uploaded.' });
    if (takeoutImportInProgress) return res.status(409).json({ error: 'Another Takeout import is already in progress. Please try again when it finishes.' });
    takeoutImportInProgress = true;
    ownsImport = true;

    let entries;
    try {
      archive = await readTakeoutZip(tempPath);
      entries = archive.entries;
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const attachmentsByName = {};
    for (const e of entries) {
      if (!e.isDirectory) attachmentsByName[path.basename(e.entryName)] = e;
    }

    const jsonEntries = await findKeepJsonEntries(entries);
    if (!jsonEntries.length) {
      return res.status(400).json({ error: 'No Google Keep notes found in this ZIP. Upload the full Takeout ZIP that contains the Keep notes folder (Takeout/Keep, or its name in your account language, such as Takeout/Google Notizen). If your ZIP is large and this appears incorrectly, try importing over a direct LAN/SSH connection because some proxies/CDNs reject large uploads before Kept can inspect them.' });
    }

    // Estimate the import's footprint from the ZIP's own uncompressed-size
    // metadata so a storage-quota rejection happens before extraction, not
    // after attachments have already been written to disk.
    const estimatedImportBytes = entries.reduce((sum, e) => sum + (e.isDirectory ? 0 : e.size), 0);
    await assertWithinStorageQuota(estimatedImportBytes);

    let imported = 0, skipped = 0, errors = 0, pinnedCount = 0, deduped = 0;
    const now = new Date().toISOString();
    const fieldPresence = { isPinned: 0, pinned: 0, isArchived: 0, archived: 0 };

    // Build a fingerprint set of existing notes for this user so re-running
    // the takeout import doesn't silently double everything. Fingerprint =
    // createdAt + first 200 chars of title + body, which Google's exports
    // keep stable across re-exports.
    const existingFingerprints = new Set();
    const existingRows = await all('SELECT noteTitle, noteBody, createdAt FROM notes WHERE ownerUserId = ?', [req.user.id]);
    for (const row of existingRows) {
      const fp = `${row.createdAt}|${(row.noteTitle || '').slice(0, 200)}|${(row.noteBody || '').slice(0, 200)}`;
      existingFingerprints.add(fp);
    }

    try {
      await withDatabaseTransaction(async () => {
        for (const entry of jsonEntries) {
          try {
            let note;
            try { note = JSON.parse((await entry.getData()).toString('utf8')); }
            catch (e) {
              if (e?.code === 'TAKEOUT_LIMIT' || e && /zip bomb|too many entries|too large|unsafe entry/i.test(e.message)) throw e;
              errors++; continue;
            }

            if (note.isTrashed) { skipped++; continue; }

            const bgColor = KEEP_COLOR_MAP[note.color] ?? '';

            let noteBody = '';
            if (note.textContent) {
              noteBody = note.textContent
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                .replace(/\n/g, '<br>');
            }
            if (note.annotations?.length) {
              const links = note.annotations
                .filter(a => a.url)
                .map(a => `<a href="${escapeHtml(safeUrl(a.url))}" target="_blank" rel="noopener">${escapeHtml(a.title || a.url)}</a>`)
                .join('<br>');
              if (links) noteBody = noteBody ? `${noteBody}<br>${links}` : links;
            }

            noteBody = sanitizeNoteHtml(noteBody);
            let isCbox = 0, checkBoxes = [];
            if (note.listContent?.length) {
              isCbox = 1;
              checkBoxes = importedKeepChecklistItems(note.listContent);
            }

            const images = [];
            for (const att of (note.attachments || [])) {
              const attMimeType = String(att.mimetype || '').toLowerCase();
              if (!SAFE_IMAGE_TYPES.has(attMimeType)) continue;
              const basename = path.basename(att.filePath || '');
              const attEntry = attachmentsByName[basename];
              if (!attEntry) continue;
              try {
                const ext = SAFE_IMAGE_TYPES.get(attMimeType);
                const filename = `${Date.now()}-${randomHex(12)}${ext}`;
                const data = await attEntry.getData();
                const destination = path.join(uploadDir, filename);
                storageQuota.resize(destination, data.length);
                importedFiles.push(destination);
                fs.writeFileSync(destination, data);
                images.push({ id: `img-${Date.now()}`, dataUrl: `${PRIVATE_IMAGE_PREFIX}${filename}`, name: basename, placement: 'top' });
              } catch (e) {
                if (e?.code === 'TAKEOUT_LIMIT' || e && /zip bomb|too many entries|too large|unsafe entry/i.test(e.message)) throw e;
                /* skip image */
              }
            }

            const labels = [];
            const seenLabels = new Set();
            for (const rawLabel of (note.labels || [])) {
              const labelName = String(rawLabel?.name || '').trim();
              if (!labelName) continue;
              const labelKey = labelName.toLowerCase();
              if (seenLabels.has(labelKey)) continue;
              seenLabels.add(labelKey);
              const label = await findOrCreateLabelForUser(req.user.id, labelName);
              labels.push({ id: label.id, name: label.name, added: true });
            }
            const createdAt = note.createdTimestampUsec ? new Date(note.createdTimestampUsec / 1000).toISOString() : now;
            const updatedAt = note.userEditedTimestampUsec ? new Date(note.userEditedTimestampUsec / 1000).toISOString() : now;

            // Skip notes that look like a re-import of something already present.
            const noteTitle = escapeHtml(plainText(note.title || ''));
            const fingerprint = `${createdAt}|${noteTitle.slice(0, 200)}|${noteBody.slice(0, 200)}`;
            if (existingFingerprints.has(fingerprint)) { deduped++; continue; }
            existingFingerprints.add(fingerprint);

            // Google Keep Takeout uses `isPinned`; older or third-party exports
            // sometimes use `pinned`. Accept either to avoid silently dropping pins.
            if ('isPinned' in note) fieldPresence.isPinned++;
            if ('pinned' in note) fieldPresence.pinned++;
            if ('isArchived' in note) fieldPresence.isArchived++;
            if ('archived' in note) fieldPresence.archived++;
            const pinnedFlag = (note.isPinned || note.pinned) ? 1 : 0;
            const archivedFlag = (note.isArchived || note.archived) ? 1 : 0;
            if (pinnedFlag) pinnedCount++;
            // Keep imported notes in their original Keep recency order instead of
            // treating the import itself as the note date.
            const importSortOrder = new Date(updatedAt || createdAt || now).getTime() || Date.now();
            const lww = serverLwwStamp();
            const insertResult = await run(
              `INSERT INTO notes (ownerUserId, syncId, noteTitle, noteBody, pinned, bgColor, bgImage, checkBoxes, images, isCbox, labels, binder, extraFields, archived, trashed, sortOrder, createdAt, updatedAt, lastEditorUserId, lwwPhysicalMs, lwwLogical, lwwDeviceId, lwwOperationId)
               VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, '', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [req.user.id, `note-${crypto.randomUUID()}`, noteTitle, noteBody, pinnedFlag, bgColor,
                JSON.stringify(checkBoxes), JSON.stringify(images), isCbox, JSON.stringify(labels),
                JSON.stringify(noteExtraFields(note)), archivedFlag, importSortOrder, createdAt, updatedAt, req.user.id,
               lww.physicalMs, lww.logical, lww.deviceId, lww.operationId]
            );
            // The /api/notes endpoint resolves `pinned` from the per-user
            // `user_pins` table, not the legacy `notes.pinned` column. Without
            // this insert, takeout-imported pinned notes would never appear
            // pinned in the UI.
            if (pinnedFlag) {
              await run('INSERT OR IGNORE INTO user_pins (userId, noteId) VALUES (?, ?)', [req.user.id, insertResult.id]);
            }
            await syncNoteImagesForNote(insertResult.id, req.user.id, { noteBody, images });
            await recordNoteSyncChange(insertResult.id, 'upsert', [req.user.id]);
            imported++;
          } catch (e) {
            if (e?.code === 'TAKEOUT_LIMIT' || e?.code === 'STORAGE_QUOTA_EXCEEDED') throw e;
            console.error('Takeout import error:', entry.entryName, e.message);
            errors++;
          }
        }
      });
      committed = true;
    } catch (error) {
      if (error?.code === 'TAKEOUT_LIMIT' || error && /zip bomb|too many entries|too large|unsafe entry/i.test(error.message)) {
        return res.status(400).json({ error: error.message });
      }
      throw error;
    }

    console.log(
      `[Takeout import] user=${req.user.id} total=${jsonEntries.length} imported=${imported} skipped=${skipped} deduped=${deduped} errors=${errors} pinned=${pinnedCount}`,
      'fields=', fieldPresence
    );

    broadcastRealtime([req.user.id], { type: 'notes-changed' });
    res.json({ imported, skipped, deduped, errors, pinnedCount, total: jsonEntries.length, fieldPresence });
  } finally {
    try {
      await archive?.close();
    } finally {
      try {
        if (!committed) await Promise.all(importedFiles.map(filename => storageQuota.remove(filename).catch(() => {})));
        if (tempPath) await storageQuota.remove(tempPath).catch(() => {});
      } finally { if (ownsImport) takeoutImportInProgress = false; }
    }
  }
}));

if (fs.existsSync(staticDir)) {
  // Every app script is bundled; no third-party script origin is trusted.
  const appCsp = "script-src 'self'; script-src-attr 'none'; object-src 'none'; base-uri 'self'";
  app.use(express.static(staticDir, { setHeaders: (res, filename) => {
    if (filename.endsWith('.html')) res.setHeader('Content-Security-Policy', appCsp);
  } }));
  app.get('*', (_req, res) => {
    res.set('Content-Security-Policy', appCsp);
    res.sendFile(path.join(staticDir, 'index.html'));
  });
}

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'File is too large for this upload.'
      : error.message;
    return res.status(400).json({ error: message });
  }
  if (String(error?.message || '').startsWith('Only PNG, JPG, GIF, and WEBP uploads are supported.') || error.message === 'Only ZIP files are supported.' || error.message === 'This file type is not allowed. Supported formats: PDF, Office documents, text files, and archives.') {
    return res.status(400).json({ error: error.message });
  }

  if (error && error.code === 'SQLITE_CONSTRAINT') {
    return res.status(409).json({ error: 'A record with that value already exists.' });
  }

  console.error(error);
  res.status(error.status || 500).json({ error: error.message || 'Server error.', ...(error.code === 'STORAGE_QUOTA_EXCEEDED' ? {code:error.code} : {}) });
});

init().then(() => {
  void managedNotice.start();
  setupRealtime();
  if (process.env.KEPT_TEST_MODE !== '1') startReminderScheduler();
  startBackupScheduler();
  cleanupStaleTakeoutUploads();
  setInterval(() => workspaceImport.prune().catch(error => console.error('Transfer cleanup failed:', error.message)), 30 * 60 * 1000).unref?.();
  removeStaleSocket(listenTarget);
  server.listen(port, () => {
    if (listenTarget.path) {
      console.log(`Keep API and realtime listening on ${listenTarget.path}`);
      console.log('Remote MCP connections are unavailable when Kept listens on a pipe or socket.');
    } else {
      console.log(`Keep API listening on http://127.0.0.1:${port}`);
      console.log(`Keep realtime listening on ws://127.0.0.1:${port}/api/realtime`);
    }
    console.log(`SQLite database: ${dbPath}`);
    scheduleStartupMaintenance();
  });
}).catch(error => {
  console.error(error);
  process.exit(1);
});

// Docker and Podman stop a container with SIGTERM. Node runs as PID 1 there
// and ignores the signal unless it is handled, so the runtime used to wait out
// its timeout and then kill Kept mid-request (#241). Stop taking new work, let
// requests in progress finish, close the database and exit, well inside
// Docker's default 10 seconds. A second signal exits at once.
const SHUTDOWN_GRACE_MS = 5000;
const SHUTDOWN_DEADLINE_MS = 8000;
let shuttingDown = false;
function shutDown(signal) {
  if (shuttingDown) {
    console.log(`${signal} received again; exiting now.`);
    process.exit(0);
  }
  shuttingDown = true;
  console.log(`${signal} received; finishing requests in progress and closing the database.`);
  setTimeout(() => {
    console.warn('Shutdown took too long; exiting.');
    process.exit(0);
  }, SHUTDOWN_DEADLINE_MS);
  // Devices reconnect when the server is back, so close their live updates now.
  for (const client of realtimeServer?.clients || []) client.close(1001, 'Server shutting down');
  realtimeServer?.close();
  server.close(() => {
    db.close(error => {
      if (error) console.error('Could not close the database cleanly:', error.message);
      process.exit(0);
    });
  });
  // Idle keep-alive connections would otherwise hold the server open.
  server.closeIdleConnections?.();
  setTimeout(() => {
    for (const client of realtimeServer?.clients || []) client.terminate();
    server.closeAllConnections?.();
  }, SHUTDOWN_GRACE_MS).unref?.();
}
process.on('SIGTERM', () => shutDown('SIGTERM'));
process.on('SIGINT', () => shutDown('SIGINT'));
