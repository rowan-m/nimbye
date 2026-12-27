import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearLockedDids,
  getFollowing,
  setFollowings,
  setLockedDids,
  state,
  toggleLockedDid,
} from '../src/app/state.js';
import {
  createTableListCache,
  getFilteredAndSortedList,
  invalidateTableCache,
} from '../src/app/table-cache.js';
import { defaultFilters, defaultWeights } from '../src/criteria.js';
import { defaultParams, filterAndSortFollowings } from '../src/scoring.js';

const FIXED_NOW = Date.parse('2026-06-01T12:00:00.000Z');

function makeFollowing(did, overrides = {}) {
  const { criteria: criteriaOverrides, ...rest } = overrides;
  return {
    did,
    handle: `${did.replace('did:plc:', '')}.bsky.social`,
    displayName: `User ${did.replace('did:plc:', '')}`,
    followingUri: `at://did:plc:me/app.bsky.graph.follow/${did}`,
    criteria: {
      isDeleted: false,
      isBanned: false,
      isBlocking: false,
      isBlocked: false,
      isFollowingUser: true,
      lastPostDate: new Date(FIXED_NOW - 2 * 24 * 60 * 60 * 1000).toISOString(),
      postsCount7Days: 2,
      hasLikedUser: true,
      userContactedThem: true,
      followersCount: 250,
      followsCount: 150,
      mutualsCount: 3,
      lastInteraction: {
        date: new Date(FIXED_NOW - 1 * 24 * 60 * 60 * 1000).toISOString(),
        type: 'like',
      },
      ...criteriaOverrides,
    },
    ...rest,
  };
}

function resetAppState() {
  setFollowings([]);
  state.selectedDids.clear();
  setLockedDids([]);
  state.activeDid = null;
  state.activeRowIndex = 0;
  state.lastSelectedDid = null;
  state.pagination = { currentPage: 1, pageSize: 100 };
  state.sorting = { col: 'score', order: 'desc' };
  state.searchQuery = '';
  state.weights = defaultWeights();
  state.filters = defaultFilters();
  state.preSoloFilters = null;
  state.params = defaultParams();
  invalidateTableCache();
}

function makeSampleFollowings() {
  return [
    makeFollowing('did:plc:alpha', {
      displayName: 'Alpha Active',
      criteria: {
        followersCount: 500,
        lastPostDate: new Date(FIXED_NOW - 3 * 24 * 60 * 60 * 1000).toISOString(),
        lastInteraction: {
          date: new Date(FIXED_NOW - 1 * 24 * 60 * 60 * 1000).toISOString(),
          type: 'reply',
        },
      },
    }),
    makeFollowing('did:plc:beta', {
      displayName: 'Beta Inactive',
      criteria: {
        isFollowingUser: false,
        hasLikedUser: false,
        userContactedThem: false,
        followersCount: 20,
        lastPostDate: new Date(FIXED_NOW - 250 * 24 * 60 * 60 * 1000).toISOString(),
        lastInteraction: null,
      },
    }),
    makeFollowing('did:plc:gamma', {
      displayName: 'Gamma Lurker',
      criteria: {
        isFollowingUser: false,
        hasLikedUser: false,
        userContactedThem: false,
        followersCount: 1200,
        lastPostDate: null,
        lastInteraction: {
          date: new Date(FIXED_NOW - 10 * 24 * 60 * 60 * 1000).toISOString(),
          type: 'like',
        },
      },
    }),
  ];
}

describe('table list cache and lockedDids revision tracking', () => {
  beforeEach(() => {
    resetAppState();
    setFollowings(makeSampleFollowings());
  });

  afterEach(() => {
    resetAppState();
  });

  it('reuses cached list without iterating lockedDids even with many locked accounts', () => {
    const manyLocked = Array.from({ length: 1000 }, (_, i) => `did:plc:locked${i}`);
    manyLocked.push('did:plc:alpha');
    setLockedDids(manyLocked);

    let computeCalls = 0;
    const cache = createTableListCache((followings, s) => {
      computeCalls++;
      return filterAndSortFollowings(followings, s, FIXED_NOW);
    });

    const first = cache.get(state);
    assert.equal(computeCalls, 1);
    assert.equal(first.length, 3);
    assert.equal(first.find((item) => item.did === 'did:plc:alpha').isLocked, true);

    let iteratorCalls = 0;
    const originalIterator = state.lockedDids[Symbol.iterator];
    state.lockedDids[Symbol.iterator] = function (...args) {
      iteratorCalls++;
      return originalIterator.apply(this, args);
    };

    try {
      for (let i = 0; i < 50; i++) {
        const hit = cache.get(state);
        assert.strictEqual(hit, first);
      }
      assert.equal(computeCalls, 1);
      assert.equal(iteratorCalls, 0);

      // Non-tracked UI state mutations must also keep the cache warm without iterating lockedDids.
      state.selectedDids.add('did:plc:beta');
      state.pagination.currentPage = 2;
      state.activeDid = 'did:plc:beta';
      state.activeRowIndex = 1;
      state.lastSelectedDid = 'did:plc:beta';
      assert.strictEqual(cache.get(state), first);
      assert.equal(computeCalls, 1);
      assert.equal(iteratorCalls, 0);
    } finally {
      delete state.lockedDids[Symbol.iterator];
    }
  });

  it('invalidates cache on every lock helper path (toggle lock/unlock, replace/hydrate, clear)', () => {
    state.filters.locked = false;

    let computeCalls = 0;
    const cache = createTableListCache((followings, s) => {
      computeCalls++;
      return filterAndSortFollowings(followings, s, FIXED_NOW);
    });

    const initial = cache.get(state);
    assert.equal(computeCalls, 1);
    assert.equal(initial.length, 3);

    // 1. Lock via toggleLockedDid
    const revBeforeLock = state.lockedRev;
    assert.equal(toggleLockedDid('did:plc:alpha'), true);
    assert.equal(state.lockedRev, revBeforeLock + 1);
    const afterLock = cache.get(state);
    assert.equal(computeCalls, 2);
    assert.notStrictEqual(afterLock, initial);
    assert.deepEqual(
      afterLock.map((item) => item.did),
      ['did:plc:gamma', 'did:plc:beta'],
    );

    // Falsy DID toggle is a no-op and preserves cache
    assert.equal(toggleLockedDid(''), false);
    assert.equal(toggleLockedDid(null), false);
    assert.strictEqual(cache.get(state), afterLock);
    assert.equal(computeCalls, 2);

    // 2. Unlock via toggleLockedDid
    const revBeforeUnlock = state.lockedRev;
    assert.equal(toggleLockedDid('did:plc:alpha'), false);
    assert.equal(state.lockedRev, revBeforeUnlock + 1);
    const afterUnlock = cache.get(state);
    assert.equal(computeCalls, 3);
    assert.equal(afterUnlock.length, 3);

    // 3. Replace / hydrate via setLockedDids (Array and Set)
    setLockedDids(['did:plc:beta', 'did:plc:gamma']);
    assert.equal(state.lockedDids instanceof Set, true);
    const afterHydrate = cache.get(state);
    assert.equal(computeCalls, 4);
    assert.deepEqual(
      afterHydrate.map((item) => item.did),
      ['did:plc:alpha'],
    );

    setLockedDids(new Set(['did:plc:gamma']));
    const afterReplaceSet = cache.get(state);
    assert.equal(computeCalls, 5);
    assert.deepEqual(
      afterReplaceSet.map((item) => item.did),
      ['did:plc:beta', 'did:plc:alpha'],
    );

    // 4. Clear / sign-out reset via clearLockedDids
    clearLockedDids();
    const afterClear = cache.get(state);
    assert.equal(computeCalls, 6);
    assert.equal(afterClear.length, 3);

    // Clearing an already-empty set is a no-op and preserves cache
    const revAfterClear = state.lockedRev;
    clearLockedDids();
    assert.equal(state.lockedRev, revAfterClear);
    assert.strictEqual(cache.get(state), afterClear);
    assert.equal(computeCalls, 6);
  });

  it('cannot bypass invalidation via direct Set mutations or reassignment on state.lockedDids', () => {
    state.filters.locked = false;

    let computeCalls = 0;
    const cache = createTableListCache((followings, s) => {
      computeCalls++;
      return filterAndSortFollowings(followings, s, FIXED_NOW);
    });

    cache.get(state);
    assert.equal(computeCalls, 1);

    // Direct .add()
    state.lockedDids.add('did:plc:alpha');
    const afterAdd = cache.get(state);
    assert.equal(computeCalls, 2);
    assert.ok(!afterAdd.some((item) => item.did === 'did:plc:alpha'));

    // Duplicate .add() does not bump lockedRev or bust cache
    const revAfterAdd = state.lockedRev;
    state.lockedDids.add('did:plc:alpha');
    assert.equal(state.lockedRev, revAfterAdd);
    assert.strictEqual(cache.get(state), afterAdd);
    assert.equal(computeCalls, 2);

    // Direct .delete() of absent DID is a no-op
    assert.equal(state.lockedDids.delete('did:plc:nonexistent'), false);
    assert.equal(state.lockedRev, revAfterAdd);
    assert.strictEqual(cache.get(state), afterAdd);
    assert.equal(computeCalls, 2);

    // Direct .delete() of present DID invalidates
    assert.equal(state.lockedDids.delete('did:plc:alpha'), true);
    const afterDelete = cache.get(state);
    assert.equal(computeCalls, 3);
    assert.equal(afterDelete.length, 3);

    // Direct reassignment wraps the new set and continues tracking subsequent mutations
    const orphanedSet = state.lockedDids;
    state.lockedDids = new Set(['did:plc:beta']);
    assert.equal(state.lockedDids instanceof Set, true);
    const afterAssign = cache.get(state);
    assert.equal(computeCalls, 4);
    assert.ok(!afterAssign.some((item) => item.did === 'did:plc:beta'));

    // Mutating the replaced/orphaned set must NOT spuriously bust the cache
    const revAfterAssign = state.lockedRev;
    orphanedSet.add('did:plc:alpha');
    assert.equal(state.lockedRev, revAfterAssign);
    assert.strictEqual(cache.get(state), afterAssign);
    assert.equal(computeCalls, 4);

    // Mutating the newly assigned set STILL invalidates
    state.lockedDids.clear();
    const afterDirectClear = cache.get(state);
    assert.equal(computeCalls, 5);
    assert.equal(afterDirectClear.length, 3);
  });

  it('invalidates on every other tracked input (followings, search, sort, weights, filters, params, manual invalidate)', () => {
    let computeCalls = 0;
    const cache = createTableListCache((followings, s) => {
      computeCalls++;
      return filterAndSortFollowings(followings, s, FIXED_NOW);
    });

    cache.get(state);
    assert.equal(computeCalls, 1);

    // Search query
    state.searchQuery = 'alpha';
    const bySearch = cache.get(state);
    assert.equal(computeCalls, 2);
    assert.deepEqual(
      bySearch.map((item) => item.did),
      ['did:plc:alpha'],
    );
    state.searchQuery = '';
    cache.get(state);
    assert.equal(computeCalls, 3);

    // Sorting col & order
    state.sorting.col = 'followers';
    state.sorting.order = 'asc';
    const byFollowersAsc = cache.get(state);
    assert.equal(computeCalls, 4);
    assert.deepEqual(
      byFollowersAsc.map((item) => item.did),
      ['did:plc:beta', 'did:plc:alpha', 'did:plc:gamma'],
    );

    state.sorting.order = 'desc';
    const byFollowersDesc = cache.get(state);
    assert.equal(computeCalls, 5);
    assert.deepEqual(
      byFollowersDesc.map((item) => item.did),
      ['did:plc:gamma', 'did:plc:alpha', 'did:plc:beta'],
    );

    // Weights in-place mutation and replacement
    state.sorting.col = 'score';
    state.sorting.order = 'desc';
    cache.get(state);
    assert.equal(computeCalls, 6);

    state.weights.lowFollowers = 5;
    const afterWeightEdit = cache.get(state);
    assert.equal(computeCalls, 7);
    assert.equal(afterWeightEdit[0].did, 'did:plc:beta');

    // Equal-value object replacement stays a cache hit
    state.weights = { ...state.weights };
    assert.strictEqual(cache.get(state), afterWeightEdit);
    assert.equal(computeCalls, 7);

    // Different-value object replacement invalidates
    state.weights = defaultWeights();
    cache.get(state);
    assert.equal(computeCalls, 8);

    // Filters in-place mutation and replacement
    state.filters.ok = false;
    const withoutOk = cache.get(state);
    assert.equal(computeCalls, 9);
    assert.ok(!withoutOk.some((item) => item.did === 'did:plc:alpha'));

    state.filters = defaultFilters();
    const restoredAll = cache.get(state);
    assert.equal(computeCalls, 10);
    assert.equal(restoredAll.length, 3);

    // Params in-place mutation and replacement
    state.params.inactiveDays = 365;
    const afterParamEdit = cache.get(state);
    assert.equal(computeCalls, 11);
    assert.equal(afterParamEdit.find((item) => item.did === 'did:plc:beta').dynamicInactive, false);

    state.params = defaultParams();
    const afterParamReset = cache.get(state);
    assert.equal(computeCalls, 12);
    assert.equal(afterParamReset.find((item) => item.did === 'did:plc:beta').dynamicInactive, true);

    // Explicit invalidate() for in-place following mutations (e.g. unfollow)
    state.filters.unfollowed = false;
    cache.get(state);
    assert.equal(computeCalls, 13);

    getFollowing('did:plc:beta').followingUri = null;
    cache.invalidate();
    const afterUnfollow = cache.get(state);
    assert.equal(computeCalls, 14);
    assert.ok(!afterUnfollow.some((item) => item.did === 'did:plc:beta'));

    // Replacing followings via setFollowings()
    setFollowings([makeFollowing('did:plc:delta')]);
    const afterSetFollowings = cache.get(state);
    assert.equal(computeCalls, 15);
    assert.deepEqual(
      afterSetFollowings.map((item) => item.did),
      ['did:plc:delta'],
    );

    // In-place followings length change
    state.followings.push(makeFollowing('did:plc:epsilon'));
    const afterPush = cache.get(state);
    assert.equal(computeCalls, 16);
    assert.equal(afterPush.length, 2);
  });

  it('preserves filtering and sorting semantics for locked accounts', () => {
    // Only show locked accounts: turning off all filters except `locked` should show locked rows
    for (const key of Object.keys(state.filters)) {
      state.filters[key] = key === 'locked';
    }
    const empty = getFilteredAndSortedList();
    assert.equal(empty.length, 0);

    toggleLockedDid('did:plc:alpha');
    const oneLocked = getFilteredAndSortedList();
    assert.deepEqual(
      oneLocked.map((item) => item.did),
      ['did:plc:alpha'],
    );
    assert.equal(oneLocked[0].isLocked, true);

    // Re-calling returns cached reference
    assert.strictEqual(getFilteredAndSortedList(), oneLocked);

    // Manual invalidateTableCache() forces fresh evaluation
    invalidateTableCache();
    const recomputed = getFilteredAndSortedList();
    assert.notStrictEqual(recomputed, oneLocked);
    assert.deepEqual(
      recomputed.map((item) => item.did),
      ['did:plc:alpha'],
    );
  });

  it('does not corrupt cache state if compute throws', () => {
    let shouldFail = true;
    const cache = createTableListCache((followings, s) => {
      if (shouldFail) throw new Error('boom');
      return filterAndSortFollowings(followings, s, FIXED_NOW);
    });

    assert.throws(() => cache.get(state), /boom/);

    shouldFail = false;
    const recovered = cache.get(state);
    assert.equal(recovered.length, 3);
  });
});
