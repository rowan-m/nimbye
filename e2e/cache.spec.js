// Real-browser IndexedDB verification for chunked followings storage and v1->v2 migration.
import { test, expect } from '@playwright/test';
import { mockSignedInApp } from './fixtures.js';

test('persists chunked followings in real IndexedDB, handles shrink, and migrates v1 records', async ({
  page,
}) => {
  await mockSignedInApp(page, { count: 10 });
  await page.goto('/');
  await expect(page.locator('#dashboard-section')).toBeVisible();

  const result = await page.evaluate(async () => {
    const { UserSyncCache, FOLLOWINGS_CHUNK_SIZE, DB_VERSION } = await import('/src/cache.js');

    const dbName = 'NimbyeCacheE2ETest';
    await new Promise((resolve) => {
      const del = window.indexedDB.deleteDatabase(dbName);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
      del.onblocked = () => resolve();
    });

    // 1. Seed a legacy v1 IndexedDB with an inline followings record.
    const legacyDid = 'did:plc:legacyuser';
    const legacyFollowings = Array.from({ length: 600 }, (_, i) => ({
      did: `did:plc:leg-${i}`,
      handle: `leg-${i}.bsky.social`,
      displayName: `Legacy ${i}`,
      followingUri: `at://${legacyDid}/app.bsky.graph.follow/${i}`,
      criteria: { followersCount: i },
    }));

    await new Promise((resolve, reject) => {
      const req = window.indexedDB.open(dbName, 1);
      req.onupgradeneeded = (e) => {
        e.target.result.createObjectStore('user_sync');
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        const tx = db.transaction('user_sync', 'readwrite');
        tx.objectStore('user_sync').put(
          {
            status: 'completed',
            progress: { total: 600, processed: 600, currentStage: 'Done' },
            followings: legacyFollowings,
          },
          legacyDid,
        );
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    // 2. Open with UserSyncCache (v2) and verify transparent read + v1->v2 migration.
    const cache = new UserSyncCache({ persistIntervalMs: 5000 });
    cache.dbName = dbName;
    const loadedLegacy = await cache.get(legacyDid);
    const legacyCount = loadedLegacy.followings.length;

    // Metadata-only save converts legacy v1 record to chunked v2 without losing items.
    await cache.set(legacyDid, { skipMutuals: true });
    await cache.flush(legacyDid);

    // 3. Incremental single-account update via dirtyIndices, plus a second colon-prefix DID.
    const secondDid = 'did:plc:legacyuser:other';
    loadedLegacy.followings[300].criteria.followersCount = 424242;
    await cache.set(legacyDid, { followings: loadedLegacy.followings }, { dirtyIndices: [300] });
    await cache.set(secondDid, {
      status: 'completed',
      followings: legacyFollowings.slice(0, 300),
    });
    await cache.flushAll();

    // Verify incremental chunk 1 update persisted cleanly across a cold reload.
    const midCold = new UserSyncCache({ persistIntervalMs: 5000 });
    midCold.dbName = dbName;
    const midLoaded = await midCold.get(legacyDid);
    const updatedFollowerCount = midLoaded.followings[300].criteria.followersCount;
    const midDb = await midCold._getDB();
    midDb.close();

    // 4. Shrink legacyDid to 100 items and verify trailing chunks are removed.
    await cache.set(legacyDid, { followings: loadedLegacy.followings.slice(0, 100) });
    await cache.flush(legacyDid);

    // 5. Inspect raw IndexedDB stores directly.
    const rawState = await new Promise((resolve, reject) => {
      const req = window.indexedDB.open(dbName, DB_VERSION);
      req.onsuccess = (e) => {
        const db = e.target.result;
        const tx = db.transaction(['user_sync', 'user_sync_chunks'], 'readonly');
        const metaReq = tx.objectStore('user_sync').get(legacyDid);
        const allKeysReq = tx.objectStore('user_sync_chunks').getAllKeys();
        tx.oncomplete = () => {
          const out = {
            version: db.version,
            meta: metaReq.result,
            chunkKeys: allKeysReq.result,
          };
          db.close();
          resolve(out);
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    // 6. Clear legacyDid and verify secondDid chunks survive untouched.
    await cache.clear(legacyDid);
    const coldCache = new UserSyncCache({ persistIntervalMs: 5000 });
    coldCache.dbName = dbName;
    const reloadedLegacy = await coldCache.get(legacyDid);
    const reloadedSecond = await coldCache.get(secondDid);

    // Cleanup test database.
    const db = await coldCache._getDB();
    db.close();
    const db2 = await cache._getDB();
    db2.close();
    await new Promise((resolve) => {
      const del = window.indexedDB.deleteDatabase(dbName);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
      del.onblocked = () => resolve();
    });

    return {
      chunkSize: FOLLOWINGS_CHUNK_SIZE,
      legacyCount,
      updatedFollowerCount,
      rawVersion: rawState.version,
      metaChunked: rawState.meta.followingsChunked,
      metaChunkCount: rawState.meta.chunkCount,
      metaHasInlineFollowings: 'followings' in rawState.meta,
      chunkKeys: rawState.chunkKeys,
      reloadedLegacyCount: reloadedLegacy.followings.length,
      reloadedSecondCount: reloadedSecond.followings.length,
    };
  });

  expect(result.legacyCount).toBe(600);
  expect(result.updatedFollowerCount).toBe(424242);
  expect(result.rawVersion).toBe(2);
  expect(result.metaChunked).toBe(true);
  expect(result.metaChunkCount).toBe(1);
  expect(result.metaHasInlineFollowings).toBe(false);
  expect(result.chunkKeys).toEqual([
    ['did:plc:legacyuser', 0],
    ['did:plc:legacyuser:other', 0],
    ['did:plc:legacyuser:other', 1],
  ]);
  expect(result.reloadedLegacyCount).toBe(0);
  expect(result.reloadedSecondCount).toBe(300);
});
