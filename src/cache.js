// Cache to store followings, sync progress, and interaction history for each user.
// Keyed by user DID with browser-native IndexedDB persistence and in-memory test fallback.
//
// IndexedDB schema (NimbyeCache v2):
// - `user_sync` (key: did): sync metadata (status, progress, timestamps, interactions,
//   lockedDids) plus `{ followingsChunked: true, chunkCount, chunkSize }`, without inline
//   `followings`.
// - `user_sync_chunks` (key: [did, chunkIndex]): slices of `followings` of at most
//   `chunkSize` items. Compound array keys guarantee ascending numeric chunk order and
//   exact per-DID IDBKeyRange isolation (even when DIDs share prefixes or contain colons).
//
// Legacy v1 records in `user_sync` with inline `entry.followings` are read transparently
// and converted to chunked v2 storage on the next persist.

const isBrowser = typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';

/**
 * Version of the shape of a cache entry. Bump it and add a step to `migrate()` when a change
 * can't be read by older code paths. v2 added `criteria.unknown`, `completedAt` and this field;
 * v1 entries are readable as-is.
 */
export const CACHE_SCHEMA_VERSION = 2;

/** IndexedDB database schema version. v2 splits `followings` into `user_sync_chunks`. */
export const DB_VERSION = 2;

/** Number of following entries stored per IndexedDB chunk record. */
export const FOLLOWINGS_CHUNK_SIZE = 250;

/** Writes to IndexedDB are coalesced to at most one per entry in this window. */
const PERSIST_INTERVAL_MS = 1000;

/**
 * Grace period when an IndexedDB upgrade is blocked by an older tab before falling back
 * to in-memory storage instead of hanging startup indefinitely.
 */
const OPEN_BLOCKED_TIMEOUT_MS = 2000;

function migrate(entry) {
  if (!entry || entry.schemaVersion === CACHE_SCHEMA_VERSION) return entry;
  return { ...entry, schemaVersion: CACHE_SCHEMA_VERSION };
}

function stripStorageMeta(record) {
  const copy = { ...record };
  delete copy.followingsChunked;
  delete copy.chunkCount;
  delete copy.chunkSize;
  return copy;
}

function buildMetaRecord(entry, chunkCount, chunkSize) {
  const meta = { ...entry };
  delete meta.followings;
  meta.followingsChunked = true;
  meta.chunkCount = chunkCount;
  meta.chunkSize = chunkSize;
  return meta;
}

function reassembleChunks(chunks) {
  const followings = [];
  for (const chunk of chunks) {
    if (!Array.isArray(chunk)) continue;
    for (const item of chunk) {
      followings.push(item);
    }
  }
  return followings;
}

export class UserSyncCache {
  constructor({
    indexedDB: idb,
    keyRange,
    localStorage: storage,
    persistIntervalMs,
    chunkSize,
    openBlockedTimeoutMs,
  } = {}) {
    this.store = new Map(); // In-memory fallback (used for Node environment and active browser sessions)
    this.dbName = 'NimbyeCache';
    this.dbVersion = DB_VERSION;
    this.storeName = 'user_sync';
    this.chunksStoreName = 'user_sync_chunks';
    this.chunkSize =
      Number.isInteger(chunkSize) && chunkSize > 0 ? chunkSize : FOLLOWINGS_CHUNK_SIZE;
    this.openBlockedTimeoutMs = openBlockedTimeoutMs ?? OPEN_BLOCKED_TIMEOUT_MS;
    this.dbPromise = null;
    this.activeDb = null;
    this.pendingWrites = new Map(); // did -> timer id for a scheduled IndexedDB write
    this.inFlightPersists = new Map(); // did -> serialized IndexedDB write/clear promise
    this.inFlightLoads = new Map(); // did -> { epoch, promise } deduplicating concurrent cold get()s
    this.lastWriteAt = new Map(); // did -> time of the last IndexedDB write
    this.dirtyChunks = new Map(); // did -> Set<chunkIndex> pending write
    this.allChunksDirty = new Set(); // dids requiring a full chunk rewrite (replace/shrink/v1 migration)
    this.persistedChunkCounts = new Map(); // did -> last known chunk count persisted in IndexedDB
    this.lastKnownLengths = new Map(); // did -> last observed followings.length (detects in-place splices)
    this.clearEpoch = new Map(); // did -> incremented on clear() so stale async work bails out
    this.idb = idb ?? (isBrowser ? window.indexedDB : null);
    const defaultKeyRange =
      (isBrowser && window.IDBKeyRange) ||
      (typeof globalThis !== 'undefined' && globalThis.IDBKeyRange) ||
      null;
    this.keyRange = keyRange ?? defaultKeyRange;
    this.storage =
      storage ??
      (isBrowser && typeof window.localStorage !== 'undefined' ? window.localStorage : null);
    this.persistIntervalMs = persistIntervalMs ?? PERSIST_INTERVAL_MS;
    if (isBrowser && !idb) {
      // Write anything still pending when the tab is hidden or closed.
      window.addEventListener('pagehide', () => this.flushAll());
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') this.flushAll();
      });
    }
  }

  _chunkRange(did, startIndex = 0) {
    const lower = [did, startIndex];
    const upper = [did, Infinity];
    if (this.keyRange) {
      return this.keyRange.bound(lower, upper);
    }
    return { lower, upper, lowerOpen: false, upperOpen: false };
  }

  _hasDirtyChunks(did) {
    return this.allChunksDirty.has(did) || (this.dirtyChunks.get(did)?.size ?? 0) > 0;
  }

  _markAllChunksDirty(did) {
    this.allChunksDirty.add(did);
    this.dirtyChunks.delete(did);
  }

  /**
   * Marks the chunks covering the given following array indices as dirty so the next persist
   * writes only those chunks instead of structured-cloning the full list. Schedules a
   * coalesced persist when at least one valid index is marked.
   */
  markFollowingsDirty(did, indices) {
    const entry = this.store.get(did);
    const len = entry?.followings?.length ?? 0;
    let dirtySet = this.dirtyChunks.get(did);
    let marked = false;
    for (const idx of indices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= len) continue;
      marked = true;
      if (!this.allChunksDirty.has(did)) {
        if (!dirtySet) {
          dirtySet = new Set();
          this.dirtyChunks.set(did, dirtySet);
        }
        dirtySet.add(Math.floor(idx / this.chunkSize));
      }
    }
    if (marked) {
      this._schedulePersist(did);
    }
  }

  _markDirtyFromDids(did, followings, dirtyDids) {
    if (this.allChunksDirty.has(did)) return;
    const targets = new Set(dirtyDids);
    if (targets.size === 0) return;
    let dirtySet = this.dirtyChunks.get(did);
    for (let i = 0; i < followings.length; i++) {
      if (targets.has(followings[i]?.did)) {
        if (!dirtySet) {
          dirtySet = new Set();
          this.dirtyChunks.set(did, dirtySet);
        }
        dirtySet.add(Math.floor(i / this.chunkSize));
      }
    }
  }

  // Opens the IndexedDB connection once and shares it between callers.
  _getDB() {
    if (!this.idb) return Promise.resolve(null);
    if (!this.dbPromise) {
      this.dbPromise = this._openDB().catch((err) => {
        this.dbPromise = null; // allow a later retry
        throw err;
      });
    }
    return this.dbPromise;
  }

  _openDB() {
    return new Promise((resolve, reject) => {
      const request = this.idb.open(this.dbName, this.dbVersion);
      let settled = false;
      let blockedTimer = null;

      const clearBlockedTimer = () => {
        if (blockedTimer !== null) {
          clearTimeout(blockedTimer);
          blockedTimer = null;
        }
      };

      const finish = (db) => {
        clearBlockedTimer();
        if (settled) {
          // Opened after our blocked grace timeout already rejected; close to avoid leaking.
          db?.close?.();
          return;
        }
        settled = true;
        this.activeDb = db;
        const detachIfCurrent = () => {
          if (this.activeDb === db) {
            this.activeDb = null;
            this.dbPromise = null;
          }
        };
        db.onversionchange = () => {
          db.close?.();
          detachIfCurrent();
        };
        db.onclose = () => {
          detachIfCurrent();
        };
        resolve(db);
      };

      const fail = (err) => {
        clearBlockedTimer();
        if (settled) return;
        settled = true;
        reject(err);
      };

      request.onblocked = () => {
        if (settled || blockedTimer !== null) return;
        blockedTimer = setTimeout(() => {
          blockedTimer = null;
          fail(new Error('IndexedDB open blocked by another tab'));
        }, this.openBlockedTimeoutMs);
      };

      request.onupgradeneeded = (e) => {
        clearBlockedTimer();
        const db = e.target.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
        if (!db.objectStoreNames.contains(this.chunksStoreName)) {
          db.createObjectStore(this.chunksStoreName);
        }
      };

      request.onsuccess = (e) => finish(e.target.result);

      request.onerror = (e) => {
        console.error('IndexedDB open error:', e.target.error);
        fail(e.target.error);
      };
    });
  }

  async _readEntryFromDB(did) {
    const db = await this._getDB();
    if (!db) return null;

    const hasChunksStore = db.objectStoreNames.contains(this.chunksStoreName);
    const storeNames = hasChunksStore ? [this.storeName, this.chunksStoreName] : [this.storeName];

    const raw = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      try {
        const transaction = db.transaction(storeNames, 'readonly');
        const metaStore = transaction.objectStore(this.storeName);
        const metaReq = metaStore.get(did);

        metaReq.onsuccess = () => {
          const metaResult = metaReq.result;
          if (!metaResult) {
            finish(null);
            return;
          }

          if (metaResult.followingsChunked) {
            const expectedChunks = metaResult.chunkCount ?? 0;
            if (expectedChunks === 0 || !hasChunksStore) {
              finish({ meta: metaResult, chunks: [], isLegacy: false });
              return;
            }
            const chunksStore = transaction.objectStore(this.chunksStoreName);
            const chunksReq = chunksStore.getAll(this._chunkRange(did, 0));
            chunksReq.onsuccess = () => {
              finish({ meta: metaResult, chunks: chunksReq.result || [], isLegacy: false });
            };
            chunksReq.onerror = () =>
              fail(chunksReq.error || new Error('IndexedDB chunk read error'));
          } else {
            finish({ meta: metaResult, chunks: null, isLegacy: true });
          }
        };

        metaReq.onerror = () => fail(metaReq.error || new Error('IndexedDB read error'));
        transaction.onerror = () =>
          fail(transaction.error || new Error('IndexedDB transaction error'));
        transaction.onabort = () =>
          fail(transaction.error || new Error('IndexedDB transaction aborted'));
      } catch (err) {
        fail(err);
      }
    });

    if (!raw) return null;

    if (raw.isLegacy) {
      const followings = Array.isArray(raw.meta.followings) ? raw.meta.followings : [];
      const data = migrate({ ...stripStorageMeta(raw.meta), followings });
      return { data, isLegacy: true, persistedChunks: null, needsRechunk: true };
    }

    const followings = reassembleChunks(raw.chunks);
    const expectedChunks = raw.meta.chunkCount ?? 0;
    const needsRechunk =
      raw.meta.chunkSize !== this.chunkSize || raw.chunks.length !== expectedChunks;
    const data = migrate({ ...stripStorageMeta(raw.meta), followings });
    return { data, isLegacy: false, persistedChunks: raw.chunks.length, needsRechunk };
  }

  _applyLoadedEntry(did, loaded) {
    this.store.set(did, loaded.data);
    this.lastKnownLengths.set(did, loaded.data.followings.length);
    if (loaded.isLegacy || loaded.needsRechunk) {
      this._markAllChunksDirty(did);
      if (loaded.isLegacy) {
        this.persistedChunkCounts.delete(did);
      } else {
        this.persistedChunkCounts.set(did, loaded.persistedChunks);
      }
    } else {
      this.allChunksDirty.delete(did);
      this.dirtyChunks.delete(did);
      this.persistedChunkCounts.set(did, loaded.persistedChunks);
    }
    return loaded.data;
  }

  async get(did) {
    // Serve directly from warm in-memory cache if already loaded in this session
    if (this.store.has(did)) {
      return this.store.get(did);
    }

    // If not in browser (e.g. Node tests) or IndexedDB fails, use in-memory store
    if (!this.idb) {
      return this._getMemoryFallback(did);
    }

    const epoch = this.clearEpoch.get(did) ?? 0;
    const existingLoad = this.inFlightLoads.get(did);
    if (existingLoad && existingLoad.epoch === epoch) {
      return existingLoad.promise;
    }

    const loadPromise = (async () => {
      try {
        const loaded = await this._readEntryFromDB(did);
        if ((this.clearEpoch.get(did) ?? 0) !== epoch) {
          return this._getMemoryFallback(did);
        }
        // Preserve newer state if another caller populated this.store while reading from DB.
        if (this.store.has(did)) {
          return this.store.get(did);
        }
        if (loaded) {
          return this._applyLoadedEntry(did, loaded);
        }
        this.persistedChunkCounts.set(did, 0);
        return this._getMemoryFallback(did);
      } catch (err) {
        console.warn('Fallback to in-memory cache due to IndexedDB get failure:', err);
        return this._getMemoryFallback(did);
      }
    })().finally(() => {
      if (this.inFlightLoads.get(did)?.promise === loadPromise) {
        this.inFlightLoads.delete(did);
      }
    });

    this.inFlightLoads.set(did, { epoch, promise: loadPromise });
    return loadPromise;
  }

  _loadLockedFromStorage(did) {
    if (!this.storage) return [];
    try {
      const raw = this.storage.getItem(`nimbye_locked_${did}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (err) {
      console.warn('Failed to load locked DIDs from localStorage:', err);
    }
    return [];
  }

  _saveLockedToStorage(did, lockedDids) {
    if (!this.storage) return;
    try {
      this.storage.setItem(`nimbye_locked_${did}`, JSON.stringify(lockedDids));
    } catch (err) {
      console.warn('Failed to save locked DIDs to localStorage:', err);
    }
  }

  _getMemoryFallback(did, preservedLockedDids = null) {
    if (!this.store.has(did)) {
      const initialLocked = preservedLockedDids ?? this._loadLockedFromStorage(did);
      this.store.set(did, {
        status: 'idle',
        error: null,
        progress: {
          total: 0,
          processed: 0,
          currentStage: 'Not started',
        },
        followings: [],
        lockedDids: initialLocked,
        interactions: {
          likedBy: [],
          repostedBy: [],
          repliedBy: [],
          messagedBy: [],
          userInteractedWith: [],
          userOutboundInteractions: [],
        },
        lastUpdated: null,
      });
      this.lastKnownLengths.set(did, 0);
    }
    return this.store.get(did);
  }

  /**
   * Merges `data` into the cache entry for `did` and schedules an IndexedDB persist.
   *
   * Pass `{ dirtyIndices }` or `{ dirtyDids }` when mutating specific accounts inside
   * `followings` in place so only the touched chunks are structured-cloned and written.
   * Replacing or resizing `followings`, or passing `followings` without dirty hints,
   * marks all chunks dirty for a full rewrite.
   */
  async set(did, data, { dirtyIndices, dirtyDids } = {}) {
    const current = await this.get(did);
    const prevLength =
      this.lastKnownLengths.get(did) ??
      (Array.isArray(current.followings) ? current.followings.length : 0);
    const lockedDids =
      data.lockedDids !== undefined
        ? data.lockedDids
        : current.lockedDids || this._loadLockedFromStorage(did);
    if (data.lockedDids !== undefined) {
      this._saveLockedToStorage(did, lockedDids);
    }
    const updated = {
      ...current,
      ...data,
      lockedDids,
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastUpdated: Date.now(),
    };
    const nextFollowings = Array.isArray(updated.followings) ? updated.followings : [];
    updated.followings = nextFollowings;
    this.store.set(did, updated);
    this.lastKnownLengths.set(did, nextFollowings.length);

    const hasFollowings = data.followings !== undefined;
    const replacedFollowings = hasFollowings && nextFollowings !== current.followings;
    const hasHints = dirtyIndices !== undefined || dirtyDids !== undefined;

    if (nextFollowings.length !== prevLength || replacedFollowings) {
      this._markAllChunksDirty(did);
    } else if (hasHints) {
      if (dirtyIndices !== undefined) {
        this.markFollowingsDirty(did, dirtyIndices);
      }
      if (dirtyDids !== undefined) {
        this._markDirtyFromDids(did, nextFollowings, dirtyDids);
      }
    } else if (hasFollowings) {
      this._markAllChunksDirty(did);
    }

    this._schedulePersist(did);
    return updated;
  }

  /**
   * Persists an entry to IndexedDB at most once per PERSIST_INTERVAL_MS. A sync updates
   * progress many times a second, so writes are coalesced and only dirty chunks (plus
   * metadata) are written on each tick. The in-memory copy is always current; call
   * flush() at milestones.
   */
  _schedulePersist(did) {
    if (!this.idb || this.pendingWrites.has(did)) return;
    const since = Date.now() - (this.lastWriteAt.get(did) ?? 0);
    const delay = Math.max(0, this.persistIntervalMs - since);
    const timer = setTimeout(() => {
      this.pendingWrites.delete(did);
      this._persist(did);
    }, delay);
    this.pendingWrites.set(did, timer);
  }

  _persist(did) {
    const epoch = this.clearEpoch.get(did) ?? 0;
    const prev = this.inFlightPersists.get(did) || Promise.resolve();
    const run = prev.then(() => this._doPersist(did, epoch));
    const tracked = run.finally(() => {
      if (this.inFlightPersists.get(did) === tracked) {
        this.inFlightPersists.delete(did);
      }
    });
    this.inFlightPersists.set(did, tracked);
    return tracked;
  }

  async _doPersist(did, epoch) {
    if ((this.clearEpoch.get(did) ?? 0) !== epoch) return;
    if (!this.store.has(did)) return;
    this.lastWriteAt.set(did, Date.now());

    let writeAll = false;
    let chunksToWrite = [];
    let tookSnapshot = false;

    try {
      const db = await this._getDB();
      if (!db || (this.clearEpoch.get(did) ?? 0) !== epoch) return;

      const entry = this.store.get(did);
      if (!entry) return;

      const followings = Array.isArray(entry.followings) ? entry.followings : [];
      const chunkCount = Math.ceil(followings.length / this.chunkSize);
      const prevPersisted = this.persistedChunkCounts.get(did);
      const lengthChanged =
        this.lastKnownLengths.has(did) && followings.length !== this.lastKnownLengths.get(did);
      this.lastKnownLengths.set(did, followings.length);

      // Snapshot dirty state immediately before opening the transaction so mutations arriving
      // while the transaction is in flight accumulate for the next persist.
      writeAll =
        this.allChunksDirty.has(did) ||
        lengthChanged ||
        (prevPersisted === undefined && chunkCount > 0);
      const pendingSet = this.dirtyChunks.get(did);
      if (writeAll) {
        chunksToWrite = Array.from({ length: chunkCount }, (_, i) => i);
      } else if (pendingSet && pendingSet.size > 0) {
        chunksToWrite = Array.from(pendingSet).filter((idx) => idx >= 0 && idx < chunkCount);
      }

      if (this.allChunksDirty.has(did)) this.allChunksDirty.delete(did);
      if (pendingSet) pendingSet.clear();
      tookSnapshot = true;

      const hasChunksStore = db.objectStoreNames.contains(this.chunksStoreName);
      const shouldPruneTrailing =
        writeAll || (prevPersisted !== undefined && chunkCount < prevPersisted);
      const needsChunksStore = hasChunksStore && (chunksToWrite.length > 0 || shouldPruneTrailing);
      const storeNames = needsChunksStore
        ? [this.storeName, this.chunksStoreName]
        : [this.storeName];
      const metaRecord = hasChunksStore
        ? buildMetaRecord(entry, chunkCount, this.chunkSize)
        : entry;

      await new Promise((resolve, reject) => {
        try {
          const transaction = db.transaction(storeNames, 'readwrite');
          const metaStore = transaction.objectStore(this.storeName);
          metaStore.put(metaRecord, did);

          if (needsChunksStore) {
            const chunksStore = transaction.objectStore(this.chunksStoreName);
            for (const idx of chunksToWrite) {
              const start = idx * this.chunkSize;
              const slice = followings.slice(start, start + this.chunkSize);
              chunksStore.put(slice, [did, idx]);
            }
            if (shouldPruneTrailing) {
              chunksStore.delete(this._chunkRange(did, chunkCount));
            }
          }

          transaction.oncomplete = () => resolve();
          transaction.onerror = () =>
            reject(transaction.error || new Error('IndexedDB write transaction error'));
          transaction.onabort = () =>
            reject(transaction.error || new Error('IndexedDB write transaction aborted'));
        } catch (err) {
          reject(err);
        }
      });

      if ((this.clearEpoch.get(did) ?? 0) === epoch) {
        this.persistedChunkCounts.set(did, chunkCount);
      }
    } catch (err) {
      // Restore unsaved dirty flags so the next persist retries them.
      if (tookSnapshot && (this.clearEpoch.get(did) ?? 0) === epoch) {
        if (writeAll) {
          this._markAllChunksDirty(did);
        } else if (chunksToWrite.length > 0 && !this.allChunksDirty.has(did)) {
          let dirtySet = this.dirtyChunks.get(did);
          if (!dirtySet) {
            dirtySet = new Set();
            this.dirtyChunks.set(did, dirtySet);
          }
          for (const idx of chunksToWrite) dirtySet.add(idx);
        }
      }
      console.warn('Could not write cache to IndexedDB:', err);
    }
  }

  /**
   * Updates this tab's in-memory copy only. For UI-only state on an entry another tab owns,
   * so this tab never writes its stale copy back over the other tab's progress.
   */
  setLocal(did, data) {
    const current = this.store.get(did);
    if (current) this.store.set(did, { ...current, ...data });
  }

  /** Writes any pending or restored dirty change for this entry to IndexedDB now and awaits commit. */
  async flush(did) {
    let attemptedPersist = false;
    for (;;) {
      while (this.pendingWrites.has(did) || this.inFlightPersists.has(did)) {
        const inFlight = this.inFlightPersists.get(did);
        if (inFlight) {
          await inFlight;
        }
        const timer = this.pendingWrites.get(did);
        if (timer !== undefined) {
          clearTimeout(timer);
          this.pendingWrites.delete(did);
          attemptedPersist = true;
          await this._persist(did);
        }
      }
      if (!attemptedPersist && this.idb && this.store.has(did) && this._hasDirtyChunks(did)) {
        attemptedPersist = true;
        await this._persist(did);
        continue;
      }
      return;
    }
  }

  flushAll() {
    const dids = new Set([
      ...this.pendingWrites.keys(),
      ...this.inFlightPersists.keys(),
      ...this.allChunksDirty,
    ]);
    for (const [did, chunks] of this.dirtyChunks.entries()) {
      if (chunks.size > 0) dids.add(did);
    }
    return Promise.all([...dids].map((did) => this.flush(did)));
  }

  /**
   * Re-reads an entry from IndexedDB, ignoring this tab's in-memory copy. Used to follow a
   * sync that another tab is running.
   */
  async reload(did) {
    if (!this.idb) return this.get(did);
    const epoch = this.clearEpoch.get(did) ?? 0;
    try {
      const inFlight = this.inFlightPersists.get(did);
      if (inFlight) {
        await inFlight;
      }
      if ((this.clearEpoch.get(did) ?? 0) !== epoch) {
        return this._getMemoryFallback(did);
      }
      const loaded = await this._readEntryFromDB(did);
      if ((this.clearEpoch.get(did) ?? 0) !== epoch) {
        return this._getMemoryFallback(did);
      }
      if (loaded) {
        return this._applyLoadedEntry(did, loaded);
      }
    } catch (err) {
      console.warn('Could not reload cache from IndexedDB:', err);
    }
    return this.get(did);
  }

  async getLockedDids(did) {
    const entry = await this.get(did);
    return entry.lockedDids || this._loadLockedFromStorage(did);
  }

  async setLockedDids(did, lockedDidsArray) {
    const cleanArray = Array.from(new Set(lockedDidsArray));
    return this.set(did, { lockedDids: cleanArray });
  }

  /**
   * Updates sync progress. `extraData.step` (`{ index, total, id, label }`) records which
   * phase of the sync is running; other `extraData` keys are merged into the cache entry.
   */
  async updateProgress(did, processed, total, stage, extraData = {}, options = {}) {
    const current = await this.get(did);
    const { step, ...rest } = extraData;
    const progress = {
      total: total !== undefined ? total : current.progress.total,
      processed: processed !== undefined ? processed : current.progress.processed,
      currentStage: stage || current.progress.currentStage,
      step: step !== undefined ? step : current.progress.step,
    };
    return this.set(did, { ...rest, progress }, options);
  }

  async _doClearDB(did) {
    try {
      const db = await this._getDB();
      if (!db) return;
      const hasChunksStore = db.objectStoreNames.contains(this.chunksStoreName);
      const storeNames = hasChunksStore ? [this.storeName, this.chunksStoreName] : [this.storeName];

      await new Promise((resolve) => {
        try {
          const transaction = db.transaction(storeNames, 'readwrite');
          transaction.objectStore(this.storeName).delete(did);
          if (hasChunksStore) {
            transaction.objectStore(this.chunksStoreName).delete(this._chunkRange(did, 0));
          }
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => resolve();
          transaction.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch (err) {
      console.warn('Could not clear IndexedDB item:', err);
    }
  }

  async clear(did) {
    const existingLocked = this.store.get(did)?.lockedDids || this._loadLockedFromStorage(did);
    this.clearEpoch.set(did, (this.clearEpoch.get(did) ?? 0) + 1);
    clearTimeout(this.pendingWrites.get(did));
    this.pendingWrites.delete(did);
    this.inFlightLoads.delete(did);
    this.dirtyChunks.delete(did);
    this.allChunksDirty.delete(did);
    this.persistedChunkCounts.set(did, 0);
    this.store.delete(did);
    this._getMemoryFallback(did, existingLocked);
    if (!this.idb) return;

    const prev = this.inFlightPersists.get(did) || Promise.resolve();
    const run = prev.then(() => this._doClearDB(did));
    const tracked = run.finally(() => {
      if (this.inFlightPersists.get(did) === tracked) {
        this.inFlightPersists.delete(did);
      }
    });
    this.inFlightPersists.set(did, tracked);
    await tracked;
  }
}

export const syncCache = new UserSyncCache();
