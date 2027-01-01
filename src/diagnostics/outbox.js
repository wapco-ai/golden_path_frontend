const ttl = 86400000;
const maximum = 64;
const memory = 640;
const nextTask = () => globalThis.scheduler?.yield?.() ?? new Promise(resolve => setTimeout(resolve,0));

export function compact(rows, now) {
  const valid = rows.filter(row => row.expires > now).sort((a,b) => a.created - b.created);
  return valid.slice(-maximum);
}

// Each read/modify/write is a single transaction, including across tabs.
export function storage() {
  const db = new Promise((resolve, reject) => {
    const open = indexedDB.open('gp-trip-evidence', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('pending', { keyPath: 'id' });
    open.onsuccess = () => resolve(open.result);
    open.onerror = open.onblocked = () => reject(new Error('storage unavailable'));
  });
  return async change => {
    const conn = await db;
    return new Promise((resolve,reject) => {
      const tx = conn.transaction('pending','readwrite');
      const store = tx.objectStore('pending');
      const read = store.getAll();
      let result;
      read.onsuccess = () => {
        const before = read.result;
        const after = change(before);
        for (const row of before) if (!after.some(r => r.id === row.id)) store.delete(row.id);
        // Avoid structured-cloning all historical event trees on every ACK.
        // Older rows with a plain body are still readable during an upgrade.
        for (const row of after) if (!before.includes(row)) {
          const {body,...metadata} = row;
          store.put(body ? {...metadata, count:body.events.length, json:JSON.stringify(body)} : row);
        }
        result = after;
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
    });
  };
}

export function outbox({ tester, frontend, captureBackend = 'unknown', send, stop, change = storage(), now = Date.now, random = Math.random }) {
  let budget = 4 * 1024 * 1024;
  let pending = [], dropped = 0, busy = false, closed = false, requested = false;
  let attempt = 0, retryAt = 0, timer, firstRead = true;

  function defer(ms) {
    retryAt = Math.max(retryAt, now() + ms);
  }

  function schedule() {
    if (closed) return;
    clearTimeout(timer);
    // A retry reads durable rows only. New sensor data stays on the 40s cadence.
    timer = setTimeout(() => void flush(true,true), Math.min(2147483647,Math.max(1,retryAt-now())));
    timer.unref?.();
  }

  function reconnect() {
    defer(2000 + random()*38000);
    return flush();
  }

  function backoff(response) {
    const hint = response?.headers?.get('Retry-After')?.trim();
    const wait = !hint ? 0 : /^\d+$/.test(hint) ? Number(hint)*1000 : Date.parse(hint)-now();
    const base = Math.min(300000,5000 * 2 ** Math.min(attempt++,6));
    defer(Math.max(base,wait || 0) + random()*Math.min(10000,base/4));
    schedule();
  }

  function push(trip, event) {
    if (closed || budget <= 0) return;
    if (event.kind === 'route' && pending.filter(x => x.event.kind === 'route').length >= 4) {
      pending.splice(pending.findIndex(x => x.event.kind === 'route'),1);
      dropped++;
    }
    if (pending.length >= memory) { pending.shift(); dropped++; }
    pending.push({ trip, event });
  }

  async function pack(items) {
    let since = performance.now();
    const rows = [];
    // The projected schema contains only ASCII enums, UUIDs, numbers and booleans.
    for (let i = 0; i < items.length;) {
      if (performance.now() - since >= 2) {
        await nextTask();
        since = performance.now();
      }
      if (closed) return [];
      const { trip } = items[i];
      const events = [];
      let size = 0;
      while (i < items.length && items[i].trip === trip && events.length < 80) {
        const event = items[i].event;
        if (event.kind === 'route' && 'segments' in event && !event.segments) {
          dropped++;
          i++;
          continue;
        }
        const bytes = JSON.stringify(event).length + 1;
        if (bytes > 62000 || event.at <= now() - ttl) { dropped++; i++; continue; }
        if (size + bytes > 62000) break;
        events.push(event);
        size += bytes;
        i++;
      }
      if (!events.length) continue;
      events.sort((a,b) => a.seq - b.seq);
      if (size+512 > budget) { dropped += events.length; budget = 0; break; }
      budget -= size+512;
      const id = crypto.randomUUID();
      rows.push({ id, tester, created: now(), expires: Math.min(...events.map(e => e.at)) + ttl,
        body: { tester, frontend, captureBackend, trip, events, batch:id, dropped } });
    }
    return rows;
  }

  async function flush(upload = true, drain = false) {
    if (closed) return;
    if (busy) { requested ||= upload; return; }
    busy = true;
    if (upload) clearTimeout(timer);
    try {
      // Defer serialization even on immediate lifecycle flushes.
      await nextTask();
      if (closed) return;
      const items = drain ? [] : pending;
      if (!drain) pending = [];
      let rows;
      try {
        const added = await pack(items);
        if (closed) return;
        rows = await change(current => {
          if (closed) return current;
          if (firstRead && !retryAt && current.some(row => row.tester === tester && row.expires > now())) {
            defer(2000 + random()*38000);
          }
          firstRead = false;
          const all = current.concat(added);
          const kept = compact(all, now());
          for (const row of all) if (row.tester === tester && !kept.includes(row)) dropped += row.count ?? row.body.events.length;
          return kept;
        });
      } catch {
        dropped += items.length;
        return;
      }
      if (!upload || closed) return;
      const queue = rows.filter(r => r.tester === tester);
      if (!queue.length) return;
      const row = queue[0];
      retryAt = Math.max(retryAt,row.retryAt || 0);
      if (now() < retryAt) return schedule();
      const body = row.body ?? JSON.parse(row.json);
      const response = await send('batch', body);
      if (closed) return;
      if ([401,403,404,423].includes(response.status)) return stop();
      if (!response.ok && ![413,422].includes(response.status)) {
        backoff(response);
        // Save the server cooldown across reload without resurrecting a purged row.
        await change(current => current.map(r => r.id === row.id
          ? {...r,retryAt:Math.max(r.retryAt || 0,retryAt)} : r));
        return;
      }
      if (!response.ok) dropped += body.events.length;
      await change(current => current.filter(r => r.id !== row.id));
      attempt = 0;
      defer(5000 + random()*5000);
      if (queue.length > 1) schedule();
    } catch {
      backoff();
    } finally {
      busy = false;
      if (requested) { requested = false; void flush(); }
    }
  }

  function close(purge = false) {
    closed = true;
    clearTimeout(timer);
    pending = [];
    if (purge) return change(rows => rows.filter(row => row.tester !== tester));
  }
  return { push, flush, reconnect, close, drop:() => { dropped++; } };
}
