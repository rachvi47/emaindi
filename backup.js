// backup.js - encrypted backup of the full chat history on this device to the user's own Google Drive.
//
// How it works
//  * Everything is stored in Drive's hidden "appDataFolder": only this app can see it, it never shows up in the user's Drive.
//  * The user chooses a backup PIN. The PIN becomes an AES-256 key (PBKDF2). Files are compressed, then encrypted ON THIS DEVICE
//    before upload, so neither Google nor the app owner can read them. A forgotten PIN means the backup cannot be restored.
//  * One small plain file (meta.json) holds the salt and a PIN check. Chat history goes into c_<chatId>_<n>.bin files (about 2 MB each).
//  * Backups are incremental: only chat files that changed are uploaded.
//  * A backup never shrinks what is already on Drive: before a changed chat is uploaded, it is merged with the copy on Drive.
//
// A web page cannot run in the background, so the backup runs when the app is opened (if a Google session is still valid)
// or when the user taps "Back up now". The Android app will be able to do real background backups later.
import {exportAccountRows, importAccountRows, offlineCacheStats} from "./offline.js";

// >>> PASTE YOUR OWN VALUE HERE <<<
// Google Cloud Console -> APIs & Services -> Credentials -> your "Web client" -> copy the Client ID.
export const GOOGLE_CLIENT_ID = "PASTE_YOUR_WEB_CLIENT_ID.apps.googleusercontent.com";

const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const PBKDF_ITER = 310000, PART_BYTES = 2 * 1024 * 1024, DAY = 864e5;
const te = new TextEncoder(), td = new TextDecoder();

export class BackupError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }
const err = (code, msg) => new BackupError(code, msg);

const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const formatBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");

/* ---------- small private database for this feature (the key is stored as a non-extractable CryptoKey) ---------- */
let sdbP;
const sdb = () => sdbP || (sdbP = new Promise((res, rej) => {
  const r = indexedDB.open("emaindi-backup", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("s");
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
}));
async function getState(uid) { const d = await sdb(); return new Promise((res, rej) => { const q = d.transaction("s").objectStore("s").get(uid); q.onsuccess = () => res(q.result || null); q.onerror = () => rej(q.error); }); }
async function setState(uid, v) { const d = await sdb(); return new Promise((res, rej) => { const t = d.transaction("s", "readwrite"); t.objectStore("s").put(v, uid); t.oncomplete = res; t.onerror = () => rej(t.error); }); }
async function clearState(uid) { const d = await sdb(); return new Promise((res, rej) => { const t = d.transaction("s", "readwrite"); t.objectStore("s").delete(uid); t.oncomplete = res; t.onerror = () => rej(t.error); }); }

export async function status(uid) {
  let s = null; try { s = await getState(uid); } catch (e) {}
  return {configured: !!(s && s.key), lastOk: (s && s.lastOk) || 0, lastErr: (s && s.lastErr) || "", lastBytes: (s && s.lastBytes) || 0, lastChats: (s && s.lastChats) || 0, email: (s && s.email) || ""};
}

/* ---------- Google sign-in (token lives about an hour; kept for this browser tab only) ---------- */
let memTok = null;
function readTok() { try { const t = memTok || JSON.parse(sessionStorage.getItem("gdTok") || "null"); return t && t.exp > Date.now() + 60000 ? t : null; } catch (e) { return null; } }
export const hasToken = () => !!readTok();
function dropTok() { memTok = null; try { sessionStorage.removeItem("gdTok"); } catch (e) {} }
function loadGis() {
  return new Promise((res, rej) => {
    if (window.google && google.accounts && google.accounts.oauth2) return res();
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client"; s.async = true;
    s.onload = res; s.onerror = () => rej(err("offline", "Could not load Google sign-in. Check your internet."));
    document.head.appendChild(s);
  });
}
async function getToken(email, interactive) {
  const t = readTok(); if (t) return t.access_token;
  if (GOOGLE_CLIENT_ID.startsWith("PASTE_")) throw err("config", "The Google Client ID is not set in backup.js yet.");
  if (!navigator.onLine) throw err("offline", "You're offline. Backups need internet.");
  await loadGis();
  return new Promise((resolve, reject) => {
    try {
      const client = google.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID, scope: SCOPE, hint: email || undefined, prompt: interactive ? "" : "none",
        callback: (r) => {
          if (r.error || !r.access_token) return reject(err("auth", r.error_description || r.error || "Google sign-in failed."));
          const tok = {access_token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000};
          memTok = tok; try { sessionStorage.setItem("gdTok", JSON.stringify(tok)); } catch (e) {}
          resolve(tok.access_token);
        },
        error_callback: (e) => reject(err("auth", (e && (e.message || e.type)) || "Google sign-in was closed.")),
      });
      client.requestAccessToken();
    } catch (e) { reject(err("auth", e.message)); }
  });
}

/* ---------- Google Drive (hidden app folder) ---------- */
async function drive(token, url, opts = {}) {
  const r = await fetch(url, {...opts, headers: {Authorization: "Bearer " + token, ...(opts.headers || {})}});
  if (r.status === 401) { dropTok(); throw err("auth", "Your Google session ended. Tap Back up now to sign in again."); }
  if (!r.ok) { let m = ""; try { m = (await r.json()).error.message; } catch (e) {} throw err("drive", "Google Drive error " + r.status + (m ? ": " + m : "")); }
  return r;
}
async function listRemote(token) {
  const out = {}; let pt = "";
  do {
    const u = API + "?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name,size)" + (pt ? "&pageToken=" + encodeURIComponent(pt) : "");
    const j = await (await drive(token, u)).json();
    (j.files || []).forEach((f) => (out[f.name] = f));
    pt = j.nextPageToken || "";
  } while (pt);
  return out;
}
async function upload(token, name, bytes, mime, existingId) {
  const boundary = "emaindi" + Math.random().toString(36).slice(2);
  const meta = existingId ? {} : {name, parents: ["appDataFolder"]};
  const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`, bytes, `\r\n--${boundary}--`]);
  const url = (existingId ? `${UPLOAD}/${existingId}` : UPLOAD) + "?uploadType=multipart&fields=id,size";
  const r = await drive(token, url, {method: existingId ? "PATCH" : "POST", headers: {"Content-Type": `multipart/related; boundary=${boundary}`}, body});
  return r.json();   // {id, size}
}
async function download(token, id) { return new Uint8Array(await (await drive(token, `${API}/${id}?alt=media`)).arrayBuffer()); }
async function removeFile(token, id) { await drive(token, `${API}/${id}`, {method: "DELETE"}); }

/* ---------- crypto: PIN -> AES-GCM key, gzip, seal / open ---------- */
async function deriveKey(pin, salt, iter) {
  const base = await crypto.subtle.importKey("raw", te.encode(pin), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({name: "PBKDF2", salt, iterations: iter, hash: "SHA-256"}, base, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
}
async function pipe(stream, bytes) {
  const w = stream.writable.getWriter();
  const feed = (async () => { await w.write(bytes); await w.close(); })();
  const out = new Uint8Array(await new Response(stream.readable).arrayBuffer());
  await feed;
  return out;
}
async function seal(key, plain) {   // [1 byte version][1 byte flags (1 = gzip)][12 bytes iv][ciphertext]
  let data = plain, flag = 0;
  if (typeof CompressionStream !== "undefined") { data = await pipe(new CompressionStream("gzip"), plain); flag = 1; }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv}, key, data));
  const out = new Uint8Array(14 + ct.length); out[0] = 1; out[1] = flag; out.set(iv, 2); out.set(ct, 14);
  return out;
}
async function open(key, blob) {
  if (blob[0] !== 1) throw err("format", "This backup file has an unknown format.");
  const data = new Uint8Array(await crypto.subtle.decrypt({name: "AES-GCM", iv: blob.subarray(2, 14)}, key, blob.subarray(14)));
  if (blob[1] !== 1) return data;
  if (typeof DecompressionStream === "undefined") throw err("format", "This browser cannot open compressed backups.");
  return pipe(new DecompressionStream("gzip"), data);
}
async function makeMeta(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(pin, salt, PBKDF_ITER);
  const check = await seal(key, te.encode("emaindi-backup-ok"));
  return {key, meta: {app: "emaindi-backup", v: 1, salt: b64(salt), iter: PBKDF_ITER, check: b64(check)}};
}
async function keyFromMeta(meta, pin) {
  const key = await deriveKey(pin, unb64(meta.salt), meta.iter);
  try { if (td.decode(await open(key, unb64(meta.check))) !== "emaindi-backup-ok") throw 0; } catch (e) { throw err("pin", "Wrong backup PIN."); }
  return key;
}

/* ---------- splitting a chat into files ---------- */
const partName = (cid, k) => `c_${cid}_${k}.bin`;
const parseName = (n) => { const m = /^c_(.+)_(\d+)\.bin$/.exec(n); return m ? {cid: m[1], k: Number(m[2])} : null; };
const rowSize = (r) => 300 + (r.text ? String(r.text).length : 0) + (r.img ? r.img.length : 0) + (r.audio ? r.audio.length : 0);
function groupByChat(uid, rows) {
  const out = new Map(), pre = uid + "::";
  for (const r of rows) {
    if (!r || typeof r.key !== "string" || !r.key.startsWith(pre)) continue;
    const rest = r.key.slice(pre.length), i = rest.indexOf("::");
    if (i < 0) continue;
    const cid = rest.slice(0, i);
    if (!out.has(cid)) out.set(cid, []);
    out.get(cid).push(r);
  }
  return out;
}
function split(rows) {
  rows.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0) || (a.key < b.key ? -1 : 1));
  const parts = []; let cur = [], size = 0;
  for (const r of rows) {
    const n = rowSize(r);
    if (cur.length && size + n > PART_BYTES) { parts.push(cur); cur = []; size = 0; }
    cur.push(r); size += n;
  }
  if (cur.length) parts.push(cur);
  return parts;
}
async function readPart(token, key, id) { return JSON.parse(td.decode(await open(key, await download(token, id)))).rows || []; }

/* ---------- back up ---------- */
let running = false;
async function backupChat(token, key, st, cid, localRows, remote) {
  const names = Object.keys(remote).filter((n) => { const p = parseName(n); return p && p.cid === cid; });
  const known = names.every((n) => st.files[n] && String(st.files[n].size) === String(remote[n].size));
  let rows = localRows;
  if (names.length && !known) {   // the copy on Drive changed since this device last saw it (or this device never saw it): merge, never shrink
    const byKey = new Map(localRows.map((r) => [r.key, r]));
    for (const n of names) {
      for (const r of await readPart(token, key, remote[n].id)) {
        const cur = byKey.get(r.key);
        if (!cur || (r.updatedAtMs || 0) > (cur.updatedAtMs || 0)) byKey.set(r.key, r);
      }
    }
    rows = [...byKey.values()];
  }
  const parts = split(rows);
  let uploaded = 0, bytes = 0;
  for (let k = 0; k < parts.length; k++) {
    const plain = te.encode(JSON.stringify({v: 1, cid, part: k, rows: parts[k]}));
    const hash = hex(await crypto.subtle.digest("SHA-256", plain)), name = partName(cid, k);
    if (st.files[name] && st.files[name].hash === hash && remote[name]) continue;   // unchanged
    const sealed = await seal(key, plain);
    const res = await upload(token, name, sealed, "application/octet-stream", remote[name] && remote[name].id);
    st.files[name] = {id: res.id, hash, size: String(res.size != null ? res.size : sealed.length)};
    remote[name] = {id: res.id, name, size: st.files[name].size};
    uploaded++; bytes += sealed.length;
  }
  for (const n of names) {   // parts that no longer exist (the chat got shorter)
    const p = parseName(n);
    if (p.k >= parts.length) { await removeFile(token, remote[n].id); delete remote[n]; delete st.files[n]; }
  }
  return {uploaded, bytes};
}

export async function backupNow(uid, {email = "", interactive = false, onProgress = () => {}} = {}) {
  if (running) throw err("busy", "A backup is already running.");
  running = true;
  let st = null;
  try {
    st = await getState(uid);
    if (!st || !st.key) throw err("setup", "Backup is not set up yet.");
    const token = await getToken(email || st.email, interactive);
    onProgress("Checking Google Drive…");
    const remote = await listRemote(token);
    if (!remote["meta.json"]) {   // someone deleted it: put it back (same salt, so existing files stay readable)
      await upload(token, "meta.json", te.encode(JSON.stringify(st.meta)), "application/json");
    } else {
      const rm = JSON.parse(td.decode(await download(token, remote["meta.json"].id)));
      if (rm.salt !== st.meta.salt) throw err("mismatch", "The backup on Google Drive uses a different PIN. Use Restore, or turn backup off and set it up again.");
    }
    const groups = groupByChat(uid, await exportAccountRows(uid));
    let i = 0, up = 0, bytes = 0;
    for (const [cid, rows] of groups) {
      onProgress(`Backing up chat ${++i} of ${groups.size}…`);
      const r = await backupChat(token, st.key, st, cid, rows, remote);
      up += r.uploaded; bytes += r.bytes;
    }
    st.lastOk = Date.now(); st.lastErr = ""; st.lastChats = groups.size;
    st.lastBytes = Object.values(st.files).reduce((s, f) => s + Number(f.size || 0), 0);
    await setState(uid, st);
    return {chats: groups.size, filesUploaded: up, bytesUploaded: bytes};
  } catch (e) {
    if (st && st.key) { st.lastErr = e.message || String(e); try { await setState(uid, st); } catch (_) {} }
    throw e;
  } finally { running = false; }
}

/* ---------- set up, restore, turn off ---------- */
export async function setup(uid, email, pin, onProgress = () => {}) {
  if (!pin || pin.length < 8) throw err("pin", "Use a backup PIN with at least 8 characters.");
  const token = await getToken(email, true);
  const remote = await listRemote(token);
  if (remote["meta.json"]) throw err("exists", "A backup already exists in this Google account.");
  onProgress("Creating your encrypted backup…");
  const {key, meta} = await makeMeta(pin);
  await upload(token, "meta.json", te.encode(JSON.stringify(meta)), "application/json");
  await setState(uid, {key, meta, files: {}, email, lastOk: 0, lastErr: "", lastBytes: 0, lastChats: 0});
  return backupNow(uid, {email, interactive: true, onProgress});
}

export async function restore(uid, email, pin, onProgress = () => {}) {
  const token = await getToken(email, true);
  onProgress("Looking for your backup…");
  const remote = await listRemote(token);
  if (!remote["meta.json"]) throw err("none", "No backup was found in this Google account.");
  const meta = JSON.parse(td.decode(await download(token, remote["meta.json"].id)));
  const key = await keyFromMeta(meta, pin);
  const names = Object.keys(remote).filter(parseName);
  const files = {}, chats = new Set();
  let added = 0, i = 0;
  for (const n of names) {
    onProgress(`Restoring ${++i} of ${names.length}…`);
    added += await importAccountRows(uid, await readPart(token, key, remote[n].id));
    chats.add(parseName(n).cid);
    files[n] = {id: remote[n].id, hash: "", size: String(remote[n].size || "")};
  }
  await setState(uid, {key, meta, files, email, lastOk: Date.now(), lastErr: "", lastBytes: names.reduce((s, n) => s + Number(remote[n].size || 0), 0), lastChats: chats.size});
  return {chats: chats.size, messages: added};
}

export async function disable(uid, email, deleteRemote) {
  if (deleteRemote) {
    const token = await getToken(email, true);
    const remote = await listRemote(token);
    for (const n of Object.keys(remote)) await removeFile(token, remote[n].id);
  }
  await clearState(uid);
}

/* ---------- called from home.js a few seconds after the app opens ---------- */
export async function autoBackup(uid, email, {hasChats = false} = {}) {
  const st = await getState(uid).catch(() => null);
  let localCount = 0; try { localCount = (await offlineCacheStats(uid)).count; } catch (e) {}
  if (!st || !st.key) {
    // a new phone with chats in the list but no saved history: point the person to Restore (once)
    const k = "bk-asked:" + uid; let asked = false; try { asked = !!localStorage.getItem(k); } catch (e) {}
    if (hasChats && localCount === 0 && !asked) {
      try { localStorage.setItem(k, "1"); } catch (e) {}
      return {message: "Had chats before? Restore them from Google Drive: Settings → Chat backup."};
    }
    return null;
  }
  if (!localCount) return null;
  const age = Date.now() - (st.lastOk || 0);
  if (age > DAY && hasToken() && !running) { backupNow(uid, {email: email || st.email}).catch((e) => console.warn("Auto backup:", e.message || e)); return null; }
  if (age > 3 * DAY) return {message: "Your chats were last backed up " + (st.lastOk ? Math.floor(age / DAY) + " days ago" : "never") + ". Open Settings → Chat backup."};
  return null;
}

export const _internal = {seal, open, deriveKey, makeMeta, keyFromMeta, split, groupByChat, parseName, partName};
