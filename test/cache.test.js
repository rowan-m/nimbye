import test from 'node:test';
import assert from 'node:assert';
import {
  CACHE_SCHEMA_VERSION,
  DB_VERSION,
  FOLLOWINGS_CHUNK_SIZE,
  syncCache,
  UserSyncCache,
} from '../src/cache.js';

function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function cloneRecord(val) {
  return JSON.parse(JSON.stringify(val));
}

/** W3C IndexedDB key ordering for numbers (including Infinity), strings, and arrays. */
function compareIDBKeys(a, b) {
  const typeRank = (k) => {
    if (typeof k === 'number') return 1;
    if (typeof k === 'string') return 3;
    if (Array.isArray(k)) return 5;
    throw new TypeError(`Unsupported fake IDB key type: ${typeof k}`);
  };
  const rankA = typeRank(a);
  const rankB = typeRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (Array.isArray(a)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const diff = compareIDBKeys(a[i], b[i]);
      if (diff !== 0) return diff;
    }
    return a.length - b.length;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function serializeKey(key) {
  return JSON.stringify(key);
}

class FakeIDBKeyRange {
  constructor(lower, upper, lowerOpen = false, upperOpen = false) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
  }

  static bound(lower, upper, lowerOpen = false, upperOpen = false) {
    return new FakeIDBKeyRange(lower, upper, lowerOpen, upperOpen);
  }
}

function isKeyRange(query) {
  return (
    query &&
    typeof query === 'object' &&
    !Array.isArray(query) &&
    ('lower' in query || 'upper' in query)
  );
}

function keyMatchesRange(key, range) {
  if (range.lower !== undefined) {
    const cmp = compareIDBKeys(key, range.lower);
    if (cmp < 0 || (cmp === 0 && range.lowerOpen)) return false;
  }
  if (range.upper !== undefined) {
    const cmp = compareIDBKeys(key, range.upper);
    if (cmp > 0 || (cmp === 0 && range.upperOpen)) return false;
  }
  return true;
}

function makeFollowings(count, prefix = 'acct') {
  return Array.from({ length: count }, (_, i) => ({
    did: `did:plc:${prefix}-${i}`,
    handle: `${prefix}-${i}.bsky.social`,
    displayName: `Account ${i}`,
    followingUri: `at://did:plc:me/app.bsky.graph.follow/${prefix}-${i}`,
    criteria: {
      followersCount: i * 10,
      isInactive: i % 5 === 0,
      unknown: [],
    },
  }));
}

function sortedStoreEntries(storeMap, query) {
  const entries = Array.from(storeMap.values());
  entries.sort((a, b) => compareIDBKeys(a.key, b.key));
  if (query === undefined || query === null) return entries;
  if (isKeyRange(query)) {
    return entries.filter((entry) => keyMatchesRange(entry.key, query));
  }
  return entries.filter((entry) => compareIDBKeys(entry.key, query) === 0);
}

function createFakeObjectStore(name, getStore, queueRequest, putLog, deleteLog) {
  return {
    get: (key) => {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null };
      queueRequest(() => {
        const entry = getStore(name).get(serializeKey(key));
        req.result = entry ? cloneRecord(entry.value) : undefined;
        req.onsuccess?.();
      });
      return req;
    },
    getAll: (query) => {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null };
      queueRequest(() => {
        req.result = sortedStoreEntries(getStore(name), query).map((e) => cloneRecord(e.value));
        req.onsuccess?.();
      });
      return req;
    },
    put: (val, key) => {
      const req = { error: null, onsuccess: null, onerror: null };
      queueRequest(() => {
        putLog.push({ store: name, key: cloneRecord(key) });
        getStore(name).set(serializeKey(key), {
          key: cloneRecord(key),
          value: cloneRecord(val),
        });
        req.onsuccess?.();
      });
      return req;
    },
    delete: (keyOrRange) => {
      const req = { error: null, onsuccess: null, onerror: null };
      queueRequest(() => {
        deleteLog.push({ store: name, query: cloneRecord(keyOrRange) });
        const storeMap = getStore(name);
        if (isKeyRange(keyOrRange)) {
          for (const [sk, entry] of Array.from(storeMap.entries())) {
            if (keyMatchesRange(entry.key, keyOrRange)) {
              storeMap.delete(sk);
            }
          }
        } else {
          storeMap.delete(serializeKey(keyOrRange));
        }
        req.onsuccess?.();
      });
      return req;
    },
  };
}

/**
 * Multi-store fake IndexedDB with W3C array-key ordering, IDBKeyRange queries/deletes,
 * serialized atomic transactions, versioned upgrades, and operation logging.
 */
function createFakeIndexedDB({
  failOpenOnce = false,
  blockOpenOnce = false,
  initialVersion = 0,
  seedMeta = null,
  seedChunks = null,
} = {}) {
  const stores = new Map();
  let currentVersion = initialVersion;
  let openAttempts = 0;
  let closeCount = 0;
  let failNextWrite = false;
  let failAllWrites = false;
  let txQueue = Promise.resolve();
  let blockedOpenController = null;
  let readGate = null;
  const openVersions = [];
  const putLog = [];
  const deleteLog = [];
  const txLog = [];

  if (initialVersion >= 1) {
    const metaStore = new Map();
    if (seedMeta) {
      for (const [k, v] of Object.entries(seedMeta)) {
        metaStore.set(serializeKey(k), { key: k, value: cloneRecord(v) });
      }
    }
    stores.set('user_sync', metaStore);
  }
  if (initialVersion >= 2) {
    const chunkStore = new Map();
    if (seedChunks) {
      for (const [k, v] of seedChunks) {
        chunkStore.set(serializeKey(k), { key: k, value: cloneRecord(v) });
      }
    }
    stores.set('user_sync_chunks', chunkStore);
  }

  function getStoreMap(name) {
    const map = stores.get(name);
    if (!map) throw new Error(`Object store not found: ${name}`);
    return map;
  }

  const db = {
    onversionchange: null,
    onclose: null,
    close: () => {
      closeCount++;
    },
    objectStoreNames: {
      contains: (name) => stores.has(name),
    },
    createObjectStore: (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
    },
    transaction: (storeNamesInput, mode = 'readonly') => {
      const storeNames = Array.isArray(storeNamesInput) ? storeNamesInput : [storeNamesInput];
      for (const name of storeNames) getStoreMap(name);
      txLog.push({ storeNames: [...storeNames], mode });

      const shouldFail = mode === 'readwrite' && (failAllWrites || failNextWrite);
      if (mode === 'readwrite' && failNextWrite) failNextWrite = false;

      let workingStores = null;
      const pendingOps = [];

      const tx = {
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (name) => {
          if (!storeNames.includes(name)) {
            throw new Error(`Store ${name} not in transaction scope [${storeNames.join(', ')}]`);
          }
          return createFakeObjectStore(
            name,
            (storeName) => workingStores.get(storeName),
            (fn) => pendingOps.push(fn),
            putLog,
            deleteLog,
          );
        },
      };

      // Serialize transactions just like real IndexedDB so concurrent flushAll() calls
      // snapshot the latest committed state and never clobber one another.
      const gateForThisRead = mode === 'readonly' ? readGate : null;
      if (gateForThisRead) readGate = null;

      txQueue = txQueue.then(async () => {
        workingStores = new Map();
        for (const name of storeNames) {
          // Snapshot store at transaction start for atomic rollback (readwrite) and
          // consistent pre-clear snapshots during paused readonly tests.
          const copy = new Map();
          for (const [sk, entry] of getStoreMap(name).entries()) {
            copy.set(sk, { key: entry.key, value: cloneRecord(entry.value) });
          }
          workingStores.set(name, copy);
        }

        if (gateForThisRead) {
          await gateForThisRead.promise;
        }

        if (shouldFail) {
          tx.error = new Error('Simulated IndexedDB write failure');
          tx.onerror?.({ target: tx });
          return;
        }
        while (pendingOps.length > 0) {
          const op = pendingOps.shift();
          op();
        }
        if (mode === 'readwrite') {
          for (const [name, copy] of workingStores.entries()) {
            stores.set(name, copy);
          }
        }
        tx.oncomplete?.();
      });

      return tx;
    },
  };

  function finishOpenRequest(req, requestedVersion) {
    if (requestedVersion > currentVersion) {
      const oldVersion = currentVersion;
      currentVersion = requestedVersion;
      req.onupgradeneeded?.({
        oldVersion,
        newVersion: requestedVersion,
        target: { result: db },
      });
    }
    req.onsuccess?.({ target: { result: db } });
  }

  return {
    keyRange: FakeIDBKeyRange,
    getMetaRecord: (did) => {
      const entry = stores.get('user_sync')?.get(serializeKey(did));
      return entry ? cloneRecord(entry.value) : undefined;
    },
    setMetaRecord: (did, val) => {
      if (!stores.has('user_sync')) stores.set('user_sync', new Map());
      stores.get('user_sync').set(serializeKey(did), { key: did, value: cloneRecord(val) });
    },
    hasMetaRecord: (did) => stores.get('user_sync')?.has(serializeKey(did)) ?? false,
    getChunkEntries: (did = null) => {
      const storeMap = stores.get('user_sync_chunks');
      if (!storeMap) return [];
      const all = sortedStoreEntries(storeMap);
      return did === null ? all : all.filter((e) => Array.isArray(e.key) && e.key[0] === did);
    },
    putLog,
    deleteLog,
    txLog,
    openVersions,
    resetLogs: () => {
      putLog.length = 0;
      deleteLog.length = 0;
      txLog.length = 0;
    },
    setFailNextWrite: (val) => {
      failNextWrite = val;
    },
    setFailAllWrites: (val) => {
      failAllWrites = val;
    },
    pauseNextRead: () => {
      let release;
      const promise = new Promise((r) => {
        release = r;
      });
      readGate = { promise };
      return release;
    },
    unblockOpen: () => {
      const ctrl = blockedOpenController;
      blockedOpenController = null;
      ctrl?.();
    },
    simulateUnexpectedClose: () => {
      db.onclose?.();
    },
    get closeCount() {
      return closeCount;
    },
    get openAttempts() {
      return openAttempts;
    },
    get version() {
      return currentVersion;
    },
    open: (_name, requestedVersion = 1) => {
      openAttempts++;
      openVersions.push(requestedVersion);
      const req = { onblocked: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      Promise.resolve().then(() => {
        if (failOpenOnce && openAttempts === 1) {
          req.onerror?.({ target: { error: new Error('IDB open failed') } });
          return;
        }
        if (blockOpenOnce && openAttempts === 1) {
          blockedOpenController = () => finishOpenRequest(req, requestedVersion);
          req.onblocked?.({ target: req });
          return;
        }
        finishOpenRequest(req, requestedVersion);
      });
      return req;
    },
  };
}

test('UserSyncCache Core Operations', async (t) => {
  const testDid = 'did:plc:testuser123';

  await t.test('should return default structure for an uninitialized DID', async () => {
    const entry = await syncCache.get(testDid);
    assert.strictEqual(entry.status, 'idle');
    assert.strictEqual(entry.error, null);
    assert.strictEqual(entry.progress.total, 0);
    assert.strictEqual(entry.progress.processed, 0);
    assert.deepEqual(entry.followings, []);
  });

  await t.test('should update progress statistics and stage name correctly', async () => {
    await syncCache.updateProgress(testDid, 10, 100, 'Processing profiles');
    const entry = await syncCache.get(testDid);
    assert.strictEqual(entry.progress.processed, 10);
    assert.strictEqual(entry.progress.total, 100);
    assert.strictEqual(entry.progress.currentStage, 'Processing profiles');
  });

  await t.test('should securely merge session cache datasets on set', async () => {
    await syncCache.set(testDid, { status: 'enriching', error: 'Temporary connection timeout' });
    const entry = await syncCache.get(testDid);
    assert.strictEqual(entry.status, 'enriching');
    assert.strictEqual(entry.error, 'Temporary connection timeout');
    // Ensure nested progress was preserved
    assert.strictEqual(entry.progress.processed, 10);
  });

  await t.test(
    'should correctly preserve and cache custom following attributes like followingUri and criteria',
    async () => {
      const customFollowings = [
        {
          did: 'did:plc:targetUser',
          handle: 'target.bsky.social',
          displayName: 'Target User',
          followingUri: 'at://did:plc:testuser123/app.bsky.graph.follow/12345',
          criteria: {
            isInactive: true,
            isFollowingUser: false,
          },
        },
      ];

      await syncCache.set(testDid, {
        status: 'completed',
        followings: customFollowings,
      });

      const entry = await syncCache.get(testDid);
      assert.strictEqual(entry.status, 'completed');
      assert.strictEqual(entry.followings.length, 1);
      assert.strictEqual(
        entry.followings[0].followingUri,
        'at://did:plc:testuser123/app.bsky.graph.follow/12345',
      );
      assert.strictEqual(entry.followings[0].criteria.isInactive, true);
      assert.strictEqual(entry.followings[0].criteria.isFollowingUser, false);
    },
  );

  await t.test('should preserve lockedDids across cache clears and resyncs', async () => {
    await syncCache.setLockedDids(testDid, [
      'did:plc:friend1',
      'did:plc:friend2',
      'did:plc:friend1',
    ]);
    const lockedBefore = await syncCache.getLockedDids(testDid);
    assert.deepStrictEqual(lockedBefore, ['did:plc:friend1', 'did:plc:friend2']);

    await syncCache.clear(testDid);
    const entry = await syncCache.get(testDid);
    // Cleared records should return to fresh idle state while preserving lockedDids
    assert.strictEqual(entry.status, 'idle');
    assert.strictEqual(entry.progress.processed, 0);
    assert.deepStrictEqual(entry.lockedDids, ['did:plc:friend1', 'did:plc:friend2']);
  });
});

test('UserSyncCache IndexedDB chunking, dirty writes, migration, and isolation', async (t) => {
  await t.test('coalesces rapid metadata writes without touching chunk store', async () => {
    const idb = createFakeIndexedDB();
    const storage = createFakeStorage();
    const cache = new UserSyncCache({
      indexedDB: idb,
      keyRange: idb.keyRange,
      localStorage: storage,
      persistIntervalMs: 5000,
    });
    const did = 'did:plc:coalesce';

    await cache.set(did, { status: 'fetching' });
    await cache.flush(did);
    assert.deepStrictEqual(idb.openVersions, [DB_VERSION]);
    assert.strictEqual(idb.putLog.filter((p) => p.store === 'user_sync').length, 1);
    assert.strictEqual(idb.putLog.filter((p) => p.store === 'user_sync_chunks').length, 0);

    // Rapid subsequent progress updates coalesce into a single pending write.
    await cache.updateProgress(did, 1, 10, 'Step 1');
    await cache.updateProgress(did, 2, 10, 'Step 2');
    await cache.updateProgress(did, 3, 10, 'Step 3');
    assert.strictEqual(idb.putLog.filter((p) => p.store === 'user_sync').length, 1);
    assert.strictEqual(cache.pendingWrites.has(did), true);

    await cache.flush(did);
    assert.strictEqual(idb.putLog.filter((p) => p.store === 'user_sync').length, 2);
    assert.strictEqual(idb.putLog.filter((p) => p.store === 'user_sync_chunks').length, 0);
    assert.strictEqual(cache.pendingWrites.has(did), false);
    assert.strictEqual(idb.getMetaRecord(did).progress.processed, 3);
  });

  await t.test(
    'chunks large follow lists across multiple records and reassembles in order',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:large-list';
      const count = FOLLOWINGS_CHUNK_SIZE * 5 + 17; // 1,267 accounts -> 6 chunks
      const followings = makeFollowings(count);

      await cache.set(did, { status: 'completed', followings });
      await cache.flush(did);

      // Metadata record stores chunk info without inline followings.
      const meta = idb.getMetaRecord(did);
      assert.strictEqual(meta.followingsChunked, true);
      assert.strictEqual(meta.chunkCount, 6);
      assert.strictEqual(meta.chunkSize, FOLLOWINGS_CHUNK_SIZE);
      assert.strictEqual('followings' in meta, false);

      // Chunks store holds 6 records keyed by [did, 0..5] with exact slice sizes.
      const chunks = idb.getChunkEntries(did);
      assert.strictEqual(chunks.length, 6);
      assert.deepStrictEqual(
        chunks.map((c) => c.key),
        [
          [did, 0],
          [did, 1],
          [did, 2],
          [did, 3],
          [did, 4],
          [did, 5],
        ],
      );
      assert.deepStrictEqual(
        chunks.map((c) => c.value.length),
        [250, 250, 250, 250, 250, 17],
      );

      // Fresh cache instance hydrates all 1,267 accounts in exact original order.
      const coldCache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const loaded = await coldCache.get(did);
      assert.strictEqual(loaded.followings.length, count);
      assert.strictEqual(loaded.followings[0].did, 'did:plc:acct-0');
      assert.strictEqual(loaded.followings[250].did, 'did:plc:acct-250');
      assert.strictEqual(loaded.followings[count - 1].did, `did:plc:acct-${count - 1}`);
      // Internal storage metadata is not leaked onto the hydrated entry.
      assert.strictEqual('followingsChunked' in loaded, false);
      assert.strictEqual('chunkCount' in loaded, false);
    },
  );

  await t.test(
    'writes only dirty chunks during incremental enrichment, unfollow, and metadata updates',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:incremental';
      const followings = makeFollowings(1260); // 6 chunks: 0..5

      await cache.set(did, { status: 'enriching', followings });
      await cache.flush(did);
      idb.resetLogs();

      // 1. Enrich a single account in chunk 2 (index 512) via dirtyIndices.
      followings[512].criteria.followersCount = 99999;
      await cache.updateProgress(
        did,
        512,
        1260,
        'Analyzing activity (512/1260)...',
        { followings },
        { dirtyIndices: [512] },
      );
      await cache.flush(did);

      assert.strictEqual(idb.txLog.length, 1);
      assert.deepStrictEqual(idb.txLog[0].storeNames, ['user_sync', 'user_sync_chunks']);
      assert.deepStrictEqual(
        idb.putLog.filter((p) => p.store === 'user_sync_chunks').map((p) => p.key),
        [[did, 2]],
      );
      assert.strictEqual(idb.deleteLog.length, 0);

      // 2. Coalesce updates in chunks 0 and 4 before flushing -> writes only chunks 0 and 4.
      idb.resetLogs();
      followings[5].criteria.followersCount = 1111;
      await cache.set(did, { followings }, { dirtyIndices: [5] });
      followings[1005].criteria.followersCount = 2222;
      await cache.set(did, { followings }, { dirtyIndices: [1005] });
      await cache.flush(did);

      assert.strictEqual(idb.txLog.length, 1);
      const writtenChunkIndices = idb.putLog
        .filter((p) => p.store === 'user_sync_chunks')
        .map((p) => p.key[1])
        .sort((a, b) => a - b);
      assert.deepStrictEqual(writtenChunkIndices, [0, 4]);

      // 3. Unfollow / preview update by dirtyDids -> writes only the owning chunk (chunk 5).
      idb.resetLogs();
      followings[1255].followingUri = null;
      await cache.set(did, { followings }, { dirtyDids: ['did:plc:acct-1255'] });
      await cache.flush(did);

      assert.deepStrictEqual(
        idb.putLog.filter((p) => p.store === 'user_sync_chunks').map((p) => p.key),
        [[did, 5]],
      );

      // 4. Metadata-only update (e.g. skipMutuals) -> writes ONLY user_sync, zero chunk writes.
      idb.resetLogs();
      await cache.set(did, { skipMutuals: true });
      await cache.flush(did);

      assert.strictEqual(idb.txLog.length, 1);
      assert.deepStrictEqual(idb.txLog[0].storeNames, ['user_sync']);
      assert.strictEqual(idb.putLog.filter((p) => p.store === 'user_sync_chunks').length, 0);

      // 5. Cold reload verifies all incremental edits survived without corrupting untouched chunks.
      const reloaded = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(reloaded.followings.length, 1260);
      assert.strictEqual(reloaded.followings[5].criteria.followersCount, 1111);
      assert.strictEqual(reloaded.followings[512].criteria.followersCount, 99999);
      assert.strictEqual(reloaded.followings[1005].criteria.followersCount, 2222);
      assert.strictEqual(reloaded.followings[1255].followingUri, null);
      assert.strictEqual(reloaded.followings[750].criteria.followersCount, 7500); // untouched chunk 3
      assert.strictEqual(reloaded.skipMutuals, true);
    },
  );

  await t.test(
    'deletes stale trailing chunks atomically when the follow list shrinks',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:shrink';

      // Start with 1,260 items (6 chunks: 0..5).
      await cache.set(did, { status: 'completed', followings: makeFollowings(1260, 'old') });
      await cache.flush(did);
      assert.strictEqual(idb.getChunkEntries(did).length, 6);

      // Shrink to 300 items (2 chunks: 0..1).
      idb.resetLogs();
      await cache.set(did, { status: 'completed', followings: makeFollowings(300, 'new') });
      await cache.flush(did);

      // Single readwrite transaction updated metadata, wrote chunks 0..1, and pruned >= 2.
      assert.strictEqual(idb.txLog.length, 1);
      assert.deepStrictEqual(idb.txLog[0].storeNames, ['user_sync', 'user_sync_chunks']);
      assert.strictEqual(idb.getMetaRecord(did).chunkCount, 2);
      assert.deepStrictEqual(
        idb.getChunkEntries(did).map((c) => c.key),
        [
          [did, 0],
          [did, 1],
        ],
      );

      // Reload from a fresh instance -> exact 300 items, no resurrected trailing chunks.
      const reloaded = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(reloaded.followings.length, 300);
      assert.strictEqual(reloaded.followings[0].did, 'did:plc:new-0');
      assert.strictEqual(reloaded.followings[299].did, 'did:plc:new-299');

      // In-place splice shrink is also detected and prunes trailing chunks.
      const current = await cache.get(did);
      current.followings.splice(100);
      await cache.set(did, { followings: current.followings }, { dirtyIndices: [0] });
      await cache.flush(did);
      assert.strictEqual(idb.getMetaRecord(did).chunkCount, 1);
      assert.deepStrictEqual(
        idb.getChunkEntries(did).map((c) => c.key),
        [[did, 0]],
      );

      // Shrinking to empty list deletes all chunks for the DID.
      await cache.set(did, { followings: [] });
      await cache.flush(did);
      assert.strictEqual(idb.getMetaRecord(did).chunkCount, 0);
      assert.strictEqual(idb.getChunkEntries(did).length, 0);
      assert.deepStrictEqual((await cache.reload(did)).followings, []);
    },
  );

  await t.test(
    'upgrades v1 database, reads legacy inline followings, and converts cleanly on next save',
    async () => {
      const did = 'did:plc:legacy-v1';
      const legacyFollowings = makeFollowings(600, 'v1');
      // Seed an existing v1 database with only `user_sync` and inline `followings`.
      const idb = createFakeIndexedDB({
        initialVersion: 1,
        seedMeta: {
          [did]: {
            status: 'completed',
            progress: { processed: 600, total: 600, currentStage: 'Done' },
            followings: legacyFollowings,
          },
        },
      });
      const storage = createFakeStorage();

      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        localStorage: storage,
        persistIntervalMs: 5000,
      });

      // get() upgrades DB to v2 and reads the legacy v1 inline record seamlessly.
      const loaded = await cache.get(did);
      assert.strictEqual(idb.version, DB_VERSION);
      assert.strictEqual(loaded.schemaVersion, CACHE_SCHEMA_VERSION);
      assert.strictEqual(loaded.followings.length, 600);
      assert.strictEqual(loaded.followings[599].did, 'did:plc:v1-599');

      // Even a metadata-only write (setLockedDids) converts the legacy record to chunked v2
      // without losing the 600 followings.
      await cache.setLockedDids(did, ['did:plc:v1-0']);
      await cache.flush(did);

      const meta = idb.getMetaRecord(did);
      assert.strictEqual(meta.followingsChunked, true);
      assert.strictEqual(meta.chunkCount, 3);
      assert.strictEqual('followings' in meta, false);
      assert.strictEqual(idb.getChunkEntries(did).length, 3);

      // Cold reload reads the converted v2 chunks cleanly.
      const reloaded = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        localStorage: storage,
      }).get(did);
      assert.strictEqual(reloaded.followings.length, 600);
      assert.strictEqual(reloaded.followings[250].did, 'did:plc:v1-250');
      assert.deepStrictEqual(reloaded.lockedDids, ['did:plc:v1-0']);
    },
  );

  await t.test(
    'supports setLocal and cross-tab reload for both legacy and chunked records',
    async () => {
      const idb = createFakeIndexedDB({ initialVersion: 1 });
      const storage = createFakeStorage();
      const did = 'did:plc:migrate';

      idb.setMetaRecord(did, {
        status: 'enriching',
        progress: { processed: 5, total: 20, currentStage: 'From other tab' },
        followings: [],
      });

      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        localStorage: storage,
        persistIntervalMs: 5000,
      });

      const loaded = await cache.get(did);
      assert.strictEqual(loaded.schemaVersion, CACHE_SCHEMA_VERSION);
      assert.strictEqual(loaded.progress.processed, 5);

      // setLocal updates memory only and never schedules an IndexedDB write.
      cache.setLocal(did, { runningElsewhere: true });
      assert.strictEqual((await cache.get(did)).runningElsewhere, true);
      assert.strictEqual(cache.pendingWrites.has(did), false);

      // Simulate another tab writing chunked v2 progress and reload() picking it up.
      const tab2 = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        localStorage: storage,
        persistIntervalMs: 5000,
      });
      await tab2.set(did, {
        status: 'completed',
        progress: { processed: 20, total: 20, currentStage: 'Done' },
        followings: makeFollowings(300, 'tab2'),
      });
      await tab2.flush(did);

      const reloaded = await cache.reload(did);
      assert.strictEqual(reloaded.status, 'completed');
      assert.strictEqual(reloaded.schemaVersion, CACHE_SCHEMA_VERSION);
      assert.strictEqual(reloaded.followings.length, 300);
      assert.strictEqual(reloaded.followings[299].did, 'did:plc:tab2-299');
    },
  );

  await t.test(
    'isolates multiple DIDs (including prefix/colon DIDs) on clear and preserves lockedDids',
    async () => {
      const idb = createFakeIndexedDB();
      const storage = createFakeStorage();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        localStorage: storage,
        persistIntervalMs: 5000,
      });

      const didA = 'did:web:alice';
      const didASub = 'did:web:alice:sub';
      const didB = 'did:plc:bob';

      await cache.setLockedDids(didA, ['did:plc:keep-a']);
      await cache.set(didA, { status: 'completed', followings: makeFollowings(520, 'a') });
      await cache.set(didASub, { status: 'completed', followings: makeFollowings(300, 'sub') });
      await cache.set(didB, { status: 'completed', followings: makeFollowings(260, 'b') });
      await cache.flushAll();

      assert.strictEqual(idb.getChunkEntries(didA).length, 3);
      assert.strictEqual(idb.getChunkEntries(didASub).length, 2);
      assert.strictEqual(idb.getChunkEntries(didB).length, 2);

      // Clearing didA deletes only didA metadata and chunks, leaving didASub and didB intact.
      await cache.clear(didA);

      assert.strictEqual(idb.hasMetaRecord(didA), false);
      assert.strictEqual(idb.getChunkEntries(didA).length, 0);
      assert.deepStrictEqual(await cache.getLockedDids(didA), ['did:plc:keep-a']);
      assert.deepStrictEqual(JSON.parse(storage.getItem(`nimbye_locked_${didA}`)), [
        'did:plc:keep-a',
      ]);

      assert.strictEqual(idb.hasMetaRecord(didASub), true);
      assert.strictEqual(idb.getChunkEntries(didASub).length, 2);
      assert.strictEqual(idb.hasMetaRecord(didB), true);
      assert.strictEqual(idb.getChunkEntries(didB).length, 2);

      const cold = new UserSyncCache({ indexedDB: idb, keyRange: idb.keyRange });
      assert.strictEqual((await cold.get(didASub)).followings.length, 300);
      assert.strictEqual((await cold.get(didB)).followings.length, 260);
    },
  );

  await t.test(
    'retains dirty chunks after a failed write transaction and retries on next flush',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:retry-write';
      const followings = makeFollowings(520); // 3 chunks

      await cache.set(did, { status: 'enriching', followings });
      await cache.flush(did);
      idb.resetLogs();

      // Mutate chunk 1, simulate a failed transaction.
      followings[260].criteria.followersCount = 7777;
      idb.setFailNextWrite(true);
      await cache.set(did, { followings }, { dirtyIndices: [260] });
      await cache.flush(did);

      // Rolled back in DB; chunk 1 is still marked dirty in memory.
      const preRetryReload = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(preRetryReload.followings[260].criteria.followersCount, 2600);

      // Next metadata-only persist retries the still-dirty chunk 1 automatically.
      idb.resetLogs();
      await cache.set(did, { status: 'completed' });
      await cache.flush(did);

      assert.deepStrictEqual(
        idb.putLog.filter((p) => p.store === 'user_sync_chunks').map((p) => p.key),
        [[did, 1]],
      );
      const postRetryReload = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(postRetryReload.followings[260].criteria.followersCount, 7777);
      assert.strictEqual(postRetryReload.status, 'completed');
    },
  );

  await t.test('re-chunks cleanly when opened with a different chunkSize', async () => {
    const idb = createFakeIndexedDB();
    const did = 'did:plc:rechunk';
    const writer = new UserSyncCache({
      indexedDB: idb,
      keyRange: idb.keyRange,
      chunkSize: 100,
      persistIntervalMs: 5000,
    });
    await writer.set(did, { status: 'completed', followings: makeFollowings(350) });
    await writer.flush(did);
    assert.strictEqual(idb.getChunkEntries(did).length, 4);

    // Open with default chunkSize (250): reads all 350 and re-chunks to 2 chunks on next write.
    const reader = new UserSyncCache({
      indexedDB: idb,
      keyRange: idb.keyRange,
      chunkSize: 250,
      persistIntervalMs: 5000,
    });
    const loaded = await reader.get(did);
    assert.strictEqual(loaded.followings.length, 350);

    await reader.set(did, { skipMutuals: true });
    await reader.flush(did);
    assert.strictEqual(idb.getMetaRecord(did).chunkCount, 2);
    assert.strictEqual(idb.getChunkEntries(did).length, 2);
    assert.strictEqual((await reader.reload(did)).followings.length, 350);
  });

  await t.test('retries opening IndexedDB after a transient open error', async () => {
    const idb = createFakeIndexedDB({ failOpenOnce: true });
    const cache = new UserSyncCache({
      indexedDB: idb,
      keyRange: idb.keyRange,
      persistIntervalMs: 0,
    });
    const did = 'did:plc:retry-open';

    // First call fails to open IDB and falls back to memory; dbPromise is cleared.
    const fallback = await cache.get(did);
    assert.strictEqual(fallback.status, 'idle');
    assert.strictEqual(idb.openAttempts, 1);

    // Clear in-memory entry so the next get() tries _getDB() again and succeeds.
    cache.store.delete(did);
    idb.setMetaRecord(did, {
      status: 'completed',
      progress: { total: 1, processed: 1 },
      followings: [],
    });
    const recovered = await cache.get(did);
    assert.strictEqual(recovered.status, 'completed');
    assert.strictEqual(idb.openAttempts, 2);
  });

  await t.test(
    'falls back to memory when IndexedDB upgrade is blocked and closes late connections',
    async () => {
      const idb = createFakeIndexedDB({ blockOpenOnce: true, initialVersion: 1 });
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        openBlockedTimeoutMs: 25,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:blocked';

      // Permanently blocked upgrade rejects after grace period and falls back to memory.
      const fallback = await cache.get(did);
      assert.strictEqual(fallback.status, 'idle');
      assert.strictEqual(idb.openAttempts, 1);

      // If the blocked request later unblocks and fires onsuccess, the stale handle is closed.
      idb.unblockOpen();
      assert.strictEqual(idb.closeCount, 1);

      // Next cold get retries opening cleanly and succeeds.
      cache.store.delete(did);
      idb.setMetaRecord(did, {
        status: 'completed',
        progress: { total: 1, processed: 1 },
        followings: [],
      });
      const recovered = await cache.get(did);
      assert.strictEqual(recovered.status, 'completed');
      assert.strictEqual(idb.openAttempts, 2);
    },
  );

  await t.test('succeeds when a transient IndexedDB onblocked clears before timeout', async () => {
    const idb = createFakeIndexedDB({ blockOpenOnce: true, initialVersion: 1 });
    const did = 'did:plc:transient-block';
    idb.setMetaRecord(did, {
      status: 'completed',
      progress: { total: 1, processed: 1 },
      followings: makeFollowings(2),
    });
    const cache = new UserSyncCache({
      indexedDB: idb,
      keyRange: idb.keyRange,
      openBlockedTimeoutMs: 200,
      persistIntervalMs: 5000,
    });

    const loadPromise = cache.get(did);
    setTimeout(() => idb.unblockOpen(), 10);
    const loaded = await loadPromise;
    assert.strictEqual(loaded.status, 'completed');
    assert.strictEqual(loaded.followings.length, 2);
    assert.strictEqual(idb.closeCount, 0);
  });

  await t.test(
    'recovers automatically when browser forcibly closes IndexedDB (onclose)',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:onclose';

      await cache.set(did, { status: 'enriching', followings: makeFollowings(10) });
      await cache.flush(did);
      assert.strictEqual(idb.openAttempts, 1);

      // Simulate browser storage eviction firing db.onclose.
      idb.simulateUnexpectedClose();
      assert.strictEqual(cache.dbPromise, null);

      // Next persist transparently reopens the database.
      await cache.set(did, { status: 'completed' });
      await cache.flush(did);
      assert.strictEqual(idb.openAttempts, 2);
      assert.strictEqual(idb.getMetaRecord(did).status, 'completed');
    },
  );

  await t.test(
    'markFollowingsDirty schedules persistence and flushAll persists marked chunks',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:mark-dirty';
      const followings = makeFollowings(520);

      await cache.set(did, { status: 'enriching', followings });
      await cache.flush(did);
      idb.resetLogs();

      // Mutate an item in chunk 1 and call markFollowingsDirty without calling set().
      followings[260].criteria.followersCount = 54321;
      cache.markFollowingsDirty(did, [260]);
      assert.strictEqual(cache.pendingWrites.has(did), true);

      await cache.flushAll();
      assert.deepStrictEqual(
        idb.putLog.filter((p) => p.store === 'user_sync_chunks').map((p) => p.key),
        [[did, 1]],
      );

      const reloaded = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(reloaded.followings[260].criteria.followersCount, 54321);
    },
  );

  await t.test(
    'flush retries restored dirty chunks after a failed write and bounds persistent failures',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:flush-retry';
      const followings = makeFollowings(520);

      await cache.set(did, { status: 'enriching', followings });
      await cache.flush(did);
      idb.resetLogs();

      // Fail a write; flush should attempt once, restore dirty chunk 1, and exit cleanly.
      followings[260].criteria.followersCount = 8888;
      idb.setFailNextWrite(true);
      await cache.set(did, { followings }, { dirtyIndices: [260] });
      await cache.flush(did);
      assert.strictEqual(idb.txLog.length, 1);
      assert.strictEqual(cache.pendingWrites.has(did), false);

      // Direct flush() (with no new set()) retries the restored dirty chunk 1 and succeeds.
      idb.resetLogs();
      await cache.flush(did);
      assert.strictEqual(idb.txLog.length, 1);
      assert.deepStrictEqual(
        idb.putLog.filter((p) => p.store === 'user_sync_chunks').map((p) => p.key),
        [[did, 1]],
      );

      // Persistent failures (e.g. QuotaExceededError) must not infinite-loop in flush().
      idb.resetLogs();
      followings[10].criteria.followersCount = 1234;
      idb.setFailAllWrites(true);
      await cache.set(did, { followings }, { dirtyIndices: [10] });
      await cache.flush(did);
      assert.strictEqual(idb.txLog.length, 1);

      // Calling flush() again attempts at most one bounded retry and exits.
      idb.resetLogs();
      await cache.flush(did);
      assert.strictEqual(idb.txLog.length, 1);
      idb.setFailAllWrites(false);
    },
  );

  await t.test(
    'same-length followings array replacement with dirty hints triggers a full chunk rewrite',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:replace-same-len';
      const original = makeFollowings(520, 'orig');

      await cache.set(did, { status: 'completed', followings: original });
      await cache.flush(did);
      idb.resetLogs();

      // Replace with a brand-new array of the exact same length while passing dirtyIndices.
      const replaced = makeFollowings(520, 'rep');
      await cache.set(did, { followings: replaced }, { dirtyIndices: [0] });
      await cache.flush(did);

      assert.deepStrictEqual(
        idb.putLog.filter((p) => p.store === 'user_sync_chunks').map((p) => p.key),
        [
          [did, 0],
          [did, 1],
          [did, 2],
        ],
      );

      // Also verify same-length replacement with dirtyDids rewrites all chunks.
      idb.resetLogs();
      const replacedAgain = makeFollowings(520, 'rep2');
      await cache.set(did, { followings: replacedAgain }, { dirtyDids: ['did:plc:rep2-0'] });
      await cache.flush(did);

      assert.deepStrictEqual(
        idb.putLog.filter((p) => p.store === 'user_sync_chunks').map((p) => p.key),
        [
          [did, 0],
          [did, 1],
          [did, 2],
        ],
      );

      const reloaded = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(reloaded.followings[0].did, 'did:plc:rep2-0');
      assert.strictEqual(reloaded.followings[519].did, 'did:plc:rep2-519');
    },
  );

  await t.test('reload racing with clear never resurrects logged-out data', async () => {
    const idb = createFakeIndexedDB();
    const cache = new UserSyncCache({
      indexedDB: idb,
      keyRange: idb.keyRange,
      persistIntervalMs: 5000,
    });
    const did = 'did:plc:reload-race';

    await cache.set(did, { status: 'completed', followings: makeFollowings(300) });
    await cache.flush(did);

    // Pause the reload's readonly transaction after it snapshots pre-clear DB data.
    const releaseRead = idb.pauseNextRead();
    const reloadPromise = cache.reload(did);

    // Clear while reload is mid-flight, then allow the stale read to resolve.
    const clearPromise = cache.clear(did);
    releaseRead();

    const [reloaded] = await Promise.all([reloadPromise, clearPromise]);
    assert.strictEqual(reloaded.status, 'idle');
    assert.deepStrictEqual(reloaded.followings, []);
    assert.strictEqual((await cache.get(did)).status, 'idle');
    assert.strictEqual(idb.hasMetaRecord(did), false);
    assert.strictEqual(idb.getChunkEntries(did).length, 0);
  });

  await t.test(
    'deduplicates concurrent cold get() and set() without clobbering state',
    async () => {
      const idb = createFakeIndexedDB();
      const did = 'did:plc:cold-race';
      const seeder = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      await seeder.set(did, { status: 'completed', followings: makeFollowings(300) });
      await seeder.flush(did);

      const cold = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      idb.resetLogs();

      // Start a cold get() and concurrent set() while the initial DB read is paused.
      const releaseRead = idb.pauseNextRead();
      const getPromise = cold.get(did);
      const setPromise = cold.set(did, { status: 'enriching', skipMutuals: true });
      releaseRead();

      const [loaded, updated] = await Promise.all([getPromise, setPromise]);
      assert.strictEqual(idb.txLog.filter((tx) => tx.mode === 'readonly').length, 1);
      assert.strictEqual(loaded.followings.length, 300);
      assert.strictEqual(updated.status, 'enriching');
      assert.strictEqual(updated.skipMutuals, true);
      assert.strictEqual(updated.followings.length, 300);

      await cold.flush(did);
      const persisted = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(persisted.status, 'enriching');
      assert.strictEqual(persisted.skipMutuals, true);
      assert.strictEqual(persisted.followings.length, 300);
    },
  );

  await t.test(
    'detects in-place followings shrink occurring before a scheduled persist executes',
    async () => {
      const idb = createFakeIndexedDB();
      const cache = new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
        persistIntervalMs: 5000,
      });
      const did = 'did:plc:inplace-shrink';
      const followings = makeFollowings(300); // 2 chunks: 250 + 50

      await cache.set(did, { status: 'enriching', followings });
      await cache.flush(did);
      idb.resetLogs();

      // Schedule a metadata-only persist, then shrink the in-memory array in place before flush.
      await cache.set(did, { skipMutuals: true });
      const entry = await cache.get(did);
      entry.followings.splice(200);
      await cache.flush(did);

      assert.strictEqual(idb.getMetaRecord(did).chunkCount, 1);
      assert.deepStrictEqual(
        idb.getChunkEntries(did).map((c) => c.key),
        [[did, 0]],
      );
      assert.strictEqual(idb.getChunkEntries(did)[0].value.length, 200);

      const reloaded = await new UserSyncCache({
        indexedDB: idb,
        keyRange: idb.keyRange,
      }).get(did);
      assert.strictEqual(reloaded.followings.length, 200);
    },
  );
});
