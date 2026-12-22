import { test, expect } from '@playwright/test';

test('IndexedDB stores only polygons, restores holes without grants and clears the trip', async ({page}) => {
  await page.route('**/geometry-test', request => request.fulfill({ contentType:'text/html', body:'<!doctype html>' }));
  await page.goto('/geometry-test');
  const result = await page.evaluate(async () => {
    const {createTripGeometry} = await import('/src/services/tripGeometry.js');
    const {normalizeWalkableAreas, hasLiveFloor, isLocalGeometry, legalWalkableConnection} =
      await import('/src/utils/walkableDr.js');
    const cache = createTripGeometry();
    const coordinates = [[[0,0],[0,2],[2,2],[2,0],[0,0]],[[.5,.5],[.5,1],[1,1],[1,.5],[.5,.5]]];
    const live = normalizeWalkableAreas({areas:[{type:'Polygon',coordinates,areaId:123}],floor:-1,doors:[{doorId:4}]});
    await cache.activate(0);
    const original = cache.put(-1,live,Date.now());
    const rows = () => new Promise((resolve,reject) => {
      const conn = indexedDB.open('gp-trip-geometry',1);
      conn.onsuccess = () => {
        const request = conn.result.transaction('floors').objectStore('floors').getAll();
        request.onsuccess = () => {conn.result.close();resolve(request.result);};
        request.onerror = () => reject(request.error);
      };
      conn.onerror = () => reject(conn.error);
    });
    async function waitCount(count) {
      for (let i=0;i<100;i++) {
        const list = await rows();
        if (list.length === count) return list;
        await new Promise(resolve=>setTimeout(resolve,30));
      }
      throw new Error('Unexpected stored floor count');
    }
    const [row] = await waitCount(1);
    const restored = await cache.activate(-1);
    cache.close();
    await waitCount(0);
    return {
      keys:Object.keys(row).sort(),
      exact:JSON.stringify(row.chunks) === JSON.stringify([JSON.stringify(coordinates)]),
      reloaded:restored.areas !== original && isLocalGeometry(restored.areas),
      live:hasLiveFloor(restored.areas,-1),
      hole:legalWalkableConnection({lat:.2,lng:.7},{lat:1.2,lng:.7},restored.areas)
    };
  });
  expect(result).toEqual({keys:['at','chunks','floor'],exact:true,reloaded:true,live:false,hole:false});
});

test('versioned layouts exclude grants and reject expired or damaged disk data', async ({page}) => {
  await page.route('**/geometry-test', request => request.fulfill({ contentType:'text/html', body:'<!doctype html>' }));
  await page.goto('/geometry-test');
  const result = await page.evaluate(async () => {
    const {layoutStorage, LAYOUT_MAX_AGE_MS} = await import('/src/services/tripGeometry.js');
    const storage = layoutStorage();
    const key = 'floor-test';
    const layout = JSON.stringify({areas:[],points:[[32,[59,36]]]});
    const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(layout));
    const version = Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('');
    const row = {layout,version,at:Date.now(),doors:[{accessId:32,offline:true}]};
    await storage.save(key,row);
    const cached = await storage.read(key);
    const keys = await new Promise((resolve,reject) => {
      const conn = indexedDB.open('gp-trip-geometry',1);
      conn.onsuccess = () => {
        const get = conn.result.transaction('floors').objectStore('floors').get(['walk-v1',key]);
        get.onsuccess = () => {conn.result.close();resolve(Object.keys(get.result).sort());};
        get.onerror = () => reject(get.error);
      };
      conn.onerror = () => reject(conn.error);
    });
    await storage.save(key,{...row,at:row.at-LAYOUT_MAX_AGE_MS});
    const expired = await storage.read(key);
    await storage.save(key,{...row,layout:layout+' '});
    const damaged = await storage.read(key);
    storage.close();
    return {keys,valid:cached?.layout===layout,expired,damaged};
  });
  expect(result).toEqual({keys:['at','layout','version'],valid:true,expired:null,damaged:null});
});
