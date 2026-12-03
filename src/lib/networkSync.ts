/**
 * Central Server Live Network Synchronization Engine for Arka Restaurant
 * Supports multi-client LAN / Internet real-time synchronization between
 * Central Linux Server, Windows Tauri Server, Cashier PCs, Mobile Waiters/Cashiers, Kitchen Displays, and Managers.
 *
 * Includes:
 * 1. Clock-Skew-Proof Network Timestamping (_updatedAtMs + serverTimeOffsetMs)
 * 2. Tombstone Deletion Registry (deletedRecords) + Known Synced Keys tracking so deleted records NEVER resurrect
 * 3. Chronological Conflict Resolution (newest edit/delete always wins across concurrent users)
 * 4. Platform-Aware Detection (Linux Environment Port/IP vs Windows Tauri In-App Port/Role Management)
 */

import { db, repairExcessZeroInflationInDatabase } from './db';
import { repairExcessZeroInflationOnDataObject } from './accountingEngine';
import { expandBackupDataObject, exportDB } from './utils';
import { getAuthToken, tryRefreshTerminalSessionIfAllowed } from './authSession';

async function buildAuthHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  const token = await getAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface SyncState {
  isOnline: boolean;
  isSyncing: boolean;
  serverUrl: string;
  lastSyncTime: Date | null;
  serverRevision: number;
  localRevision: number;
  lastError: string | null;
  clientCount?: number;
  serverPlatform?: string;
  serverPort?: number;
}

type SyncListener = (state: SyncState) => void;

const DELETED_RECORDS_STORAGE_KEY = 'arka_deleted_records_v3';
const KNOWN_SYNCED_KEYS_STORAGE_KEY = 'arka_known_synced_keys_v3';
const DIRTY_RECORDS_STORAGE_KEY = 'arka_dirty_records_v3';
const PENDING_PUSH_STORAGE_KEY = 'arka_has_pending_push_v3';

// Tombstone map: { [tableName]: { [recordKey]: deletedAtTimestampMs } }
let localDeletedRecords: Record<string, Record<string, number>> = {};

// Set of keys that were present on the central server during the last sync: { [tableName]: Set<string> }
const knownSyncedKeys: Record<string, Set<string>> = {};

// Set of keys locally created/updated on this terminal that have NOT yet been confirmed pushed to server
const dirtyRecordKeys: Record<string, Set<string>> = {};
const dirtyRecordsCache: Record<string, Map<string, any>> = {};
const dirtyTables = new Set<string>();
let hasPendingPush = false;
let localMutationEpoch = 0;
let lastSuccessfulPushMs = 0;

// Offset between central server clock and local device clock (serverTimeMs - Date.now())
let serverTimeOffsetMs = 0;

function loadPersistedSyncMetadata() {
  if (typeof window === 'undefined') return;
  try {
    // Purge legacy v2 poisoned tombstones so auto-increment IDs (1, 2, 3...) are never falsely blocked
    window.localStorage.removeItem('arka_deleted_records_v2');
    window.localStorage.removeItem('arka_known_synced_keys_v2');
  } catch {
    // ignore
  }
  try {
    const rawDel = window.localStorage.getItem(DELETED_RECORDS_STORAGE_KEY);
    if (rawDel) {
      const parsed = JSON.parse(rawDel);
      if (parsed && typeof parsed === 'object') {
        localDeletedRecords = parsed;
      }
    }
  } catch {
    // ignore
  }
  try {
    const rawKnown = window.localStorage.getItem(KNOWN_SYNCED_KEYS_STORAGE_KEY);
    if (rawKnown) {
      const parsed = JSON.parse(rawKnown);
      if (parsed && typeof parsed === 'object') {
        for (const [table, arr] of Object.entries(parsed)) {
          if (Array.isArray(arr)) {
            knownSyncedKeys[table] = new Set(arr.map(String));
          }
        }
      }
    }
  } catch {
    // ignore
  }
  try {
    const rawDirty = window.localStorage.getItem(DIRTY_RECORDS_STORAGE_KEY);
    if (rawDirty) {
      const parsed = JSON.parse(rawDirty);
      if (parsed && typeof parsed === 'object') {
        for (const [table, arr] of Object.entries(parsed)) {
          if (Array.isArray(arr) && arr.length > 0) {
            dirtyRecordKeys[table] = new Set(arr.map(String));
            dirtyTables.add(table);
          }
        }
      }
    }
    if (window.localStorage.getItem(PENDING_PUSH_STORAGE_KEY) === '1') {
      hasPendingPush = true;
    }
  } catch {
    // ignore
  }
}

function savePersistedDeletedRecords() {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DELETED_RECORDS_STORAGE_KEY, JSON.stringify(localDeletedRecords));
  } catch {
    // ignore
  }
}

function savePersistedKnownSyncedKeys() {
  if (typeof window === 'undefined') return;
  try {
    const serializable: Record<string, string[]> = {};
    for (const [table, set] of Object.entries(knownSyncedKeys)) {
      serializable[table] = Array.from(set);
    }
    window.localStorage.setItem(KNOWN_SYNCED_KEYS_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // ignore
  }
}

function savePersistedDirtyState() {
  if (typeof window === 'undefined') return;
  try {
    const serializable: Record<string, string[]> = {};
    for (const [table, set] of Object.entries(dirtyRecordKeys)) {
      if (set && set.size > 0) {
        serializable[table] = Array.from(set);
      }
    }
    window.localStorage.setItem(DIRTY_RECORDS_STORAGE_KEY, JSON.stringify(serializable));
    window.localStorage.setItem(PENDING_PUSH_STORAGE_KEY, hasPendingPush ? '1' : '0');
  } catch {
    // ignore
  }
}

function markRecordDirty(tableName: string, item?: any, primKey?: any) {
  if (!tableName) return;
  localMutationEpoch += 1;
  hasPendingPush = true;
  dirtyTables.add(tableName);
  if (!dirtyRecordKeys[tableName]) {
    dirtyRecordKeys[tableName] = new Set<string>();
  }
  const k = getRecordCanonicalKey(tableName, item, primKey);
  if (k) {
    dirtyRecordKeys[tableName].add(k);
  }
  if (primKey !== undefined && primKey !== null) {
    dirtyRecordKeys[tableName].add(String(primKey));
  }
  if (item && typeof item === 'object') {
    if (!dirtyRecordsCache[tableName]) {
      dirtyRecordsCache[tableName] = new Map<string, any>();
    }
    const cacheKey = k || (primKey !== undefined && primKey !== null ? String(primKey) : '');
    if (cacheKey) {
      dirtyRecordsCache[tableName].set(cacheKey, {
        ...item,
        id: item.id ?? primKey,
      });
    }
  }
  savePersistedDirtyState();
}

function clearDirtyStateAfterSuccessfulPush() {
  for (const k of Object.keys(dirtyRecordKeys)) {
    delete dirtyRecordKeys[k];
  }
  for (const k of Object.keys(dirtyRecordsCache)) {
    delete dirtyRecordsCache[k];
  }
  dirtyTables.clear();
  hasPendingPush = false;
  lastSuccessfulPushMs = getNetworkNow();
  savePersistedDirtyState();
}

loadPersistedSyncMetadata();

/**
 * Returns current network-synchronized timestamp in milliseconds (immune to local PC clock skew)
 */
export function getNetworkNow(): number {
  return Date.now() + serverTimeOffsetMs;
}

export function updateServerTimeOffset(serverTimeInput?: number | string) {
  if (!serverTimeInput) return;
  const serverMs =
    typeof serverTimeInput === 'number'
      ? serverTimeInput
      : new Date(serverTimeInput).getTime();
  if (Number.isFinite(serverMs) && serverMs > 1700000000000) {
    serverTimeOffsetMs = serverMs - Date.now();
  }
}

export function getLocalDeletedRecords(): Record<string, Record<string, number>> {
  return localDeletedRecords;
}

export function mergeDeletedRecordsMap(incomingDeleted?: Record<string, Record<string, number>>) {
  if (!incomingDeleted || typeof incomingDeleted !== 'object') return;
  let changed = false;
  for (const [table, map] of Object.entries(incomingDeleted)) {
    if (!map || typeof map !== 'object') continue;
    if (!localDeletedRecords[table]) {
      localDeletedRecords[table] = {};
    }
    for (const [key, ts] of Object.entries(map)) {
      const numTs = Number(ts) || 0;
      if (numTs > (localDeletedRecords[table][key] || 0)) {
        localDeletedRecords[table][key] = numTs;
        changed = true;
      }
    }
  }
  if (changed) {
    savePersistedDeletedRecords();
  }
}

export function clearAllDeletedRecordsOnRawReset() {
  localDeletedRecords = {};
  for (const k of Object.keys(knownSyncedKeys)) {
    delete knownSyncedKeys[k];
  }
  clearDirtyStateAfterSuccessfulPush();
  savePersistedDeletedRecords();
  savePersistedKnownSyncedKeys();
}

/**
 * Extracts timestamp in ms from a database record
 */
export function getRecordTimestampMs(item: any): number {
  if (!item || typeof item !== 'object') return 1;
  if (item._updatedAtMs && Number.isFinite(Number(item._updatedAtMs))) {
    return Number(item._updatedAtMs);
  }
  const dateFields = ['updatedAt', 'createdAt', 'closedAt', 'date', 'issueDate', 'dueDate', 'employmentStartDate', 'startDate', 'endDate', 'closingCutoffDate'];
  for (const field of dateFields) {
    if (item[field]) {
      const t = item[field] instanceof Date ? item[field].getTime() : new Date(item[field]).getTime();
      if (Number.isFinite(t) && t > 0) return t;
    }
  }
  return 1;
}

/**
 * Computes canonical synchronization key for a record in a given table across all 16 tables
 */
export function getRecordCanonicalKey(tableName: string, item: any, fallbackPrimKey?: any): string {
  if (!item || typeof item !== 'object') {
    return fallbackPrimKey !== undefined && fallbackPrimKey !== null ? String(fallbackPrimKey) : '';
  }
  const effId = item.id !== undefined && item.id !== null ? item.id : fallbackPrimKey;
  switch (tableName) {
    case 'settings':
      return 'settings_singleton';
    case 'orders':
      return String(
        item.invoiceNumber !== undefined && item.invoiceNumber !== null
          ? item.invoiceNumber
          : effId ?? ''
      );
    case 'journalVouchers':
      return String(
        item.voucherNumber !== undefined && item.voucherNumber !== null
          ? item.voucherNumber
          : effId ?? ''
      );
    case 'customers':
      return String(item.phone || effId || '');
    case 'cashClosures':
      return String(item.dateLabel || item.closedAt || effId || '');
    case 'kitchenProductions':
      return String(item.batchNumber || effId || '');
    case 'bankAccounts':
      return String(effId ?? (item.bankName ? `${item.bankName}_${item.cardNumber || ''}` : ''));
    case 'categories':
    case 'menuItems':
      return String(effId ?? item.name ?? '');
    case 'persons':
      return String(effId ?? (item.name ? `${item.name}_${item.role || ''}` : ''));
    case 'cheques':
      return String(item.chequeNumber || effId || '');
    case 'rawMaterials':
      return String(effId ?? item.name ?? '');
    case 'productionRecipes':
      return String(item.menuItemId || effId || item.menuItemName || '');
    case 'inventoryTransactions':
      return String(effId ?? `${item.materialId || ''}_${item.date || ''}_${item.type || ''}`);
    case 'appUsers':
      return String(item.username || effId || '');
    case 'accounts':
      return String(item.code || effId || '');
    case 'fiscalYears':
      return String(item.code || effId || '');
    default:
      return String(effId ?? item.code ?? item.name ?? '');
  }
}

/**
 * Records a tombstone when a record is deleted on this terminal so the central server
 * and all other terminals permanently delete it and never resurrect it.
 */
export function recordRecordDeletion(tableName: string, objOrKey: any, primKey?: any) {
  if (!tableName) return;
  if (!localDeletedRecords[tableName]) {
    localDeletedRecords[tableName] = {};
  }

  const obj = objOrKey && typeof objOrKey === 'object' ? objOrKey : null;
  const itemTs = obj ? getRecordTimestampMs(obj) : 0;
  const deletedAt = Math.max(getNetworkNow(), itemTs + 2000);

  const setMaxTs = (key: string) => {
    if (!key) return;
    const prev = Number(localDeletedRecords[tableName][key]) || 0;
    localDeletedRecords[tableName][key] = Math.max(prev, deletedAt);
    if (dirtyRecordKeys[tableName]) {
      dirtyRecordKeys[tableName].delete(key);
    }
    if (dirtyRecordsCache[tableName]) {
      dirtyRecordsCache[tableName].delete(key);
    }
  };

  if (obj) {
    const canonical = getRecordCanonicalKey(tableName, obj, primKey);
    if (canonical) setMaxTs(canonical);
    const effId = obj.id !== undefined && obj.id !== null ? obj.id : primKey;
    if (effId !== undefined && effId !== null) {
      setMaxTs(`id:${effId}`);
    }
    if (obj.invoiceNumber !== undefined && obj.invoiceNumber !== null) {
      setMaxTs(String(obj.invoiceNumber));
    }
    if (obj.voucherNumber !== undefined && obj.voucherNumber !== null) {
      setMaxTs(String(obj.voucherNumber));
    }
    if (obj.phone) {
      setMaxTs(String(obj.phone));
    }
    if (obj.bankName) {
      setMaxTs(`bank:${obj.bankName}`);
    }
    if (obj.name) {
      setMaxTs(`name:${obj.name}`);
    }
    if (obj.username) {
      setMaxTs(String(obj.username));
    }
  } else if (objOrKey !== undefined && objOrKey !== null) {
    setMaxTs(String(objOrKey));
  }

  if (primKey !== undefined && primKey !== null) {
    setMaxTs(`id:${primKey}`);
    if (!obj) {
      setMaxTs(String(primKey));
    }
  }

  localMutationEpoch += 1;
  hasPendingPush = true;
  savePersistedDeletedRecords();
  savePersistedDirtyState();
}

const LEGACY_DEMO_BANK_CARDS = new Set([
  '6104-3378-9012-3456',
  '6219-8610-4455-6677',
  '6037-9975-1122-3344',
]);
const LEGACY_DEMO_BANK_IBANS = new Set([
  'IR450120000000004589123456',
  'IR820560082180008210987654',
  'IR110170000000109988776001',
]);
const LEGACY_DEMO_BANK_NAMES = new Set([
  'بانک ملت (کارتخوان ۱)',
  'بانک سامان (کارتخوان ۲)',
  'بانک ملی (حساب چک و جاری)',
]);

export function isLegacyDemoBankRecord(item: any): boolean {
  if (!item || typeof item !== 'object') return false;
  const card = item.cardNumber ? String(item.cardNumber).trim() : '';
  const iban = item.iban ? String(item.iban).trim() : '';
  const name = item.bankName ? String(item.bankName).trim() : '';
  return Boolean(
    (card && LEGACY_DEMO_BANK_CARDS.has(card)) ||
      (iban && LEGACY_DEMO_BANK_IBANS.has(iban)) ||
      (name && LEGACY_DEMO_BANK_NAMES.has(name))
  );
}

/**
 * Checks if a record has been deleted according to the tombstone map
 */
export function isRecordDeletedInMap(
  tableName: string,
  item: any,
  canonicalKey: string,
  deletedMap: Record<string, Record<string, number>>
): boolean {
  if (tableName === 'bankAccounts' && isLegacyDemoBankRecord(item)) {
    return true;
  }
  const tableDel = deletedMap?.[tableName];
  if (!tableDel || typeof tableDel !== 'object') return false;

  let maxDelTs = 0;
  if (canonicalKey && tableDel[canonicalKey]) {
    maxDelTs = Math.max(maxDelTs, Number(tableDel[canonicalKey]) || 0);
  }
  if (item && typeof item === 'object') {
    if (item.id !== undefined && item.id !== null) {
      maxDelTs = Math.max(
        maxDelTs,
        Number(tableDel[`id:${item.id}`]) || 0,
        tableName !== 'orders' && tableName !== 'journalVouchers'
          ? Number(tableDel[String(item.id)]) || 0
          : 0
      );
    }
    if (item.invoiceNumber !== undefined && item.invoiceNumber !== null) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.invoiceNumber)]) || 0);
    }
    if (item.voucherNumber !== undefined && item.voucherNumber !== null) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.voucherNumber)]) || 0);
    }
    if (item.phone) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.phone)]) || 0);
    }
    if (item.bankName) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[`bank:${item.bankName}`]) || 0);
    }
    if (item.name) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[`name:${item.name}`]) || 0);
    }
    if (item.username) {
      maxDelTs = Math.max(maxDelTs, Number(tableDel[String(item.username)]) || 0);
    }
  }

  if (maxDelTs <= 0) return false;
  const itemTs = getRecordTimestampMs(item);
  // If an item has no timestamp yet (legacy record), only consider it deleted if a named tombstone or current session deletion exists
  if (itemTs <= 1) {
    return maxDelTs > 1700000000000;
  }
  return maxDelTs >= itemTs;
}

function clearTombstoneForCreatedOrUpdatedItem(tableName: string, item: any, primKey?: any) {
  const tableDel = localDeletedRecords[tableName];
  if (!tableDel) return;
  const effId = item?.id !== undefined && item?.id !== null ? item.id : primKey;
  if (effId !== undefined && effId !== null) {
    delete tableDel[`id:${effId}`];
    delete tableDel[String(effId)];
  }
  if (item && typeof item === 'object') {
    const canonical = getRecordCanonicalKey(tableName, item, effId);
    if (canonical) delete tableDel[canonical];
    if (item.invoiceNumber !== undefined) delete tableDel[String(item.invoiceNumber)];
    if (item.voucherNumber !== undefined) delete tableDel[String(item.voucherNumber)];
    if (item.phone) delete tableDel[String(item.phone)];
    if (item.bankName) delete tableDel[`bank:${item.bankName}`];
    if (item.name) delete tableDel[`name:${item.name}`];
    if (item.username) delete tableDel[String(item.username)];
  }
  savePersistedDeletedRecords();
}

export function getLockedDesktopMode(): 'server' | 'client' | null {
  if (typeof window === 'undefined') return null;
  try {
    const bridgeMode = (window as any).arkaDesktop?.mode || (window as any).__ARKA_DESKTOP_MODE__;
    if (bridgeMode === 'server' || bridgeMode === 'client') return bridgeMode;
    const params = new URLSearchParams(window.location.search);
    const qp = params.get('mode') || params.get('role');
    if (qp === 'server' || qp === 'client') return qp;
  } catch {
    // ignore
  }
  return null;
}

export function isTauriEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.location.protocol === 'tauri:' ||
      window.location.protocol === 'file:' ||
      window.location.origin.includes('tauri') ||
      (window as any).__TAURI__ ||
      (window as any).__TAURI_INTERNALS__ ||
      (window as any).arkaDesktop ||
      (window as any).__ARKA_DESKTOP_MODE__
  );
}

function getInitialSyncServerUrl(): string {
  if (typeof window === 'undefined') return 'http://127.0.0.1:4040';
  if (!isTauriEnvironment() && window.location.origin.startsWith('http')) {
    return window.location.origin;
  }
  try {
    const locked = getLockedDesktopMode();
    const saved = window.localStorage.getItem('arka_server_url');
    if (locked === 'server') {
      const p = window.localStorage.getItem('arka_server_port') || '4040';
      return `http://127.0.0.1:${p}`;
    }
    if (saved && saved.startsWith('http')) return saved.trim().replace(/\/+$/, '');
  } catch {}
  return 'http://127.0.0.1:4040';
}

let currentSyncState: SyncState = {
  isOnline: true,
  isSyncing: false,
  serverUrl: getInitialSyncServerUrl(),
  lastSyncTime: null,
  serverRevision: 0,
  localRevision: 0,
  lastError: null,
};

const listeners = new Set<SyncListener>();

function notifyListeners() {
  listeners.forEach((l) => {
    try {
      l({ ...currentSyncState });
    } catch {
      // ignore
    }
  });
}

export function subscribeSyncState(listener: SyncListener): () => void {
  listeners.add(listener);
  listener({ ...currentSyncState });
  return () => {
    listeners.delete(listener);
  };
}

export function getSyncState(): SyncState {
  return { ...currentSyncState };
}

let isApplyingRemoteChange = false;
let isBulkMutationInProgress = false;
let pendingForceOverwrite = false;
let isPullInFlight = false;
let isPushInFlight = false;
let activePushPromise: Promise<boolean> | null = null;
let syncDebounceTimer: any = null;
let pollTimer: any = null;
let isInitialized = false;
let crossTabChannel: BroadcastChannel | null = null;
let lastObservedAppBuildId = '';
let hasTriggeredBuildReload = false;

export function setBulkMutationInProgress(active: boolean) {
  isBulkMutationInProgress = active;
  if (active && syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }
}

try {
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    crossTabChannel = new BroadcastChannel('arka_pos_live_sync_channel');
    crossTabChannel.onmessage = (ev) => {
      if (ev?.data?.type === 'DB_UPDATED') {
        checkServerRevision();
      }
    };
  }
} catch {
  // ignore
}

export function setServerUrl(url: string) {
  let cleanUrl = url.trim().replace(/\/+$/, '');
  // On HTTPS web pages (e.g. https://foodmix.ir), never allow an insecure http:// URL that causes Mixed Content errors
  if (
    typeof window !== 'undefined' &&
    !isTauriEnvironment() &&
    window.location.protocol === 'https:' &&
    cleanUrl.startsWith('http://')
  ) {
    cleanUrl = window.location.origin.replace(/\/+$/, '');
  }
  currentSyncState.serverUrl = cleanUrl;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem('arka_server_url', cleanUrl);
    } catch {
      // ignore
    }
  }
  notifyListeners();
  pullFromCentralServer(true);
}

/**
 * Resolves the authoritative server base URL for the current runtime environment.
 * In web browsers (!isTauriEnvironment()), window.location.origin is the server serving the app.
 */
function resolveEffectiveServerUrl(): string {
  if (typeof window === 'undefined') return currentSyncState.serverUrl;
  const isTauri = isTauriEnvironment();
  if (!isTauri) {
    const origin = window.location.origin.replace(/\/+$/, '');
    const current = (currentSyncState.serverUrl || '').replace(/\/+$/, '');
    // Prevent Mixed Content (https page trying to fetch http LAN IP) or stale localhost on web clients
    if (
      !current ||
      (window.location.protocol === 'https:' && current.startsWith('http://')) ||
      current.includes('localhost') ||
      current.includes('127.0.0.1') ||
      window.location.hostname !== 'localhost'
    ) {
      if (origin && origin.startsWith('http')) {
        currentSyncState.serverUrl = origin;
        return origin;
      }
    }
  }
  return currentSyncState.serverUrl;
}

/**
 * Initializes the central network synchronization engine on client startup:
 * 1. Determines correct server URL (Linux Web origin vs Windows Tauri local/remote server).
 * 2. Attaches Dexie hooks to track creations, updates (_updatedAtMs), and deletions (tombstones).
 * 3. Pulls central database state and starts fast real-time background sync (every 1.2s).
 */
export async function initNetworkSync(customServerUrl?: string) {
  if (isInitialized && !customServerUrl) return;
  isInitialized = true;

  const isTauri = isTauriEnvironment();

  if (customServerUrl) {
    setServerUrl(customServerUrl);
  } else if (typeof window !== 'undefined') {
    const savedUrl = window.localStorage.getItem('arka_server_url');

    if (!isTauri) {
      // Running in a web browser (e.g. connected to https://foodmix.ir or http://192.168.1.x:3000):
      // The origin serving the web application IS the central server!
      currentSyncState.serverUrl = window.location.origin.replace(/\/+$/, '');
      try {
        window.localStorage.setItem('arka_server_url', currentSyncState.serverUrl);
      } catch {}
    } else {
      // Running inside Windows Tauri Desktop App
      if (savedUrl && savedUrl.startsWith('http')) {
        currentSyncState.serverUrl = savedUrl.replace(/\/+$/, '');
      } else {
        const savedPort = window.localStorage.getItem('arka_server_port') || '4040';
        currentSyncState.serverUrl = `http://127.0.0.1:${savedPort}`;
      }
    }
  }

  // Attach hooks to Dexie tables so ANY create/update/delete on this client is timestamped and synced
  try {
    db.tables.forEach((table) => {
      const tableName = table.name;
      table.hook('creating', function (primKey, obj) {
        if (!isApplyingRemoteChange && obj && typeof obj === 'object') {
          if (obj._isDefaultSeed) {
            obj._updatedAtMs = 1;
            if (!obj.updatedAt) {
              obj.updatedAt = new Date(1);
            }
            return;
          }
          const nowMs = getNetworkNow();
          obj._updatedAtMs = nowMs;
          if (!obj.updatedAt) {
            obj.updatedAt = new Date(nowMs);
          }
          clearTombstoneForCreatedOrUpdatedItem(tableName, obj, primKey);
          markRecordDirty(tableName, obj, primKey);
          const self: any = this;
          const prevOnSuccess = self && typeof self.onsuccess === 'function' ? self.onsuccess : null;
          if (self) {
            self.onsuccess = function (generatedKey: any) {
              const itemWithId = { ...obj, id: generatedKey ?? obj.id ?? primKey };
              clearTombstoneForCreatedOrUpdatedItem(tableName, itemWithId, generatedKey);
              markRecordDirty(tableName, itemWithId, generatedKey);
              notifyDataChanged();
              if (prevOnSuccess) {
                return prevOnSuccess.apply(this, arguments);
              }
            };
          }
          notifyDataChanged();
        }
      });

      table.hook('updating', function (modifications: any, primKey, obj) {
        if (!isApplyingRemoteChange && obj && typeof obj === 'object') {
          const prevTs = getRecordTimestampMs(obj);
          const modTs = modifications && typeof modifications === 'object' ? getRecordTimestampMs(modifications) : 0;
          const nextTs = Math.max(getNetworkNow(), Date.now(), prevTs + 1000, modTs + 1000);
          if (modifications && typeof modifications === 'object') {
            modifications._updatedAtMs = nextTs;
            modifications.updatedAt = new Date(nextTs);
            modifications._isDefaultSeed = false;
          }
          const mergedObj = {
            ...obj,
            ...modifications,
            id: obj.id ?? primKey,
            _updatedAtMs: nextTs,
            _isDefaultSeed: false,
          };
          clearTombstoneForCreatedOrUpdatedItem(tableName, mergedObj, primKey);
          markRecordDirty(tableName, mergedObj, primKey);
          const self: any = this;
          const prevOnSuccess = self && typeof self.onsuccess === 'function' ? self.onsuccess : null;
          if (self) {
            self.onsuccess = function () {
              notifyDataChanged();
              if (prevOnSuccess) {
                return prevOnSuccess.apply(this, arguments);
              }
            };
          }
          notifyDataChanged();
          return {
            _updatedAtMs: nextTs,
            updatedAt: new Date(nextTs),
            _isDefaultSeed: false,
          };
        }
      });

      table.hook('deleting', function (primKey, obj) {
        if (!isApplyingRemoteChange) {
          recordRecordDeletion(tableName, obj, primKey);
          const self: any = this;
          const prevOnSuccess = self && typeof self.onsuccess === 'function' ? self.onsuccess : null;
          if (self) {
            self.onsuccess = function () {
              notifyDataChanged();
              if (prevOnSuccess) {
                return prevOnSuccess.apply(this, arguments);
              }
            };
          }
          notifyDataChanged();
        }
      });
    });
  } catch {
    // ignore hook attachment if already attached
  }

  // Initial pull from server
  await pullFromCentralServer(true);

  // If this browser had pending unpushed changes or unsynced local tables, push them now
  if (hasPendingPush) {
    await pushToCentralServer(false);
  }

  // Fast real-time polling every 1.2 seconds so multi-user changes apply almost instantaneously
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    checkServerRevision();
  }, 1200);

  // Hook online/offline and window focus for instant sync when switching tabs/windows
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      currentSyncState.isOnline = true;
      notifyListeners();
      if (hasPendingPush) {
        pushToCentralServer(false);
      } else {
        pullFromCentralServer(false);
      }
    });
    window.addEventListener('offline', () => {
      currentSyncState.isOnline = false;
      notifyListeners();
    });
    window.addEventListener('focus', () => {
      checkServerRevision();
    });
  }
}

/**
 * Checks central server revision. If server has a newer revision than this client, pulls state immediately.
 * If this client has pending unpushed changes, pushes them immediately.
 */
async function checkServerRevision() {
  if (isApplyingRemoteChange || isBulkMutationInProgress || isPullInFlight || isPushInFlight) return;

  // If a local change is waiting to be pushed, push it first!
  if (hasPendingPush || pendingForceOverwrite) {
    await pushToCentralServer(pendingForceOverwrite);
    return;
  }

  const baseUrl = resolveEffectiveServerUrl();
  let token = await getAuthToken();
  if (!token) {
    token = await tryRefreshTerminalSessionIfAllowed(baseUrl);
    if (!token) return;
  }

  try {
    let res = await fetchWithTimeout(`${baseUrl}/api/db/version`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      cache: 'no-store',
    }, 5000);

    if (res.status === 401) {
      const refreshed = await tryRefreshTerminalSessionIfAllowed(baseUrl);
      if (!refreshed) return;
      res = await fetchWithTimeout(`${baseUrl}/api/db/version`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${refreshed}`,
        },
        cache: 'no-store',
      }, 5000);
      if (res.status === 401) return;
    }

    if (!res.ok) {
      if (currentSyncState.isOnline) {
        currentSyncState.isOnline = false;
        notifyListeners();
      }
      return;
    }

    const info = await res.json();
    currentSyncState.isOnline = true;
    updateServerTimeOffset(info.serverTimeMs || info.lastModified);

    if (info.appBuildId && typeof info.appBuildId === 'string') {
      if (!lastObservedAppBuildId) {
        lastObservedAppBuildId = info.appBuildId;
      } else if (info.appBuildId !== lastObservedAppBuildId) {
        lastObservedAppBuildId = info.appBuildId;
        if (!hasTriggeredBuildReload && !isPushInFlight && !hasPendingPush && typeof window !== 'undefined') {
          const reloadKey = `arka_sw_build_reloaded_${info.appBuildId}`;
          let alreadyReloaded = false;
          try {
            alreadyReloaded = window.sessionStorage.getItem(reloadKey) === '1';
          } catch {}
          if (!alreadyReloaded) {
            hasTriggeredBuildReload = true;
            try {
              window.sessionStorage.setItem(reloadKey, '1');
            } catch {}
            clearCacheAndHardReload();
            return;
          }
        }
      }
    }

    if (info.rev !== undefined && Number(info.rev) !== currentSyncState.localRevision) {
      // Server has changes from another cashier/terminal! Pull now!
      await pullFromCentralServer(false);
    } else {
      currentSyncState.serverRevision = Number(info.rev) || currentSyncState.localRevision;
      notifyListeners();
    }
  } catch (err: any) {
    // If web browser had a custom URL that failed, fall back to window.location.origin
    if (
      typeof window !== 'undefined' &&
      !isTauriEnvironment() &&
      window.location.origin.startsWith('http') &&
      currentSyncState.serverUrl !== window.location.origin
    ) {
      currentSyncState.serverUrl = window.location.origin.replace(/\/+$/, '');
      return;
    }
    if (currentSyncState.isOnline) {
      currentSyncState.isOnline = false;
      currentSyncState.lastError = err?.message || 'خطا در اتصال به سرور مرکزی';
      notifyListeners();
    }
  }
}

/**
 * Synchronizes server database state into local Dexie across ALL 16 tables with full support for:
 * - Deleting records that were explicitly deleted on another terminal (via deletedRecordsV3 tombstones)
 * - Chronological ordering of edits (_updatedAtMs comparison so newer edits win)
 * - Preserving local records (banks, menu items, categories, orders, vouchers, etc.) that are not yet on the server and marking them to push
 */
export async function mergeServerDataIntoDexie(
  serverData: any,
  isStartup: boolean = false
): Promise<{ hasUnsyncedLocalRecords: boolean }> {
  if (!serverData || typeof serverData !== 'object') {
    return { hasUnsyncedLocalRecords: false };
  }

  let hasUnsyncedLocalRecords = false;

  // Expand any compacted backup fields and strip excess zero inflation (10^k) from incoming server data
  try {
    expandBackupDataObject(serverData);
    const serverRepair = repairExcessZeroInflationOnDataObject(serverData, undefined, getNetworkNow() + 2000);
    if (serverRepair.modified) {
      hasUnsyncedLocalRecords = true;
    }
  } catch (e) {
    console.warn('Server data de-inflation check warning:', e);
  }

  // 0. Merge v3 tombstones from server (ignore poisoned legacy deletedRecords)
  if (serverData.deletedRecordsV3 && typeof serverData.deletedRecordsV3 === 'object') {
    mergeDeletedRecordsMap(serverData.deletedRecordsV3);
  }

  const parseDatesInItem = (item: any): any => {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    const dateFields = ['createdAt', 'updatedAt', 'date', 'closedAt', 'issueDate', 'dueDate', 'employmentStartDate', 'startDate', 'endDate', 'closingCutoffDate'];
    for (const f of dateFields) {
      if (copy[f] && typeof copy[f] === 'string') {
        const d = new Date(copy[f]);
        if (!isNaN(d.getTime())) copy[f] = d;
      }
    }
    return copy;
  };

  const parseDatesInArray = (arr: any[]): any[] => {
    if (!Array.isArray(arr)) return [];
    return arr.map(parseDatesInItem);
  };

  /**
   * Fast single-transaction O(1)-indexed chronological table synchronizer across all tables.
   * Avoids per-row Dexie transaction overhead so 10k+ records sync in milliseconds instead of minutes.
   */
  const buildLocalIndex = (tableName: string, items: any[]) => {
    const byId = new Map<any, any>();
    const byCanonical = new Map<string, any>();
    const byAltKey = new Map<string, any>();

    for (const item of items) {
      if (!item) continue;
      if (item.id !== undefined && item.id !== null) byId.set(item.id, item);
      const ck = getRecordCanonicalKey(tableName, item);
      if (ck && !byCanonical.has(ck)) byCanonical.set(ck, item);

      if (tableName === 'orders' && item.invoiceNumber !== undefined) {
        byAltKey.set(`inv:${item.invoiceNumber}`, item);
      } else if (tableName === 'journalVouchers' && item.voucherNumber !== undefined) {
        byAltKey.set(`voc:${item.voucherNumber}`, item);
      } else if (tableName === 'customers' && item.phone) {
        byAltKey.set(`ph:${item.phone}`, item);
      } else if ((tableName === 'categories' || tableName === 'menuItems' || tableName === 'rawMaterials' || tableName === 'persons') && item.name) {
        byAltKey.set(`nm:${item.name}`, item);
      } else if (tableName === 'cashClosures' && item.dateLabel) {
        byAltKey.set(`dl:${item.dateLabel}`, item);
      } else if (tableName === 'kitchenProductions' && item.batchNumber) {
        byAltKey.set(`bn:${item.batchNumber}`, item);
      } else if (tableName === 'productionRecipes') {
        if (item.menuItemId !== undefined) byAltKey.set(`mid:${item.menuItemId}`, item);
        if (item.menuItemName) byAltKey.set(`mnm:${item.menuItemName}`, item);
      } else if (tableName === 'bankAccounts' && item.bankName) {
        byAltKey.set(`bk:${item.bankName}|${item.cardNumber || ''}`, item);
        if (!byAltKey.has(`bkn:${item.bankName}`)) byAltKey.set(`bkn:${item.bankName}`, item);
      } else if (tableName === 'cheques' && item.chequeNumber) {
        byAltKey.set(`ch:${item.chequeNumber}`, item);
      } else if (tableName === 'accounts' && item.code) {
        byAltKey.set(`cd:${String(item.code)}`, item);
      } else if (tableName === 'fiscalYears' && item.code) {
        byAltKey.set(`cd:${String(item.code)}`, item);
      } else if (tableName === 'appUsers' && item.username) {
        byAltKey.set(`un:${String(item.username).trim().toLowerCase()}`, item);
      }
    }

    const findMatch = (sItem: any): any | undefined => {
      if (!sItem) return undefined;
      switch (tableName) {
        case 'orders':
          return sItem.invoiceNumber !== undefined
            ? byAltKey.get(`inv:${sItem.invoiceNumber}`)
            : byId.get(sItem.id);
        case 'journalVouchers':
          return sItem.voucherNumber !== undefined
            ? byAltKey.get(`voc:${sItem.voucherNumber}`)
            : byId.get(sItem.id);
        case 'customers':
          return (sItem.phone && byAltKey.get(`ph:${sItem.phone}`)) || (sItem.id && byId.get(sItem.id));
        case 'categories':
        case 'menuItems':
        case 'rawMaterials':
        case 'persons':
          return (sItem.name && byAltKey.get(`nm:${sItem.name}`)) || (sItem.id && byId.get(sItem.id));
        case 'cashClosures':
          return (sItem.dateLabel && byAltKey.get(`dl:${sItem.dateLabel}`)) || (sItem.id && byId.get(sItem.id));
        case 'kitchenProductions':
          return (sItem.batchNumber && byAltKey.get(`bn:${sItem.batchNumber}`)) || (sItem.id && byId.get(sItem.id));
        case 'inventoryTransactions':
          return sItem.id ? byId.get(sItem.id) : undefined;
        case 'productionRecipes':
          return (
            (sItem.menuItemId !== undefined && byAltKey.get(`mid:${sItem.menuItemId}`)) ||
            (sItem.menuItemName && byAltKey.get(`mnm:${sItem.menuItemName}`)) ||
            (sItem.id && byId.get(sItem.id))
          );
        case 'bankAccounts':
          return (
            (sItem.bankName &&
              ((!sItem.cardNumber && byAltKey.get(`bkn:${sItem.bankName}`)) ||
                byAltKey.get(`bk:${sItem.bankName}|${sItem.cardNumber || ''}`))) ||
            (sItem.id && byId.get(sItem.id))
          );
        case 'cheques':
          return (sItem.chequeNumber && byAltKey.get(`ch:${sItem.chequeNumber}`)) || (sItem.id && byId.get(sItem.id));
        case 'accounts':
          return (sItem.code && byAltKey.get(`cd:${String(sItem.code)}`)) || (!sItem.code && sItem.id && byId.get(sItem.id));
        case 'fiscalYears':
          return (sItem.code && byAltKey.get(`cd:${String(sItem.code)}`)) || (sItem.id && byId.get(sItem.id));
        case 'appUsers':
          return (
            (sItem.username && byAltKey.get(`un:${String(sItem.username).trim().toLowerCase()}`)) ||
            (!sItem.username && sItem.id && byId.get(sItem.id))
          );
        default: {
          const ck = getRecordCanonicalKey(tableName, sItem);
          return (ck && byCanonical.get(ck)) || (sItem.id !== undefined ? byId.get(sItem.id) : undefined);
        }
      }
    };

    return { byId, findMatch };
  };

  const syncTableChronologically = async (
    tableName: string,
    serverArrayRaw: any[] | undefined
  ) => {
    if (!Array.isArray(serverArrayRaw)) return;
    const table = (db as any)[tableName];
    if (!table) return;

    const serverItems = parseDatesInArray(serverArrayRaw).filter(
      (sItem) => sItem && !isRecordDeletedInMap(tableName, sItem, getRecordCanonicalKey(tableName, sItem), localDeletedRecords)
    );

    const serverKeyMap = new Map<string, any>();
    for (const sItem of serverItems) {
      const k = getRecordCanonicalKey(tableName, sItem);
      if (k) serverKeyMap.set(k, sItem);
    }

    const serverIndex = buildLocalIndex(tableName, serverItems);
    const previouslySyncedSet = knownSyncedKeys[tableName] || new Set<string>();
    const dirtySet = dirtyRecordKeys[tableName] || new Set<string>();

    await db.transaction('rw', table, async () => {
      const localItems = await table.toArray();
      const deleteIds: any[] = [];
      const deletedIdSet = new Set<any>();
      const remainingLocalItems: any[] = [];

      for (const lItem of localItems) {
        if (!lItem) continue;
        const k = getRecordCanonicalKey(tableName, lItem);
        if (!k) {
          remainingLocalItems.push(lItem);
          continue;
        }

        const deletedByTombstone = isRecordDeletedInMap(tableName, lItem, k, localDeletedRecords);
        if (deletedByTombstone) {
          if (lItem.id !== undefined) {
            deleteIds.push(lItem.id);
            deletedIdSet.add(lItem.id);
          }
          continue;
        }

        if (!serverKeyMap.has(k)) {
          const matchingServerItem = serverIndex.findMatch(lItem);
          if (matchingServerItem) {
            remainingLocalItems.push(lItem);
            continue;
          }

          const isLocallyDirty =
            dirtySet.has(k) ||
            (lItem.id !== undefined && dirtySet.has(String(lItem.id))) ||
            (hasPendingPush && dirtyTables.has(tableName));

          if (!isLocallyDirty && (previouslySyncedSet.has(k) || !isStartup)) {
            if (tableName !== 'accounts' && tableName !== 'fiscalYears' && lItem.id !== undefined) {
              deleteIds.push(lItem.id);
              deletedIdSet.add(lItem.id);
              continue;
            }
          } else if (isLocallyDirty) {
            hasUnsyncedLocalRecords = true;
          }
        }
        remainingLocalItems.push(lItem);
      }

      if (deleteIds.length > 0) {
        try {
          await table.bulkDelete(deleteIds);
        } catch {
          for (const did of deleteIds) {
            try { await table.delete(did); } catch {}
          }
        }
      }

      const localIndex = buildLocalIndex(tableName, remainingLocalItems);
      const toPut: any[] = [];
      const toAdd: any[] = [];
      const trackedKeys = new Set<string>(serverKeyMap.keys());
      for (const lItem of remainingLocalItems) {
        const lk = getRecordCanonicalKey(tableName, lItem);
        if (lk) trackedKeys.add(lk);
      }

      for (const sItem of serverItems) {
        const k = getRecordCanonicalKey(tableName, sItem);
        if (!k) continue;

        const existingLocal = localIndex.findMatch(sItem);
        if (existingLocal) {
          const sTime = getRecordTimestampMs(sItem);
          const lTime = getRecordTimestampMs(existingLocal);
          const isLocalSeed = Boolean(existingLocal._isDefaultSeed) || lTime <= 1000;
          const isServerSeed = Boolean(sItem._isDefaultSeed) || sTime <= 1000;
          const isLocalEdited =
            !isLocalSeed &&
            (isServerSeed ||
              ((dirtySet.has(k) || (existingLocal.id !== undefined && dirtySet.has(String(existingLocal.id)))) &&
                lTime > sTime));

          if (isLocalEdited) {
            hasUnsyncedLocalRecords = true;
          } else {
            const candidate = { ...sItem, id: existingLocal.id, _isDefaultSeed: false };
            if (JSON.stringify(existingLocal) !== JSON.stringify(candidate)) {
              toPut.push(candidate);
            }
          }
        } else {
          const conflict = sItem.id !== undefined && !deletedIdSet.has(sItem.id) ? localIndex.byId.get(sItem.id) : null;
          if (conflict && getRecordCanonicalKey(tableName, conflict) !== k) {
            const { id: _, ...withoutId } = sItem;
            toAdd.push({ ...withoutId, _isDefaultSeed: false });
          } else {
            toPut.push({ ...sItem, _isDefaultSeed: false });
          }
        }
      }

      if (toPut.length > 0) {
        try {
          await table.bulkPut(toPut);
        } catch {
          for (const rec of toPut) {
            try {
              await table.put(rec);
            } catch {
              try {
                const { id: _, ...withoutId } = rec;
                await table.add(withoutId);
              } catch {}
            }
          }
        }
      }

      if (toAdd.length > 0) {
        try {
          await table.bulkAdd(toAdd);
        } catch {
          for (const rec of toAdd) {
            try {
              await table.add(rec);
            } catch {}
          }
        }
      }

      knownSyncedKeys[tableName] = trackedKeys;
    });
  };

  await syncTableChronologically('orders', serverData.orders);
  await syncTableChronologically('journalVouchers', serverData.journalVouchers);
  await syncTableChronologically('customers', serverData.customers);
  await syncTableChronologically('categories', serverData.categories);
  await syncTableChronologically('menuItems', serverData.menuItems);
  await syncTableChronologically('cashClosures', serverData.cashClosures);
  await syncTableChronologically('kitchenProductions', serverData.kitchenProductions);
  await syncTableChronologically('inventoryTransactions', serverData.inventoryTransactions);
  await syncTableChronologically('rawMaterials', serverData.rawMaterials);
  await syncTableChronologically('productionRecipes', serverData.productionRecipes);
  await syncTableChronologically('bankAccounts', serverData.bankAccounts);
  await syncTableChronologically('persons', serverData.persons);
  await syncTableChronologically('cheques', serverData.cheques);
  await syncTableChronologically('accounts', serverData.accounts);
  await syncTableChronologically('fiscalYears', serverData.fiscalYears);
  await syncTableChronologically('appUsers', serverData.appUsers);

  // 10. Settings: compare timestamps so newest settings win, deduplicate singleton row, and protect bot credentials
  if (Array.isArray(serverData.settings) && serverData.settings.length > 0) {
    const s = parseDatesInItem(serverData.settings[0]);
    const allLocalSettings = await db.settings.toArray();
    if (allLocalSettings.length > 1) {
      const keepId = allLocalSettings[0].id || 1;
      for (const ls of allLocalSettings) {
        if (ls.id !== undefined && ls.id !== keepId) {
          await db.settings.delete(ls.id);
        }
      }
    }
    const localSetting: any = await db.settings.toCollection().first();
    if (localSetting?.id) {
      const sTime = getRecordTimestampMs(s);
      const lTime = getRecordTimestampMs(localSetting);
      const isLocalDefaultSeed = Boolean(localSetting._isDefaultSeed) || lTime <= 1000;

      // Preserve non-empty bot credentials from either side unless explicitly cleared
      const preserveBotFields = (target: any, fallback: any) => {
        if (!target || !fallback) return target;
        const copy = { ...target };
        for (const bf of ['baleBotToken', 'baleChatId', 'telegramBotToken', 'telegramChatId', 'logoUrl']) {
          if ((!copy[bf] || String(copy[bf]).trim() === '') && fallback[bf] && String(fallback[bf]).trim() !== '') {
            copy[bf] = fallback[bf];
          }
        }
        if (!copy.centralLicenseInfo && fallback.centralLicenseInfo) {
          copy.centralLicenseInfo = fallback.centralLicenseInfo;
        }
        return copy;
      };

      if (!isLocalDefaultSeed && dirtyTables.has('settings') && lTime >= sTime) {
        const mergedLocal = preserveBotFields(localSetting, s);
        if (JSON.stringify(mergedLocal) !== JSON.stringify(localSetting)) {
          await db.settings.update(localSetting.id, mergedLocal);
        }
        hasUnsyncedLocalRecords = true;
      } else {
        const safeS = preserveBotFields(s, localSetting);
        const candidate = { ...localSetting, ...safeS, id: localSetting.id, _isDefaultSeed: false };
        if (JSON.stringify(localSetting) !== JSON.stringify(candidate)) {
          await db.settings.update(localSetting.id, candidate);
        }
      }
    } else {
      await db.settings.put({ ...s, id: 1, _isDefaultSeed: false });
    }
  }

  // Also ensure any remaining local records in Dexie are de-inflated
  try {
    const localRepair = await repairExcessZeroInflationInDatabase();
    if (localRepair.modified) {
      hasUnsyncedLocalRecords = true;
    }
  } catch (e) {
    console.warn('Local Dexie de-inflation check warning:', e);
  }

  savePersistedKnownSyncedKeys();
  return { hasUnsyncedLocalRecords };
}

/**
 * Pulls the database state from the central server into local Dexie.
 */
export async function pullFromCentralServer(
  isStartup: boolean = false,
  bypassPushLock: boolean = false
): Promise<boolean> {
  if (isApplyingRemoteChange || isBulkMutationInProgress || isPullInFlight) return false;
  if (!bypassPushLock && isPushInFlight) return false;
  if (!isStartup && !bypassPushLock && (hasPendingPush || pendingForceOverwrite)) return false;

  const baseUrl = resolveEffectiveServerUrl();
  let token = await getAuthToken();
  if (!token) {
    token = await tryRefreshTerminalSessionIfAllowed(baseUrl);
    if (!token) return false;
  }

  isPullInFlight = true;
  currentSyncState.isSyncing = true;
  notifyListeners();

  try {
    let res = await fetchWithTimeout(`${baseUrl}/api/db/state`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      cache: 'no-store',
    }, 15000);

    if (res.status === 401) {
      const refreshed = await tryRefreshTerminalSessionIfAllowed(baseUrl);
      if (refreshed) {
        res = await fetchWithTimeout(`${baseUrl}/api/db/state`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${refreshed}`,
          },
          cache: 'no-store',
        }, 15000);
      }
    }

    if (!res.ok) {
      throw new Error(`پاسخ ناموفق سرور: ${res.status}`);
    }

    const payload = await res.json();
    updateServerTimeOffset(payload.serverTimeMs);

    // If a local write or bulk mutation started while fetch was in flight (and not bypassing for conflict merge), skip stale pull overwrite
    if (!isStartup && !bypassPushLock && (hasPendingPush || pendingForceOverwrite || isBulkMutationInProgress || isPushInFlight)) {
      return false;
    }

    if ((payload.ok || payload.data) && payload.data) {
      isApplyingRemoteChange = true;
      try {
        const mergeResult = await mergeServerDataIntoDexie(payload.data, isStartup);
        currentSyncState.localRevision = Number(payload.rev) || 1;
        currentSyncState.serverRevision = currentSyncState.localRevision;
        currentSyncState.lastSyncTime = new Date();
        currentSyncState.lastError = null;
        currentSyncState.isOnline = true;

        if (mergeResult.hasUnsyncedLocalRecords) {
          hasPendingPush = true;
        }
      } finally {
        isApplyingRemoteChange = false;
      }
      return true;
    }
    return false;
  } catch (err: any) {
    currentSyncState.lastError = err?.message || 'عدم دسترسی به سرور مرکزی';
    return false;
  } finally {
    isPullInFlight = false;
    currentSyncState.isSyncing = isPushInFlight;
    notifyListeners();

    // If a local change occurred while pull was in flight or unsynced local records were detected, push immediately!
    if (!bypassPushLock && (hasPendingPush || pendingForceOverwrite) && !isPushInFlight && !isBulkMutationInProgress) {
      setTimeout(() => {
        pushToCentralServer(pendingForceOverwrite);
      }, 20);
    }
  }
}

/**
 * Builds a compact delta payload (< 150 KB) when the full database exceeds Nginx's default 1MB body limit.
 * Because server.cjs and Tauri lib.rs merge incoming records by canonical key into central_db.json
 * and only remove records listed in deletedRecordsV3, sending recent/dirty records + core config tables
 * is 100% lossless and 50x faster over the network.
 */
function buildCompactDeltaPayload(fullData: any, ultraCompact: boolean = false): any {
  const nowMs = getNetworkNow();
  const windowMs = ultraCompact ? 48 * 3600 * 1000 : 14 * 24 * 3600 * 1000;
  const cutoffMs = nowMs - windowMs;
  const maxRecentCount = ultraCompact ? 100 : 250;

  const filterLargeTable = (tableName: string, arr: any[]) => {
    if (!Array.isArray(arr)) return [];
    const dirtySet = dirtyRecordKeys[tableName] || new Set<string>();
    const syncedSet = knownSyncedKeys[tableName] || new Set<string>();

    const recentSlice = arr.slice(-maxRecentCount);
    const recentKeys = new Set(recentSlice.map((it) => getRecordCanonicalKey(tableName, it)));

    return arr.filter((item) => {
      if (!item) return false;
      const k = getRecordCanonicalKey(tableName, item);
      if (dirtySet.has(k) || !syncedSet.has(k) || recentKeys.has(k)) return true;
      const ts = getRecordTimestampMs(item);
      return ts >= cutoffMs;
    });
  };

  const compactMenuItems = Array.isArray(fullData.menuItems)
    ? fullData.menuItems.map((m: any) => {
        if (!m) return m;
        const k = getRecordCanonicalKey('menuItems', m);
        const isDirty = dirtyRecordKeys['menuItems']?.has(k) || !knownSyncedKeys['menuItems']?.has(k);
        if (!isDirty && typeof m.image === 'string' && m.image.length > 1500) {
          const { image: _, ...rest } = m;
          return rest;
        }
        return m;
      })
    : [];

  return {
    ...fullData,
    orders: filterLargeTable('orders', fullData.orders),
    journalVouchers: filterLargeTable('journalVouchers', fullData.journalVouchers),
    inventoryTransactions: filterLargeTable('inventoryTransactions', fullData.inventoryTransactions),
    customers: ultraCompact ? filterLargeTable('customers', fullData.customers) : fullData.customers,
    menuItems: compactMenuItems,
    deletedRecordsV3: localDeletedRecords,
  };
}

/**
 * Pushes the local database state across all 16 tables (including deletedRecordsV3 tombstones and _updatedAtMs)
 * to the central server, and immediately applies the merged authoritative server state if returned.
 * Never drops a push if another sync is in flight — queues and executes immediately after.
 */
export async function pushToCentralServer(isInitialSeed: boolean = false): Promise<boolean> {
  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }

  if (isInitialSeed) {
    pendingForceOverwrite = true;
  }
  hasPendingPush = true;
  savePersistedDirtyState();

  // If a remote pull is currently applying changes, let pull's finally block trigger pushToCentralServer immediately after
  if (isApplyingRemoteChange || isPullInFlight) {
    return false;
  }

  if (isPushInFlight && activePushPromise) {
    if (isInitialSeed) {
      await activePushPromise.catch(() => false);
      return pushToCentralServer(true);
    }
    return activePushPromise;
  }

  isPushInFlight = true;
  currentSyncState.isSyncing = true;
  notifyListeners();

  activePushPromise = (async (): Promise<boolean> => {
    let pushedSuccessfully = false;
    let shouldRetryAfterConflict = false;
    const useForceOverwrite = isInitialSeed || pendingForceOverwrite;
    pendingForceOverwrite = false;
    const pushStartEpoch = localMutationEpoch;

    try {
      hasPendingPush = false;
      const baseUrl = resolveEffectiveServerUrl();
      const jsonString = await exportDB(false);
      const fullData = JSON.parse(jsonString);
      repairExcessZeroInflationOnDataObject(fullData, undefined, getNetworkNow() + 2000);
      fullData.deletedRecordsV3 = localDeletedRecords;

      const allTableNames = [
        'categories',
        'menuItems',
        'orders',
        'settings',
        'customers',
        'accounts',
        'bankAccounts',
        'persons',
        'journalVouchers',
        'cheques',
        'rawMaterials',
        'inventoryTransactions',
        'productionRecipes',
        'kitchenProductions',
        'cashClosures',
        'fiscalYears',
        'appUsers',
      ];
      let totalMeaningful = 0;
      for (const tName of allTableNames) {
        if (Array.isArray(fullData?.[tName])) {
          totalMeaningful += fullData[tName].length;
        }
      }
      const hasDeletions = Object.keys(localDeletedRecords).some(
        (k) => Object.keys(localDeletedRecords[k] || {}).length > 0
      );

      if (totalMeaningful === 0 && !hasDeletions && !useForceOverwrite) {
        clearDirtyStateAfterSuccessfulPush();
        await pullFromCentralServer(true, true);
        return true;
      }

      const clientRevBeforePush = currentSyncState.localRevision;
      let token = await getAuthToken();
      if (!token) {
        token = await tryRefreshTerminalSessionIfAllowed(baseUrl);
      }
      if (!token) {
        hasPendingPush = true;
        savePersistedDirtyState();
        return false;
      }

      // Send compact delta payload when DB > 1.5MB and dirty tracking is active; PostgreSQL upsert preserves all omitted rows
      const shouldUseCompact = !useForceOverwrite && clientRevBeforePush > 0 && jsonString.length > 1_500_000;
      const payloadData = shouldUseCompact ? buildCompactDeltaPayload(fullData, false) : fullData;

      const sendSyncRequest = async (authTok: string, dataBody: any) => {
        return await fetch(`${baseUrl}/api/db/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${authTok}`,
          },
          body: JSON.stringify({
            data: dataBody,
            isInitialSeed: useForceOverwrite,
            forceOverwrite: useForceOverwrite,
            clientRevision: currentSyncState.localRevision,
            timestamp: new Date(getNetworkNow()).toISOString(),
          }),
        });
      };

      let res = await sendSyncRequest(token, payloadData);

      if (res.status === 401) {
        const refreshed = await tryRefreshTerminalSessionIfAllowed(baseUrl);
        if (refreshed) {
          token = refreshed;
          res = await sendSyncRequest(refreshed, payloadData);
        }
        if (res.status === 401) {
          hasPendingPush = true;
          savePersistedDirtyState();
          currentSyncState.lastError = 'نیاز به ورود مجدد برای ثبت تغییرات روی سرور است.';
          return false;
        }
      }

      // Automatic fallback if upstream proxy returned 413 Payload Too Large
      if (res.status === 413) {
        const ultraCompactData = buildCompactDeltaPayload(fullData, true);
        res = await sendSyncRequest(token, ultraCompactData);
      }

      if (res.status === 409) {
        const result = await res.json().catch(() => ({}));
        console.warn('Sync Conflict (Outdated Client):', result.error || 'Server reset or updated');
        hasPendingPush = true;
        savePersistedDirtyState();
        const pulled = await pullFromCentralServer(false, true);
        if (pulled) {
          shouldRetryAfterConflict = true;
          currentSyncState.lastError = null;
        } else {
          currentSyncState.lastError = 'همگام‌سازی مجدد با سرور مرکزی در حال انجام است.';
        }
        return false;
      }

      if (!res.ok) {
        throw new Error(`خطای سرور: ${res.status}`);
      }

      const result = await res.json();
      updateServerTimeOffset(result.serverTimeMs);

      if (result.isOutdated) {
        hasPendingPush = true;
        savePersistedDirtyState();
        const pulled = await pullFromCentralServer(false, true);
        if (pulled) {
          shouldRetryAfterConflict = true;
        }
        return false;
      }

      if (result.ok) {
        const nextRev = Number(result.rev ?? result.state?.rev) || currentSyncState.localRevision + 1;
        currentSyncState.localRevision = nextRev;
        currentSyncState.serverRevision = nextRev;
        currentSyncState.lastSyncTime = new Date();
        currentSyncState.lastError = null;
        currentSyncState.isOnline = true;

        // Update knownSyncedKeys from fullData so we know all current local records are on the server
        for (const t of allTableNames) {
          if (t === 'settings') continue;
          if (Array.isArray(fullData[t])) {
            knownSyncedKeys[t] = new Set(
              fullData[t].filter(Boolean).map((item: any) => getRecordCanonicalKey(t, item)).filter(Boolean)
            );
          }
        }
        savePersistedKnownSyncedKeys();

        const hasNewerMutations =
          localMutationEpoch > pushStartEpoch || hasPendingPush || pendingForceOverwrite || isBulkMutationInProgress;

        // Only apply merged server data if no newer local write or bulk mutation occurred while push was in flight
        const mergedServerData = result.data || result.state?.data;
        if (result.merged && mergedServerData && !hasNewerMutations) {
          isApplyingRemoteChange = true;
          try {
            await mergeServerDataIntoDexie(mergedServerData, false);
          } finally {
            isApplyingRemoteChange = false;
          }
        }

        if (!hasNewerMutations) {
          clearDirtyStateAfterSuccessfulPush();
        } else {
          hasPendingPush = true;
          savePersistedDirtyState();
        }
        pushedSuccessfully = true;

        // Notify other tabs on the same browser immediately
        try {
          crossTabChannel?.postMessage({ type: 'DB_UPDATED', rev: nextRev });
        } catch {}

        return true;
      } else {
        throw new Error(result.error || 'خطا در ثبت داده‌ها روی سرور مرکزی');
      }
    } catch (err: any) {
      if (useForceOverwrite) {
        pendingForceOverwrite = true;
      }
      hasPendingPush = true;
      savePersistedDirtyState();
      currentSyncState.lastError = err?.message || 'عدم ارسال داده به سرور مرکزی';
      return false;
    } finally {
      isPushInFlight = false;
      activePushPromise = null;
      currentSyncState.isSyncing = isPullInFlight;
      notifyListeners();

      const hasMoreToPush = localMutationEpoch > pushStartEpoch || hasPendingPush || pendingForceOverwrite;
      if ((shouldRetryAfterConflict || (hasMoreToPush && pushedSuccessfully)) && !isBulkMutationInProgress) {
        setTimeout(() => {
          pushToCentralServer(pendingForceOverwrite);
        }, 25);
      }
    }
  })();

  return activePushPromise;
}

/**
 * Fast <1 KB settings push directly to POST /api/db/settings so setting changes apply immediately (<50ms)
 * without uploading/downloading the full ~5MB database. Falls back to pushToCentralServer if server lacks the route.
 */
export async function pushSettingsFast(settingsObj: Record<string, any>): Promise<boolean> {
  if (!settingsObj || typeof settingsObj !== 'object') return false;
  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }

  const baseUrl = resolveEffectiveServerUrl();
  let token = await getAuthToken();
  if (!token) {
    token = await tryRefreshTerminalSessionIfAllowed(baseUrl);
  }
  if (!token) {
    hasPendingPush = true;
    dirtyTables.add('settings');
    savePersistedDirtyState();
    return false;
  }

  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/api/db/settings`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          settings: settingsObj,
          clientRevision: currentSyncState.localRevision,
        }),
      },
      6000
    );

    if (res.status === 401) {
      const refreshed = await tryRefreshTerminalSessionIfAllowed(baseUrl);
      if (refreshed) {
        const retryRes = await fetchWithTimeout(
          `${baseUrl}/api/db/settings`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              Authorization: `Bearer ${refreshed}`,
            },
            body: JSON.stringify({
              settings: settingsObj,
              clientRevision: currentSyncState.localRevision,
            }),
          },
          6000
        );
        if (retryRes.ok) {
          const retryJson = await retryRes.json();
          updateServerTimeOffset(retryJson.serverTimeMs);
          const nextRev = Number(retryJson.rev) || currentSyncState.localRevision + 1;
          currentSyncState.localRevision = nextRev;
          currentSyncState.serverRevision = nextRev;
          currentSyncState.lastSyncTime = new Date();
          currentSyncState.lastError = null;
          currentSyncState.isOnline = true;
          delete dirtyRecordKeys['settings'];
          delete dirtyRecordsCache['settings'];
          dirtyTables.delete('settings');
          if (dirtyTables.size === 0 && Object.keys(dirtyRecordKeys).length === 0) {
            hasPendingPush = false;
            lastSuccessfulPushMs = getNetworkNow();
          }
          savePersistedDirtyState();
          notifyListeners();
          return true;
        }
      }
      hasPendingPush = true;
      dirtyTables.add('settings');
      savePersistedDirtyState();
      return false;
    }

    if (res.status === 404) {
      return await pushToCentralServer(false);
    }

    if (res.status === 409) {
      await pullFromCentralServer(false, true);
      return await pushToCentralServer(false);
    }

    if (!res.ok) {
      throw new Error(`خطای سرور: ${res.status}`);
    }

    const result = await res.json();
    updateServerTimeOffset(result.serverTimeMs);

    const nextRev = Number(result.rev) || currentSyncState.localRevision + 1;
    currentSyncState.localRevision = nextRev;
    currentSyncState.serverRevision = nextRev;
    currentSyncState.lastSyncTime = new Date();
    currentSyncState.lastError = null;
    currentSyncState.isOnline = true;

    delete dirtyRecordKeys['settings'];
    delete dirtyRecordsCache['settings'];
    dirtyTables.delete('settings');
    if (dirtyTables.size === 0 && Object.keys(dirtyRecordKeys).length === 0) {
      hasPendingPush = false;
      lastSuccessfulPushMs = getNetworkNow();
    }
    savePersistedDirtyState();

    try {
      crossTabChannel?.postMessage({ type: 'DB_UPDATED', rev: nextRev });
    } catch {}
    notifyListeners();
    return true;
  } catch (err: any) {
    hasPendingPush = true;
    dirtyTables.add('settings');
    savePersistedDirtyState();
    currentSyncState.lastError = err?.message || 'عدم ارسال تنظیمات به سرور مرکزی';
    notifyListeners();
    return false;
  }
}

/**
 * Triggers an immediate (30ms debounced) push to central server whenever a local user creates,
 * edits, or deletes any record.
 */
export function notifyDataChanged() {
  if (isApplyingRemoteChange) return;

  localMutationEpoch += 1;
  hasPendingPush = true;
  if (isBulkMutationInProgress) return;

  if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    if (!isBulkMutationInProgress) {
      pushToCentralServer(pendingForceOverwrite);
    }
  }, 30);
}

/**
 * Synchronously flushes cached dirty records & tombstones with fetch({ keepalive: true })
 * before the tab/window closes and clears the in-memory session token.
 */
export function flushPendingSyncOnClose(syncAuthToken?: string | null): void {
  try {
    const token = syncAuthToken || '';
    if (!token) return;
    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }

    const deltaPayload: Record<string, any> = {};
    let hasDelta = false;
    for (const [tableName, recMap] of Object.entries(dirtyRecordsCache)) {
      if (recMap && recMap.size > 0) {
        deltaPayload[tableName] = Array.from(recMap.values());
        hasDelta = true;
      }
    }
    const hasDeletions = Object.keys(localDeletedRecords).some(
      (k) => Object.keys(localDeletedRecords[k] || {}).length > 0
    );
    if (!hasDelta && !hasDeletions && !hasPendingPush) return;
    if (!hasDelta && !hasDeletions) {
      void pushToCentralServer(pendingForceOverwrite);
      return;
    }

    deltaPayload.deletedRecordsV3 = localDeletedRecords;
    const bodyStr = JSON.stringify({
      data: deltaPayload,
      isInitialSeed: false,
      forceOverwrite: false,
      clientRevision: currentSyncState.localRevision,
      timestamp: new Date(getNetworkNow()).toISOString(),
    });
    if (bodyStr.length > 60_000) {
      void pushToCentralServer(pendingForceOverwrite);
      return;
    }

    const baseUrl = resolveEffectiveServerUrl();
    fetch(`${baseUrl}/api/db/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: bodyStr,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // ignore close errors
  }
}

/**
 * Explicitly overwrites the central server database (used on Full Backup Restore or Factory Raw Reset),
 * clearing all deletion tombstones and advancing revision so all connected clients receive the exact new database state.
 */
export async function notifyRawResetToCentralServer(explicitFactoryReset: boolean = false): Promise<boolean> {
  if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
  clearAllDeletedRecordsOnRawReset();
  currentSyncState.isSyncing = true;
  notifyListeners();

  try {
    const baseUrl = resolveEffectiveServerUrl();
    const jsonString = await exportDB(false);
    const data = JSON.parse(jsonString);
    data.deletedRecords = {};
    data.deletedRecordsV3 = {};

    const headers = await buildAuthHeaders({
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    const res = await fetch(`${baseUrl}/api/db/raw-reset`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        data,
        explicitFactoryReset,
        timestamp: new Date().toISOString(),
      }),
    });

    if (res.ok) {
      const result = await res.json();
      const nextRev = Number(result.rev) || currentSyncState.localRevision + 1000;
      currentSyncState.localRevision = nextRev;
      currentSyncState.serverRevision = nextRev;
      currentSyncState.lastSyncTime = new Date();
      currentSyncState.lastError = null;
      currentSyncState.isOnline = true;
      try {
        crossTabChannel?.postMessage({ type: 'DB_UPDATED', rev: nextRev });
      } catch {}
      return true;
    } else {
      return await pushToCentralServer(true);
    }
  } catch (err: any) {
    console.warn('Central server raw-reset sync warning:', err);
    return await pushToCentralServer(true);
  } finally {
    currentSyncState.isSyncing = false;
    notifyListeners();
  }
}

export async function runServerAutoBackupCheck(force: boolean = false): Promise<void> {
  try {
    const baseUrl = resolveEffectiveServerUrl();
    const token = (await getAuthToken()) || (await tryRefreshTerminalSessionIfAllowed(baseUrl));
    if (!token) return;
    await fetch(`${baseUrl}/api/backup/run-auto`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ force }),
    });
  } catch {
    // ignore transient offline error
  }
}

/**
 * Returns current terminal node role: 'server' (Master Server / Host) or 'client' (LAN terminal)
 */
export function getNodeRole(): 'server' | 'client' {
  if (typeof window === 'undefined') return 'server';
  const locked = getLockedDesktopMode();
  if (locked) {
    try {
      window.localStorage.setItem('arka_node_role', locked);
    } catch {}
    return locked;
  }
  try {
    const saved = window.localStorage.getItem('arka_node_role');
    if (saved === 'server' || saved === 'client') return saved;
  } catch {
    // ignore
  }
  return 'server';
}

/**
 * Updates terminal node role in localStorage
 */
export function setNodeRole(role: 'server' | 'client') {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem('arka_node_role', role);
  } catch {
    // ignore
  }
}

/**
 * Detects local LAN IPv4 address directly inside browser / Tauri WebView using WebRTC ICE candidate discovery.
 */
export async function detectClientLanIpViaWebRTC(): Promise<string[]> {
  if (typeof window === 'undefined' || typeof RTCPeerConnection === 'undefined') {
    return [];
  }
  return new Promise((resolve) => {
    const ips = new Set<string>();
    let resolved = false;

    const finish = () => {
      if (resolved) return;
      resolved = true;
      try {
        pc1.close();
      } catch {}
      try {
        pc2.close();
      } catch {}
      resolve(Array.from(ips));
    };

    const timer = setTimeout(finish, 900);

    const parseCandidate = (candStr: string) => {
      const match = candStr.match(
        /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/
      );
      if (match && match[0] && !match[0].startsWith('172.17.') && !match[0].startsWith('172.18.')) {
        ips.add(match[0]);
      }
    };

    let pc1: RTCPeerConnection;
    let pc2: RTCPeerConnection;
    try {
      pc1 = new RTCPeerConnection({ iceServers: [] });
      pc2 = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });

      pc1.onicecandidate = (e) => {
        if (e.candidate && e.candidate.candidate) {
          parseCandidate(e.candidate.candidate);
        }
      };
      pc2.onicecandidate = (e) => {
        if (e.candidate && e.candidate.candidate) {
          parseCandidate(e.candidate.candidate);
        }
      };

      pc1.createDataChannel('arka_probe');
      pc2.createDataChannel('arka_probe2');

      pc1.createOffer().then((offer) => pc1.setLocalDescription(offer)).catch(() => {});
      pc2.createOffer().then((offer) => pc2.setLocalDescription(offer)).catch(() => {});
    } catch {
      clearTimeout(timer);
      resolve([]);
    }
  });
}

/**
 * Fetches network info (Platform: Linux vs Windows, Real IP, Port configured in Linux or Windows, Hostname, Custom Domain).
 * Automatically prioritizes current origin on Linux/Web so Linux server settings are detected immediately.
 */
export async function fetchServerNetworkInfo(customUrl?: string): Promise<{
  ok: boolean;
  hostname?: string;
  platform?: string;
  isLinuxServer?: boolean;
  isTauriApp?: boolean;
  port?: number;
  localIps?: string[];
  primaryUrl?: string;
  customDomain?: string;
  domainUrl?: string;
  isServerRunning?: boolean;
  rev?: number;
}> {
  const isTauri = isTauriEnvironment();
  const candidates: string[] = [];

  if (customUrl) {
    candidates.push(customUrl.trim().replace(/\/+$/, ''));
  } else {
    const origin =
      typeof window !== 'undefined' && window.location.origin && !window.location.origin.startsWith('tauri:')
        ? window.location.origin.replace(/\/+$/, '')
        : '';

    // If running in browser (e.g. Linux server or web client), check window.location.origin FIRST and skip slow localhost fallbacks
    if (!isTauri && origin) {
      candidates.push(origin);
    }
    if (currentSyncState.serverUrl && !currentSyncState.serverUrl.startsWith('tauri:')) {
      const sUrl = currentSyncState.serverUrl.trim().replace(/\/+$/, '');
      if (isTauri || (!sUrl.includes('localhost') && !sUrl.includes('127.0.0.1')) || origin.includes('localhost') || origin.includes('127.0.0.1')) {
        candidates.push(sUrl);
      }
    }
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem('arka_server_url') : null;
    if (saved && !saved.startsWith('tauri:')) {
      const savedClean = saved.trim().replace(/\/+$/, '');
      if (isTauri || (!savedClean.includes('localhost') && !savedClean.includes('127.0.0.1')) || origin.includes('localhost') || origin.includes('127.0.0.1')) {
        candidates.push(savedClean);
      }
    }
    if (isTauri) {
      const savedPort = (typeof window !== 'undefined' && window.localStorage.getItem('arka_server_port')) || '4040';
      candidates.push(`http://127.0.0.1:${savedPort}`);
      candidates.push('http://127.0.0.1:4040');
      candidates.push('http://localhost:4040');
      candidates.push('http://127.0.0.1:80');
      candidates.push('http://127.0.0.1:3000');
    }
  }

  const uniqueCandidates = Array.from(new Set(candidates)).filter(Boolean);
  const probeTimeoutMs = isTauri ? 800 : 1200;

  for (const target of uniqueCandidates) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), probeTimeoutMs);
      const headers = await buildAuthHeaders({ Accept: 'application/json' });
      const res = await fetch(`${target}/api/network/info`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) continue;
        const data = await res.json();
        if (data && data.ok) {
          const isLinux = data.platform === 'linux' || Boolean(data.isLinuxServer);
          // If accessed in browser on default port 80/443 (window.location.port === '') or server reports publicPort 80, reflect port 80 accurately
          const browserImplicitPort =
            typeof window !== 'undefined' && !isTauri && window.location.port === ''
              ? 80
              : typeof window !== 'undefined' && !isTauri && Number(window.location.port) > 0
              ? Number(window.location.port)
              : 0;
          const detectedPort =
            Number(
              browserImplicitPort === 80
                ? 80
                : data.publicPort || browserImplicitPort || data.port
            ) || (isLinux ? 80 : 4040);

          if (typeof window !== 'undefined' && detectedPort) {
            try {
              window.localStorage.setItem('arka_server_port', String(detectedPort));
            } catch {}
          }

          if (getNodeRole() === 'server') {
            currentSyncState.serverUrl = target;
            currentSyncState.isOnline = true;
            currentSyncState.serverPlatform = data.platform;
            currentSyncState.serverPort = detectedPort;
            notifyListeners();
          }

          // If accessed via browser on a domain or IP not in localIps, ensure current hostname is included
          const ipsList: string[] = Array.isArray(data.localIps) ? [...data.localIps] : [];
          if (
            typeof window !== 'undefined' &&
            window.location.hostname &&
            window.location.hostname !== 'localhost' &&
            window.location.hostname !== '127.0.0.1' &&
            !window.location.hostname.includes('tauri') &&
            /^\d+\.\d+\.\d+\.\d+$/.test(window.location.hostname) &&
            !ipsList.includes(window.location.hostname)
          ) {
            ipsList.unshift(window.location.hostname);
          }

          const formatIpUrl = (ip: string, portNum: number) =>
            portNum === 80 ? `http://${ip}` : portNum === 443 ? `https://${ip}` : `http://${ip}:${portNum}`;

          const effectivePrimaryUrl =
            ipsList.length > 0 ? formatIpUrl(ipsList[0], detectedPort) : data.primaryUrl || `${target}`;

          return {
            ...data,
            port: detectedPort,
            localIps: ipsList,
            primaryUrl: effectivePrimaryUrl,
            isLinuxServer: isLinux,
            isTauriApp: isTauri,
            isServerRunning: true,
          };
        }
      }
    } catch {
      // try next candidate
    }
  }

  // Fallback if backend /api/network/info is unreachable
  const webrtcIps = await detectClientLanIpViaWebRTC();
  const savedLanIp = typeof window !== 'undefined' ? window.localStorage.getItem('arka_server_lan_ip') : null;
  const savedDomain = typeof window !== 'undefined' ? window.localStorage.getItem('arka_server_domain') : null;
  const savedPort = Number((typeof window !== 'undefined' && window.localStorage.getItem('arka_server_port')) || 4040) || 4040;

  const resolvedIps = Array.from(
    new Set([...(savedLanIp ? [savedLanIp] : []), ...webrtcIps])
  ).filter(Boolean);

  const bestIp = resolvedIps.length > 0 ? resolvedIps[0] : '';

  return {
    ok: resolvedIps.length > 0,
    hostname: isTauri ? 'سرور ویندوز (تائوری)' : 'سیستم محلی',
    platform: isTauri ? 'win32' : 'unknown',
    isLinuxServer: false,
    isTauriApp: isTauri,
    port: savedPort,
    localIps: resolvedIps,
    primaryUrl: bestIp ? `http://${bestIp}:${savedPort}` : `http://localhost:${savedPort}`,
    customDomain: savedDomain || '',
    domainUrl: savedDomain ? (savedDomain.startsWith('http') ? savedDomain : `http://${savedDomain}:${savedPort}`) : '',
    isServerRunning: false,
  };
}

/**
 * Tests connection to a potential server URL with clear Persian error messages
 */
export async function testServerConnection(url: string): Promise<{ ok: boolean; rev?: number; error?: string }> {
  const cleanUrl = url.trim().replace(/\/+$/, '');
  if (!cleanUrl) {
    return { ok: false, error: 'آدرس سرور وارد نشده است.' };
  }
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    const headers = await buildAuthHeaders({ Accept: 'application/json' });
    const res = await fetch(`${cleanUrl}/api/db/version`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (res.ok) {
      const data = await res.json();
      return { ok: true, rev: data.rev };
    }
    return { ok: false, error: `پاسخ ناموفق از سرور مقصد (کد وضعیت خطا: ${res.status} ${res.statusText})` };
  } catch (err: any) {
    if (err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('abort')) {
      return {
        ok: false,
        error: 'پاسخی از این آدرس دریافت نشد (Timeout). لطفاً مطمئن شوید سرویس سرور روشن است و پورت انتخابی در فایروال باز می‌باشد.',
      };
    }
    if (
      String(err?.message || '').toLowerCase().includes('failed to fetch') ||
      String(err?.message || '').toLowerCase().includes('networkerror')
    ) {
      return {
        ok: false,
        error: 'ارتباط شبکه با سرور برقرار نشد (Connection Refused). ممکن است آدرس آی‌پی یا پورت اشتباه باشد یا فایروال مانع ارتباط شده باشد.',
      };
    }
    return { ok: false, error: err?.message || 'امکان برقراری ارتباط با این آدرس وجود ندارد.' };
  }
}

/**
 * Protective Database Pre-Switch Snapshot
 */
export async function createSafetyBackupBeforeRoleSwitch(): Promise<{
  ok: boolean;
  timestamp: string;
  counts: Record<string, number>;
  backupJson: string;
}> {
  try {
    const backupJson = await exportDB();
    const parsed = JSON.parse(backupJson);
    const counts = {
      orders: Array.isArray(parsed.orders) ? parsed.orders.length : 0,
      categories: Array.isArray(parsed.categories) ? parsed.categories.length : 0,
      menuItems: Array.isArray(parsed.menuItems) ? parsed.menuItems.length : 0,
      customers: Array.isArray(parsed.customers) ? parsed.customers.length : 0,
      journalVouchers: Array.isArray(parsed.journalVouchers) ? parsed.journalVouchers.length : 0,
    };

    const timestamp = new Date().toISOString();
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('arka_pre_role_switch_backup', backupJson);
        window.localStorage.setItem('arka_pre_role_switch_backup_time', timestamp);
      } catch {
        // ignore storage quota limit
      }
    }

    return {
      ok: true,
      timestamp,
      counts,
      backupJson,
    };
  } catch (err: any) {
    console.error('Safety backup failed:', err);
    return {
      ok: false,
      timestamp: new Date().toISOString(),
      counts: {},
      backupJson: '',
    };
  }
}

/**
 * Hard cache refresh: unregisters service workers and clears caches so new software code is loaded immediately.
 */
export async function clearCacheAndHardReload() {
  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const registration of registrations) {
        await registration.unregister();
      }
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      for (const key of keys) {
        await caches.delete(key);
      }
    }
  } catch {
    // ignore
  }
  window.location.reload();
}

/**
 * Sends request to server to save a custom port configuration (and updates Tauri local port URL if applicable)
 */
export async function updateServerPort(port: number): Promise<{ ok: boolean; message?: string; error?: string }> {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem('arka_server_port', String(port));
    } catch {}
  }
  try {
    const target = currentSyncState.serverUrl || 'http://127.0.0.1:4040';
    const headersPort = await buildAuthHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch(`${target}/api/network/set-port`, {
      method: 'POST',
      headers: headersPort,
      body: JSON.stringify({ port }),
    });
    if (res.ok) {
      const data = await res.json();
      if (isTauriEnvironment() && getNodeRole() === 'server') {
        const newUrl = `http://127.0.0.1:${port}`;
        currentSyncState.serverUrl = newUrl;
        try {
          window.localStorage.setItem('arka_server_url', newUrl);
        } catch {}
        notifyListeners();
      }
      return { ok: true, message: data.message || `پورت سرور روی ${port} ذخیره و فعال شد.` };
    }
    const err = await res.json().catch(() => ({}));
    return { ok: false, error: err.error || 'خطا در ثبت پورت.' };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'ارتباط با سرور امکان‌پذیر نیست.' };
  }
}

/**
 * Sends request to server to save a custom domain configuration
 */
export async function updateServerDomain(domain: string): Promise<{ ok: boolean; message?: string; error?: string }> {
  const cleanDomain = domain.trim();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem('arka_server_domain', cleanDomain);
    } catch {}
  }
  try {
    const target = currentSyncState.serverUrl || 'http://127.0.0.1:4040';
    const headersDomain = await buildAuthHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch(`${target}/api/network/set-domain`, {
      method: 'POST',
      headers: headersDomain,
      body: JSON.stringify({ domain: cleanDomain }),
    });
    if (res.ok) {
      const data = await res.json();
      return { ok: true, message: data.message || 'دامنه سرور ثبت گردید.' };
    }
    const err = await res.json().catch(() => ({}));
    return { ok: false, error: err.error || 'خطا در ثبت دامنه سرور.' };
  } catch {
    return { ok: true, message: 'دامنه در تنظیمات این سیستم ذخیره شد.' };
  }
}

/**
 * Stores preferred manual server LAN IP in localStorage
 */
export function saveServerLanIpPreference(ip: string) {
  if (typeof window === 'undefined') return;
  try {
    const cleanIp = ip.trim();
    if (cleanIp) {
      window.localStorage.setItem('arka_server_lan_ip', cleanIp);
    } else {
      window.localStorage.removeItem('arka_server_lan_ip');
    }
  } catch {}
}

/**
 * Triggers an immediate automatic server-side backup into the default backup folder
 * (Windows: Documents\Arka_POS_Backups and data\backups; Linux: data/backups) when the window/app closes.
 */
export function triggerCloseAutoBackup(syncAuthToken?: string | null): void {
  try {
    const baseUrl = resolveEffectiveServerUrl();
    const endpoint = `${baseUrl}/api/db/backup-on-close`;
    const body = JSON.stringify({
      reason: 'app_close',
      timestamp: new Date().toISOString(),
    });
    if (syncAuthToken) {
      fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${syncAuthToken}`,
        },
        body,
        keepalive: true,
      }).catch(() => {});
      return;
    }
    getAuthToken()
      .then((token) => {
        if (!token) return;
        fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body,
          keepalive: true,
        }).catch(() => {});
      })
      .catch(() => {});
  } catch {
    // ignore close errors
  }
}

