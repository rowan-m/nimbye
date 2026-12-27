import { defaultFilters, defaultWeights } from '../criteria.js';
import { defaultParams, prepareFollowing } from '../scoring.js';

class TrackedSet extends Set {
  #onChange;

  constructor(iterable, onChange) {
    super();
    if (iterable != null) {
      for (const value of iterable) {
        super.add(value);
      }
    }
    this.#onChange = onChange;
  }

  add(value) {
    const had = this.has(value);
    super.add(value);
    if (!had) this.#onChange();
    return this;
  }

  delete(value) {
    const deleted = super.delete(value);
    if (deleted) this.#onChange();
    return deleted;
  }

  clear() {
    if (this.size === 0) return;
    super.clear();
    this.#onChange();
  }
}

let lockedDidsSet;

function createLockedDidsSet(iterable) {
  const set = new TrackedSet(iterable, () => {
    if (set === lockedDidsSet) {
      state.lockedRev++;
    }
  });
  return set;
}

lockedDidsSet = createLockedDidsSet();

// Application State
export const state = {
  user: null, // { loggedIn: false } or { loggedIn: true, did, handle }
  session: null, // Active OAuthSession object
  agent: null, // ATProto Agent instance
  sync: {
    status: 'idle',
    error: null,
    progress: { total: 0, processed: 0, currentStage: 'Not started' },
    totalCount: 0,
  },
  followings: [], // Raw followings from backend
  followingsByDid: new Map(), // O(1) lookup by DID
  selectedDids: new Set(), // DIDs marked for unfollowing
  lockedRev: 0, // Monotonic revision bumped on every lockedDids mutation or replacement
  get lockedDids() {
    return lockedDidsSet;
  },
  set lockedDids(value) {
    lockedDidsSet = createLockedDidsSet(value);
    state.lockedRev++;
  },
  activeDid: null, // Active row cursor for keyboard navigation
  activeRowIndex: 0, // Fallback row index when activeDid is hidden by a filter
  lastSelectedDid: null, // Anchor DID for Shift+Click / Shift+Up/Down range selection
  pagination: {
    currentPage: 1,
    pageSize: 100,
  },
  sorting: {
    col: 'score',
    order: 'desc', // High score (strongest unfollow reason) shown first
  },
  searchQuery: '',
  weights: defaultWeights(),
  filters: defaultFilters(),
  preSoloFilters: null, // Previous filter map before soloing a single criterion
  params: defaultParams(),
  pendingUnfollowDids: [], // Holds DIDs during confirmation modal
  missingScopes: [], // Required OAuth scopes this session wasn't granted (see scopes.js)
  hasLegacyScopes: false, // Session still holds broad scopes from before granular permissions
};

export function setFollowings(list = []) {
  state.followings = list.map(prepareFollowing);
  state.followingsByDid = new Map(state.followings.map((item) => [item.did, item]));
}

export function getFollowing(did) {
  return state.followingsByDid.get(did);
}

export function setLockedDids(dids = []) {
  state.lockedDids = dids;
}

export function clearLockedDids() {
  state.lockedDids.clear();
}

export function toggleLockedDid(did) {
  if (!did) return false;
  if (state.lockedDids.has(did)) {
    state.lockedDids.delete(did);
    return false;
  }
  state.lockedDids.add(did);
  return true;
}

// @atproto/api is ~80% of the bundle and only needed once signed in, so it's loaded on demand.
// Exported as a live binding: it stays null until loadAtprotoApi() has resolved.
export let atprotoApi = null;
export async function loadAtprotoApi() {
  atprotoApi ??= await import('../atproto.js');
  return atprotoApi;
}

// Hint (not a credential) that a session probably exists, so the API chunk can be
// fetched in parallel with OAuth session restore instead of after it.
const SESSION_HINT_KEY = 'nimbye:hasSession';
export function setSessionHint(hasSession) {
  try {
    if (hasSession) localStorage.setItem(SESSION_HINT_KEY, '1');
    else localStorage.removeItem(SESSION_HINT_KEY);
  } catch {
    // Storage unavailable; we just lose the preload optimisation.
  }
}
export function isLikelySignedIn() {
  const isOAuthCallback = /[?#&](code|state)=/.test(window.location.search + window.location.hash);
  try {
    return isOAuthCallback || localStorage.getItem(SESSION_HINT_KEY) === '1';
  } catch {
    return isOAuthCallback;
  }
}
