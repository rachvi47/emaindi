// offline.js - per-account IndexedDB store for the FULL chat history and media on this device.
// Firestore keeps only the last 7 days (expireAt + TTL). Everything older lives here (and later in the Google Drive backup).
const DB_NAME = "emaindi-offline-v1";
const DB_VERSION = 1;
// CHANGED: these used to be 200 messages / 20 MB per chat and 2000 messages / 50 MB per account,
// which would have thrown away old history. Raised so history is kept. Oldest messages are only evicted past these limits.
const MAX_MESSAGES_PER_CHAT = 100000;
const MAX_CHAT_CACHE_BYTES = 400 * 1024 * 1024;
const MAX_ACCOUNT_CACHE_BYTES = 1024 * 1024 * 1024;
const MAX_ACCOUNT_CACHE_MESSAGES = 300000;

let dbPromise, persistAsked = false;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("messages")) {
        const store = db.createObjectStore("messages", {keyPath: "key"});
        store.createIndex("chatKey", "chatKey", {unique: false});
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Could not open offline storage"));
    req.onblocked = () => console.warn("Offline storage upgrade is blocked by another tab.");
  });
  return dbPromise;
}

// NEW: ask the browser not to clear this storage when the device runs low on space (best effort, the browser may say no)
function askPersist() {
  if (persistAsked) return;
  persistAsked = true;
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) {}
}

const chatKey = (uid, cid) => uid + "::" + cid;
const timestampMs = (v) => v && typeof v.toMillis === "function" ? v.toMillis() : Number(v || 0);
const timestamp = (n) => n ? {toMillis: () => n} : null;
// cheap size estimate (the old code stringified every message on every save, which is slow with thousands of messages)
const sizeOf = (m) => 400 + String(m.text || "").length + (m.img ? m.img.length : 0) + (m.audio ? m.audio.length : 0);

export async function readChatMessages(uid, cid) {
  if (!uid || !cid || !("indexedDB" in window)) return [];
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readonly");
    const req = tx.objectStore("messages").index("chatKey").getAll(chatKey(uid, cid));
    req.onsuccess = () => {
      // CHANGED: expireAt is stored as plain milliseconds (expireAtMs) and restored the same way as createdAt
      const rows = (req.result || []).map(({key, chatKey: ck, createdAtMs, expireAtMs, updatedAtMs, ...m}) => ({...m, createdAt: timestamp(createdAtMs), ...(expireAtMs ? {expireAt: timestamp(expireAtMs)} : {}), ...(updatedAtMs ? {updatedAt: timestamp(updatedAtMs)} : {})}));
      rows.sort((a, b) => timestampMs(a.createdAt) - timestampMs(b.createdAt));
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
}

// Replaces this chat's stored messages with the list you pass (chat.js passes the full local history).
export async function saveChatMessages(uid, cid, messages) {
  if (!uid || !cid || !("indexedDB" in window)) return;
  askPersist();
  const ordered = [...messages].sort((a, b) => timestampMs(a.createdAt) - timestampMs(b.createdAt));
  const selected = ordered.slice(-MAX_MESSAGES_PER_CHAT);
  // Keep the newest messages that fit in the per-chat size budget (media counts toward it).
  let bytes = 0;
  const bounded = [];
  for (let i = selected.length - 1; i >= 0; i--) {
    const m = selected[i], rowBytes = sizeOf(m);
    if (bounded.length && bytes + rowBytes > MAX_CHAT_CACHE_BYTES) continue;
    const {createdAt, expireAt, updatedAt, ...plain} = m;
    bounded.push({key: uid + "::" + cid + "::" + m.id, chatKey: chatKey(uid, cid), createdAtMs: timestampMs(createdAt), expireAtMs: timestampMs(expireAt), updatedAtMs: timestampMs(updatedAt), ...plain});
    bytes += rowBytes;
  }
  bounded.reverse();
  const keep = new Set(bounded.map((r) => r.key));
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    // CHANGED: write the rows first, then delete only the rows that are no longer in the list
    // (the old code deleted every row of the chat and re-wrote them all, so an interrupted save could lose history)
    bounded.forEach((row) => store.put(row));
    const req = store.index("chatKey").openKeyCursor(IDBKeyRange.only(chatKey(uid, cid)));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (!keep.has(cursor.primaryKey)) store.delete(cursor.primaryKey);
      cursor.continue();
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error("Could not save offline messages"));
    tx.onabort = () => reject(tx.error || new Error("Offline message cache was aborted"));
  });
  await enforceAccountBudget(uid, db);
}

// NEW: adds messages this device does not have yet and NEVER overwrites or deletes anything.
// Used when only a few messages of a chat are fetched (for example call lines for the Calls tab).
// These rows are flagged partial so chat.js does not mistake them for a complete sync of the chat.
export async function mergeChatMessages(uid, cid, messages) {
  if (!uid || !cid || !messages || !messages.length || !("indexedDB" in window)) return;
  askPersist();
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    const kr = store.index("chatKey").getAllKeys(IDBKeyRange.only(chatKey(uid, cid)));
    kr.onsuccess = () => {
      const have = new Set(kr.result || []);
      for (const m of messages) {
        const key = uid + "::" + cid + "::" + m.id;
        if (have.has(key)) continue;
        const {createdAt, expireAt, updatedAt, ...plain} = m;
        store.put({key, chatKey: chatKey(uid, cid), createdAtMs: timestampMs(createdAt), expireAtMs: timestampMs(expireAt), updatedAtMs: timestampMs(updatedAt), ...plain, partial: true});
      }
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error("Could not merge offline messages"));
    tx.onabort = () => reject(tx.error || new Error("Offline merge was aborted"));
  });
}

async function enforceAccountBudget(uid, db) {
  await new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    const req = store.openCursor();
    const rows = [];
    let total = 0;
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        const row = cursor.value;
        if (row.key.startsWith(uid + "::")) {
          const size = sizeOf(row);
          rows.push({key: row.key, size, createdAtMs: row.createdAtMs || 0, pending: !!row.pending});
          total += size;
        }
        cursor.continue();
        return;
      }
      let count = rows.length;
      if (total <= MAX_ACCOUNT_CACHE_BYTES && count <= MAX_ACCOUNT_CACHE_MESSAGES) return;   // nothing to trim
      rows.sort((a, b) => a.createdAtMs - b.createdAtMs);
      for (const row of rows) {
        if (total <= MAX_ACCOUNT_CACHE_BYTES && count <= MAX_ACCOUNT_CACHE_MESSAGES) break;
        if (row.pending) continue; // never evict a message Firestore has not acknowledged yet
        store.delete(row.key);
        total -= row.size; count--;
      }
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error("Could not trim offline cache"));
  });
}

export async function clearAccountOfflineMessages(uid) {
  if (!uid || !("indexedDB" in window)) return;
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (cursor.value.key.startsWith(uid + "::")) cursor.delete();
      cursor.continue();
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// NEW: removes one chat's messages from this device (used when the user deletes or clears a chat)
export async function clearChatOfflineMessages(uid, cid) {
  if (!uid || !cid || !("indexedDB" in window)) return;
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    const req = store.index("chatKey").openKeyCursor(IDBKeyRange.only(chatKey(uid, cid)));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// NEW (backup): every stored row of this account, as plain objects (used to build the encrypted Google Drive backup)
export async function exportAccountRows(uid) {
  if (!uid || !("indexedDB" in window)) return [];
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readonly");
    const out = [];
    const req = tx.objectStore("messages").openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (cursor.value.key.startsWith(uid + "::")) out.push(cursor.value);
      cursor.continue();
    };
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
  });
}

// NEW (backup): puts rows from a backup back on this device. Rows that are already here are never overwritten.
export async function importAccountRows(uid, rows) {
  if (!uid || !rows || !rows.length || !("indexedDB" in window)) return 0;
  askPersist();
  const db = await openDB();
  let added = 0;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    const kr = store.getAllKeys();
    kr.onsuccess = () => {
      const have = new Set(kr.result || []);
      for (const row of rows) {
        if (!row || typeof row.key !== "string" || !row.key.startsWith(uid + "::") || have.has(row.key)) continue;
        store.put(row); added++;
      }
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error("Could not restore messages"));
    tx.onabort = () => reject(tx.error || new Error("Restore was aborted"));
  });
  return added;
}

export async function offlineStorageEstimate() {
  if (!navigator.storage || !navigator.storage.estimate) return null;
  return navigator.storage.estimate();
}

export async function offlineCacheStats(uid) {
  if (!uid || !("indexedDB" in window)) return {count: 0, bytes: 0};
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("messages", "readonly");
    const req = tx.objectStore("messages").index("chatKey").openCursor();
    let count = 0, bytes = 0;
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (cursor.value.key.startsWith(uid + "::")) {
        count++;
        bytes += sizeOf(cursor.value);
      }
      cursor.continue();
    };
    tx.oncomplete = () => resolve({count, bytes});
    tx.onerror = () => reject(tx.error);
  });
}
