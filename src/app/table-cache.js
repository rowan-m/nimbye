import { filterAndSortFollowings } from '../scoring.js';
import { state as appState } from './state.js';

function shallowEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  let countA = 0;
  for (const key in a) {
    if (!Object.hasOwn(a, key)) continue;
    countA++;
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false;
  }
  let countB = 0;
  for (const key in b) {
    if (Object.hasOwn(b, key)) countB++;
  }
  return countA === countB;
}

/**
 * Memoizes filtered/sorted table rows against a lightweight snapshot of the inputs that
 * affect filtering and sorting. Uses `state.lockedRev` instead of iterating or serializing
 * `state.lockedDids`, keeping cache validation O(1) regardless of how many accounts are locked.
 */
export function createTableListCache(compute = filterAndSortFollowings) {
  let rev = 0;
  let snapshot = null;
  let cachedResult = null;

  function isCacheHit(state) {
    if (!cachedResult || !snapshot) return false;
    return (
      snapshot.rev === rev &&
      snapshot.followings === state.followings &&
      snapshot.len === state.followings.length &&
      snapshot.lockedRev === state.lockedRev &&
      snapshot.lockedDids === state.lockedDids &&
      snapshot.searchQuery === state.searchQuery &&
      snapshot.sortCol === state.sorting.col &&
      snapshot.sortOrder === state.sorting.order &&
      shallowEqual(snapshot.weights, state.weights) &&
      shallowEqual(snapshot.filters, state.filters) &&
      shallowEqual(snapshot.params, state.params)
    );
  }

  return {
    invalidate() {
      rev++;
      snapshot = null;
      cachedResult = null;
    },

    get(state) {
      if (isCacheHit(state)) {
        return cachedResult;
      }
      const nextSnapshot = {
        rev,
        followings: state.followings,
        len: state.followings.length,
        lockedRev: state.lockedRev,
        lockedDids: state.lockedDids,
        searchQuery: state.searchQuery,
        sortCol: state.sorting.col,
        sortOrder: state.sorting.order,
        weights: { ...state.weights },
        filters: { ...state.filters },
        params: { ...state.params },
      };
      const nextResult = compute(state.followings, state);
      snapshot = nextSnapshot;
      cachedResult = nextResult;
      return cachedResult;
    },
  };
}

const defaultCache = createTableListCache();

export function invalidateTableCache() {
  defaultCache.invalidate();
}

export function getFilteredAndSortedList(targetState = appState) {
  return defaultCache.get(targetState);
}
