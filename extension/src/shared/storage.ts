import type {
  DownloadHistoryEntry,
  MediaGroup,
  PersistedJob,
  SmartNamingRule,
  UserSettings
} from "./types.js";

export const CURRENT_SCHEMA_VERSION = 2;

export const DEFAULT_SETTINGS: UserSettings = {
  theme: "system",
  defaultContainer: "mp4",
  backend: "auto",
  minSizeBytes: 512 * 1024,
  maxConcurrentDownloads: 3,
  segmentConcurrency: 4,
  bandwidthCapBps: null,
  smartNamingEnabled: true,
  saveAsPrompt: false,
  recordPrivateMedia: false,
  maxHistoryEntries: 500,
  sidekickEnabled: false,
  defaultAction: "download",
  defaultActionByHost: {},
  preferredQuality: 1080
};

export async function runMigrations(): Promise<void> {
  const data = await browser.storage.local.get(["schemaVersion", "settings", "smartNamingRules", "blacklist", "queue"]);
  const current = typeof data.schemaVersion === "number" ? data.schemaVersion : 0;

  if (current < 1) {
    const mergedSettings: UserSettings = {
      ...DEFAULT_SETTINGS,
      ...(typeof data.settings === "object" && data.settings ? data.settings : {})
    };
    await browser.storage.local.set({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      settings: mergedSettings,
      smartNamingRules: Array.isArray(data.smartNamingRules) ? data.smartNamingRules : [],
      blacklist: Array.isArray(data.blacklist) ? data.blacklist : [],
      queue: Array.isArray(data.queue) ? data.queue : []
    });
  }

  if (current >= 1 && current < 2) {
    // v2 raised the default minimum media size from 50 KB to 512 KB; keep a value the user chose.
    const settings = typeof data.settings === "object" && data.settings ? (data.settings as Partial<UserSettings>) : {};
    const patch = settings.minSizeBytes === 50 * 1024 ? { minSizeBytes: DEFAULT_SETTINGS.minSizeBytes } : {};
    await browser.storage.local.set({ schemaVersion: CURRENT_SCHEMA_VERSION, settings: { ...settings, ...patch } });
  }
}

export async function getSettings(): Promise<UserSettings> {
  const { settings } = await browser.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings ?? {}) };
}

export async function saveSettings(partial: Partial<UserSettings>): Promise<UserSettings> {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await browser.storage.local.set({ settings: next });
  return next;
}

export async function getSmartNamingRules(): Promise<SmartNamingRule[]> {
  const { smartNamingRules } = await browser.storage.local.get("smartNamingRules");
  return Array.isArray(smartNamingRules) ? smartNamingRules : [];
}

export async function saveSmartNamingRules(rules: SmartNamingRule[]): Promise<void> {
  await browser.storage.local.set({ smartNamingRules: rules });
}

export async function getBlacklist(): Promise<string[]> {
  const { blacklist } = await browser.storage.local.get("blacklist");
  return Array.isArray(blacklist) ? blacklist : [];
}

export async function addToBlacklist(pattern: string): Promise<string[]> {
  const list = await getBlacklist();
  if (!list.includes(pattern)) {
    list.push(pattern);
    await browser.storage.local.set({ blacklist: list });
  }
  return list;
}

export async function getPersistedQueue(): Promise<PersistedJob[]> {
  const { queue } = await browser.storage.local.get("queue");
  return Array.isArray(queue) ? queue : [];
}

export async function savePersistedQueue(queue: PersistedJob[]): Promise<void> {
  await browser.storage.local.set({ queue });
}

export async function getSessionTabMedia(): Promise<Record<number, MediaGroup[]>> {
  const { tabMedia } = await browser.storage.session.get("tabMedia");
  return (tabMedia as Record<number, MediaGroup[]>) ?? {};
}

export async function saveSessionTabMedia(tabMedia: Record<number, MediaGroup[]>): Promise<void> {
  await browser.storage.session.set({ tabMedia });
}

// --- IndexedDB History Store ---

const DB_NAME = "VideoDownloadSidekickDB";
const DB_VERSION = 1;
const HISTORY_STORE = "history";

function openHistoryDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HISTORY_STORE)) {
        const store = db.createObjectStore(HISTORY_STORE, { keyPath: "id" });
        store.createIndex("finishedAt", "finishedAt");
        store.createIndex("domain", "domain");
        store.createIndex("status", "status");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function addHistoryEntry(entry: DownloadHistoryEntry, maxEntries = 500): Promise<void> {
  const db = await openHistoryDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(HISTORY_STORE, "readwrite");
    const store = tx.objectStore(HISTORY_STORE);
    store.put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  // Enforce cap
  const entries = await listHistoryEntries();
  if (entries.length > maxEntries) {
    const toDelete = entries.slice(maxEntries);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(HISTORY_STORE, "readwrite");
      const store = tx.objectStore(HISTORY_STORE);
      for (const old of toDelete) {
        store.delete(old.id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

export async function listHistoryEntries(): Promise<DownloadHistoryEntry[]> {
  const db = await openHistoryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HISTORY_STORE, "readonly");
    const store = tx.objectStore(HISTORY_STORE);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result as DownloadHistoryEntry[]).sort((a, b) => b.finishedAt - a.finishedAt);
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function removeHistoryEntry(id: string): Promise<void> {
  const db = await openHistoryDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(HISTORY_STORE, "readwrite");
    tx.objectStore(HISTORY_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearHistory(): Promise<void> {
  const db = await openHistoryDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(HISTORY_STORE, "readwrite");
    tx.objectStore(HISTORY_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
