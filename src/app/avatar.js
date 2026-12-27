import { sanitizeUrl } from '../scoring.js';

export const DEFAULT_AVATAR_URL =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='36' height='36' viewBox='0 0 24 24' fill='%23cbd5e1'><circle cx='12' cy='12' r='12'/></svg>";

export const AVATAR_FALLBACK_ATTR = 'data-avatar-fallback';

// Remember avatar URLs that already failed (404, network error, or CSP block) for the
// current session so table re-renders and previews skip broken URLs immediately.
const failedAvatarUrls = new Set();

export function clearFailedAvatarUrls() {
  failedAvatarUrls.clear();
}

export function resolveAvatarUrl(url) {
  if (!url || typeof url !== 'string') return DEFAULT_AVATAR_URL;
  const trimmed = url.trim();
  if (!trimmed || failedAvatarUrls.has(trimmed)) return DEFAULT_AVATAR_URL;
  return sanitizeUrl(trimmed, DEFAULT_AVATAR_URL);
}

function isAvatarImage(el) {
  if (!el || el.tagName?.toUpperCase() !== 'IMG') return false;
  if (typeof el.hasAttribute === 'function') {
    return el.hasAttribute(AVATAR_FALLBACK_ATTR);
  }
  return Boolean(el.dataset && 'avatarFallback' in el.dataset);
}

function readRawSrc(img) {
  const src = typeof img.getAttribute === 'function' ? img.getAttribute('src') : img.src;
  return typeof src === 'string' ? src.trim() : '';
}

/**
 * Replaces a broken avatar <img> with the canonical SVG data-URI fallback.
 * Guards against infinite error loops if the fallback itself ever fails to load.
 */
export function applyAvatarFallback(img) {
  if (!img || img.tagName?.toUpperCase() !== 'IMG') return false;
  if (img.dataset?.avatarFallback === 'applied') return false;

  const failedSrc = readRawSrc(img);
  if (failedSrc === DEFAULT_AVATAR_URL) {
    if (img.dataset) img.dataset.avatarFallback = 'applied';
    return false;
  }
  if (failedSrc) {
    failedAvatarUrls.add(failedSrc);
  }
  if (img.dataset) {
    img.dataset.avatarFallback = 'applied';
  }
  img.src = DEFAULT_AVATAR_URL;
  return true;
}

/**
 * Checks for avatar images that already finished failing before the listener attached.
 * Deferred (loading="lazy") or in-flight images have complete === false and are skipped.
 */
export function repairFailedAvatars(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  let repaired = 0;
  for (const img of root.querySelectorAll(`img[${AVATAR_FALLBACK_ATTR}]`)) {
    if (img.complete && img.naturalWidth === 0 && applyAvatarFallback(img)) {
      repaired++;
    }
  }
  return repaired;
}

/**
 * Attaches a single capturing error listener for all avatar images under `root`.
 * Uses JS event handling (never inline `onerror="..."`) to stay compatible with
 * `script-src 'self'`, and captures because <img> error events do not bubble.
 */
export function setupAvatarFallbackListeners(root = document) {
  if (!root || typeof root.addEventListener !== 'function') return () => {};
  const onError = (e) => {
    const target = e?.target;
    if (isAvatarImage(target)) {
      applyAvatarFallback(target);
    }
  };
  root.addEventListener('error', onError, true);
  repairFailedAvatars(root);
  return () => root.removeEventListener('error', onError, true);
}
