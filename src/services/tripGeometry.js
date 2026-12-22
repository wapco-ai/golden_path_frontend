import { localWalkableGeometry, normalizeWalkableAreas } from '../utils/walkableDr.js';
import { traceNavigation } from '../utils/navigationTrace.js';

// Trip records contain coordinates only. Versioned layouts also include area
// and point IDs. Neither format persists user identity, routes or grants.
const storeName = 'floors';
function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open('gp-trip-geometry', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(storeName).createIndex('at', 'at');
    };
    request.onerror = () => reject(request.error);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Geometry storage blocked'));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) return db.close();
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

function transaction(db, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    tx.onabort = () => reject(tx.error);
    const request = action(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request?.result);
  });
}

function prune(db) {
  // A killed tab cannot execute close(). Never read records from another trip.
  return transaction(db, 'readwrite', store => {
    const keys = store.index('at').openKeyCursor(IDBKeyRange.upperBound(Date.now() - 86400000));
    keys.onsuccess = () => {
      const cursor = keys.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
  });
}

const storageFailure = () => traceNavigation('geometry.storage',{reason:'memory-only'});

// Store coordinates in small chunks so a large structured clone of nested
// rings cannot block the sensor handler. The original doubles are retained.
async function encode(polygons, current) {
  const chunks = [];
  let start = performance.now();
  for (const polygon of polygons) {
    chunks.push(JSON.stringify(polygon));
    if (performance.now() - start > 4) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!current()) return null;
      start = performance.now();
    }
  }
  return chunks;
}

// An access refresh usually changes no coordinates. Avoid encoding and
// rewriting a megabyte of identical geometry on every permission check.
function sameCoordinates(a, b) {
  return a.length === b.length && a.every((polygon, i) =>
    polygon === b[i] || polygon.length === b[i].length && polygon.every((ring, j) => {
      const other = b[i][j];
      if (ring.length !== other.length) return false;
      for (let k = 0; k < ring.length; k++) {
        if (ring[k][0] !== other[k][0] || ring[k][1] !== other[k][1]) return false;
      }
      return true;
    }));
}

export function createTripGeometry() {
  const records = new Map();
  const scope = globalThis.crypto?.randomUUID?.();
  const database = scope ? openDatabase().catch(() => {
    storageFailure();
    return null;
  }) : Promise.resolve(null);
  void database.then(db => db && prune(db)).catch(storageFailure);
  let closed = false, activeFloor = null;

  function evict() {
    for (const [floor, entry] of records) {
      if (entry.saved && activeFloor !== floor) entry.areas = null;
    }
  }

  async function save(entry, floor) {
    const current = () => !closed && records.get(floor) === entry;
    const db = await database;
    if (!db || !current()) return;
    const chunks = await encode(entry.areas, current);
    if (!chunks || !current()) return;
    const { at, key } = entry;
    await transaction(db, 'readwrite', store => store.put({floor, at, chunks}, key));
    entry.saved = true;
    evict();
  }

  return {
    has: floor => records.has(floor),
    put(floor, live, at) {
      const areas = localWalkableGeometry(live, floor);
      if (closed || !areas) return null;
      const previous = records.get(floor);
      if (previous?.areas && previous.saved && sameCoordinates(previous.areas, areas)) {
        previous.areas = areas;
        previous.updatedAt = at;
        return areas;
      }
      const entry = {areas, at, updatedAt:at, key:[scope, floor], saved:false};
      records.set(floor, entry);
      void save(entry, floor).catch(storageFailure);
      return areas;
    },
    async activate(floor) {
      activeFloor = floor;
      evict();
      const entry = records.get(floor);
      if (closed || !entry) return null;
      const current = () => !closed && activeFloor === floor && records.get(floor) === entry;
      if (!entry.areas) {
        try {
          const db = await database;
          if (!db || !current()) return null;
          const row = await transaction(db, 'readonly', store => store.get(entry.key));
          if (!current() || row?.floor !== floor || row.at !== entry.at) return null;
          const polygons = row.chunks.map(chunk => JSON.parse(chunk));
          const normalized = normalizeWalkableAreas({floor, areas:[{type:'MultiPolygon', coordinates:polygons}]});
          entry.areas = localWalkableGeometry(normalized, floor);
        } catch {
          storageFailure();
          return null;
        }
      }
      return current() && entry.areas ? {areas:entry.areas, at:entry.updatedAt} : null;
    },
    remove(floor) {
      const entry = records.get(floor);
      records.delete(floor);
      if (entry) void database.then(db => db && transaction(db,'readwrite',store => store.delete(entry.key))).catch(storageFailure);
    },
    close() {
      closed = true;
      const entries = [...records.values()];
      records.clear();
      void database.then(async db => {
        if (!db) return;
        try {
          await transaction(db, 'readwrite', store => entries.forEach(entry => store.delete(entry.key)));
        } finally {
          db.close();
        }
      }).catch(storageFailure);
    }
  };
}

// Cross-trip storage is deliberately separate from per-trip records. A
// layout contains polygon IDs and point coordinates, never a permission.
// A stored layout can only be used after the server echoes its exact version.
export const LAYOUT_MAX_AGE_MS = 86400000;
export function layoutStorage() {
  let db;
  async function access(mode, action) {
    if (!globalThis.indexedDB || !globalThis.crypto?.subtle) return null;
    db ??= openDatabase().catch(() => null);
    const connection = await db;
    return connection && transaction(connection, mode, action);
  }
  return {
    async read(key) {
      try {
        const row = await access('readonly', store => store.get(['walk-v1', key]));
        if (!row || typeof row.layout !== 'string' || !Number.isSafeInteger(row.at)) return null;
        const age = Date.now() - row.at;
        if (age < 0 || age >= LAYOUT_MAX_AGE_MS) return null;
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(row.layout));
        const version = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
        return version === row.version ? {version, layout:row.layout, at:row.at} : null;
      } catch { return null; }
    },
    async save(key, {version, layout, at}) {
      try {
        await access('readwrite', store => store.put({version, layout, at}, ['walk-v1', key]));
      } catch { storageFailure(); }
    },
    close() {
      void db?.then(connection => connection?.close());
      db = null;
    }
  };
}
