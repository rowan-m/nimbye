import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyAvatarFallback,
  AVATAR_FALLBACK_ATTR,
  clearFailedAvatarUrls,
  DEFAULT_AVATAR_URL,
  repairFailedAvatars,
  resolveAvatarUrl,
  setupAvatarFallbackListeners,
} from '../src/app/avatar.js';

function createMockImg({
  src = '',
  hasFallbackAttr = true,
  complete = true,
  naturalWidth = 0,
  tagName = 'IMG',
} = {}) {
  const attrs = new Map();
  if (src !== undefined) attrs.set('src', src);
  if (hasFallbackAttr) attrs.set(AVATAR_FALLBACK_ATTR, '');
  let srcWriteCount = 0;

  const img = {
    tagName,
    complete,
    naturalWidth,
    dataset: hasFallbackAttr ? { avatarFallback: '' } : {},
    hasAttribute(name) {
      return attrs.has(name);
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    get src() {
      return attrs.get('src') ?? '';
    },
    set src(value) {
      srcWriteCount++;
      attrs.set('src', value);
    },
    get srcWriteCount() {
      return srcWriteCount;
    },
  };
  return img;
}

function createMockRoot(images = []) {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn, capture) {
      listeners.push({ type, fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture) {
      const idx = listeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === Boolean(capture),
      );
      if (idx !== -1) listeners.splice(idx, 1);
    },
    querySelectorAll(selector) {
      assert.strictEqual(selector, `img[${AVATAR_FALLBACK_ATTR}]`);
      return images;
    },
    dispatchError(target) {
      for (const l of [...listeners]) {
        if (l.type === 'error') l.fn({ target });
      }
    },
  };
}

test('avatar helpers and CSP-safe fallback handling', async (t) => {
  t.beforeEach(() => {
    clearFailedAvatarUrls();
  });

  await t.test('DEFAULT_AVATAR_URL is a valid SVG data URI safe for double-quoted src', () => {
    assert.ok(DEFAULT_AVATAR_URL.startsWith('data:image/svg+xml'));
    assert.ok(!DEFAULT_AVATAR_URL.includes('"'));
  });

  await t.test(
    'resolveAvatarUrl validates URLs and falls back for missing or unsafe values',
    () => {
      assert.strictEqual(resolveAvatarUrl(''), DEFAULT_AVATAR_URL);
      assert.strictEqual(resolveAvatarUrl(null), DEFAULT_AVATAR_URL);
      assert.strictEqual(resolveAvatarUrl(undefined), DEFAULT_AVATAR_URL);
      assert.strictEqual(resolveAvatarUrl('   '), DEFAULT_AVATAR_URL);
      assert.strictEqual(resolveAvatarUrl('javascript:alert(1)'), DEFAULT_AVATAR_URL);
      assert.strictEqual(resolveAvatarUrl('http://example.com/a.jpg'), DEFAULT_AVATAR_URL);
      assert.strictEqual(resolveAvatarUrl('data:image/png;base64,abc'), DEFAULT_AVATAR_URL);

      const valid = 'https://cdn.bsky.app/img/avatar/plain/did:plc:abc/cid@jpeg';
      assert.strictEqual(resolveAvatarUrl(valid), valid);
      assert.strictEqual(
        resolveAvatarUrl('https://cdn.bsky.app/img/avatar?a=1&b=2'),
        'https://cdn.bsky.app/img/avatar?a=1&amp;b=2',
      );
    },
  );

  await t.test('applyAvatarFallback replaces broken src once and guards against loops', () => {
    const brokenUrl = 'https://cdn.bsky.app/img/avatar/plain/did:plc:abc/missing@jpeg?a=1&b=2';
    const img = createMockImg({ src: brokenUrl });

    assert.strictEqual(applyAvatarFallback(img), true);
    assert.strictEqual(img.src, DEFAULT_AVATAR_URL);
    assert.strictEqual(img.dataset.avatarFallback, 'applied');
    assert.strictEqual(img.srcWriteCount, 1);

    // Triggering fallback again (e.g. if fallback errored) must be a no-op.
    assert.strictEqual(applyAvatarFallback(img), false);
    assert.strictEqual(img.srcWriteCount, 1);

    // Failed URL is remembered for subsequent renders until cleared.
    assert.strictEqual(resolveAvatarUrl(brokenUrl), DEFAULT_AVATAR_URL);
    clearFailedAvatarUrls();
    assert.strictEqual(
      resolveAvatarUrl(brokenUrl),
      'https://cdn.bsky.app/img/avatar/plain/did:plc:abc/missing@jpeg?a=1&amp;b=2',
    );
  });

  await t.test('applyAvatarFallback ignores non-IMG elements and already-default avatars', () => {
    assert.strictEqual(applyAvatarFallback(null), false);
    assert.strictEqual(applyAvatarFallback(createMockImg({ tagName: 'DIV' })), false);

    const defaultImg = createMockImg({ src: DEFAULT_AVATAR_URL });
    assert.strictEqual(applyAvatarFallback(defaultImg), false);
    assert.strictEqual(defaultImg.srcWriteCount, 0);
    assert.strictEqual(defaultImg.dataset.avatarFallback, 'applied');
  });

  await t.test(
    'setupAvatarFallbackListeners captures errors and repairs already-failed images',
    () => {
      const alreadyBroken = createMockImg({
        src: 'https://other-pds.example/already-broken.jpg',
        complete: true,
        naturalWidth: 0,
      });
      const stillLoading = createMockImg({
        src: 'https://cdn.bsky.app/img/avatar/loading.jpg',
        complete: false,
        naturalWidth: 0,
      });
      const loaded = createMockImg({
        src: 'https://cdn.bsky.app/img/avatar/ok.jpg',
        complete: true,
        naturalWidth: 36,
      });

      const root = createMockRoot([alreadyBroken, stillLoading, loaded]);
      const cleanup = setupAvatarFallbackListeners(root);

      // Must register in capture phase since <img> error events do not bubble.
      assert.strictEqual(root.listeners.length, 1);
      assert.strictEqual(root.listeners[0].type, 'error');
      assert.strictEqual(root.listeners[0].capture, true);

      // Already-failed image was repaired; in-flight and loaded images were untouched.
      assert.strictEqual(alreadyBroken.src, DEFAULT_AVATAR_URL);
      assert.strictEqual(stillLoading.src, 'https://cdn.bsky.app/img/avatar/loading.jpg');
      assert.strictEqual(loaded.src, 'https://cdn.bsky.app/img/avatar/ok.jpg');

      // Subsequent error event on an opted-in avatar triggers fallback.
      const dynamicAvatar = createMockImg({ src: 'https://custom.example/avatar.png' });
      root.dispatchError(dynamicAvatar);
      assert.strictEqual(dynamicAvatar.src, DEFAULT_AVATAR_URL);
      assert.strictEqual(dynamicAvatar.dataset.avatarFallback, 'applied');

      // Non-avatar <img> or non-<img> targets are ignored.
      const plainImg = createMockImg({
        src: 'https://cdn.bsky.app/other.png',
        hasFallbackAttr: false,
      });
      root.dispatchError(plainImg);
      assert.strictEqual(plainImg.src, 'https://cdn.bsky.app/other.png');

      const div = createMockImg({ tagName: 'DIV', src: '' });
      root.dispatchError(div);
      assert.strictEqual(div.srcWriteCount, 0);

      // Cleanup removes the listener.
      cleanup();
      assert.strictEqual(root.listeners.length, 0);
    },
  );

  await t.test('repairFailedAvatars returns the number of repaired avatar images', () => {
    const broken1 = createMockImg({
      src: 'https://cdn.bsky.app/1.jpg',
      complete: true,
      naturalWidth: 0,
    });
    const broken2 = createMockImg({
      src: 'https://cdn.bsky.app/2.jpg',
      complete: true,
      naturalWidth: 0,
    });
    const ok = createMockImg({
      src: 'https://cdn.bsky.app/3.jpg',
      complete: true,
      naturalWidth: 26,
    });
    const root = createMockRoot([broken1, broken2, ok]);
    assert.strictEqual(repairFailedAvatars(root), 2);
    assert.strictEqual(repairFailedAvatars(root), 0);
  });

  await t.test('avatar templates do not use inline onerror attributes blocked by CSP', () => {
    const files = [
      ['index.html', readFileSync('./index.html', 'utf8')],
      ['src/app/table.js', readFileSync('./src/app/table.js', 'utf8')],
      ['src/app/preview.js', readFileSync('./src/app/preview.js', 'utf8')],
    ];
    for (const [label, content] of files) {
      assert.ok(!/\bonerror\s*=/i.test(content), `Unexpected inline onerror attribute in ${label}`);
    }
  });
});
