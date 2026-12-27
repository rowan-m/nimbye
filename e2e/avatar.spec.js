import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { DEFAULT_AVATAR_URL } from '../src/app/avatar.js';
import { mockSignedInApp } from './fixtures.js';

const firebaseConfig = JSON.parse(readFileSync('./firebase.json', 'utf8'));
const PRODUCTION_CSP = firebaseConfig.hosting.headers
  .find((h) => h.source === '**')
  .headers.find((h) => h.key === 'Content-Security-Policy').value;

// Valid 1x1 blue PNG for mocking https://cdn.bsky.app responses without hitting the network.
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const VALID_AVATAR = 'https://cdn.bsky.app/img/avatar/plain/did:plc:acct0/valid@png';
const MISSING_AVATAR = 'https://cdn.bsky.app/img/avatar/plain/did:plc:acct1/missing@jpeg';
const CSP_BLOCKED_AVATAR = 'https://custom-pds.example/avatars/acct2.jpg';

const MUTUAL_VALID_AVATAR = 'https://cdn.bsky.app/img/avatar/plain/did:plc:m1/valid@png';
const MUTUAL_MISSING_AVATAR = 'https://cdn.bsky.app/img/avatar/plain/did:plc:m2/missing@jpeg';
const MUTUAL_CSP_AVATAR = 'https://federated-pds.example/avatars/m3.jpg';

async function enableProductionCspAndTracking(page) {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    window.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations.push({
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
        blockedURI: e.blockedURI,
      });
    });
  });

  await page.route(
    (url) =>
      url.hostname === '127.0.0.1' && (url.pathname === '/' || url.pathname === '/index.html'),
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          'content-security-policy': PRODUCTION_CSP,
        },
      });
    },
  );
}

async function mockAvatarRoutes(page) {
  // Registered after mockSignedInApp so these take precedence over its external abort rule.
  await page.route('https://cdn.bsky.app/**', (route) => {
    if (route.request().url().includes('missing')) {
      return route.fulfill({ status: 404, body: 'Not Found' });
    }
    return route.fulfill({ status: 200, contentType: 'image/png', body: VALID_PNG });
  });
}

async function expectImageLoadedWithSrc(locator, expectedSrc) {
  await expect
    .poll(async () =>
      locator.evaluate((img) => ({
        src: img.getAttribute('src'),
        complete: img.complete,
        hasNaturalWidth: img.naturalWidth > 0,
      })),
    )
    .toEqual({
      src: expectedSrc,
      complete: true,
      hasNaturalWidth: true,
    });
}

async function waitForTableRowFallbacks(page, dids) {
  for (const did of dids) {
    const rowAvatar = page.locator(`#table-body tr[data-did="${did}"] img.avatar`);
    await rowAvatar.scrollIntoViewIfNeeded();
    await expect(rowAvatar).toHaveAttribute('data-avatar-fallback', 'applied');
  }
}

async function expectNoScriptCspViolations(page) {
  const scriptViolations = await page.evaluate(() =>
    (window.__cspViolations || []).filter((v) =>
      (v.effectiveDirective || v.violatedDirective || '').startsWith('script-src'),
    ),
  );
  expect(scriptViolations).toEqual([]);
}

test('table avatars fall back on 404 and CSP blocks under production CSP without script-src violations', async ({
  page,
}) => {
  await enableProductionCspAndTracking(page);
  await mockSignedInApp(page, {
    count: 4,
    patches: {
      0: { avatar: VALID_AVATAR },
      1: { avatar: MISSING_AVATAR },
      2: { avatar: CSP_BLOCKED_AVATAR },
    },
  });
  await mockAvatarRoutes(page);

  await page.goto('/');
  await expect(page.locator('#table-body tr')).toHaveCount(4);

  // Valid cdn.bsky.app avatar renders normally.
  const validImg = page.locator('#table-body tr[data-did="did:plc:acct0"] img.avatar');
  await validImg.scrollIntoViewIfNeeded();
  await expectImageLoadedWithSrc(validImg, VALID_AVATAR);

  // 404 avatar on cdn.bsky.app falls back cleanly to the default SVG avatar.
  const missingImg = page.locator('#table-body tr[data-did="did:plc:acct1"] img.avatar');
  await missingImg.scrollIntoViewIfNeeded();
  await expectImageLoadedWithSrc(missingImg, DEFAULT_AVATAR_URL);
  await expect(missingImg).toHaveAttribute('data-avatar-fallback', 'applied');

  // Third-party domain avatar is blocked by img-src CSP and falls back cleanly.
  const cspImg = page.locator('#table-body tr[data-did="did:plc:acct2"] img.avatar');
  await cspImg.scrollIntoViewIfNeeded();
  await expectImageLoadedWithSrc(cspImg, DEFAULT_AVATAR_URL);
  await expect(cspImg).toHaveAttribute('data-avatar-fallback', 'applied');

  // Confirm CSP actually enforced img-src on the third-party domain and had ZERO script-src violations.
  const violations = await page.evaluate(() => window.__cspViolations || []);
  expect(
    violations.some(
      (v) =>
        (v.effectiveDirective || v.violatedDirective).startsWith('img-src') &&
        v.blockedURI.includes('custom-pds.example'),
    ),
  ).toBe(true);
  await expectNoScriptCspViolations(page);
});

test('preview modal falls back cleanly for broken main and mutual avatars under production CSP', async ({
  page,
  hasTouch,
}) => {
  await enableProductionCspAndTracking(page);
  await mockSignedInApp(page, {
    count: 4,
    patches: {
      1: {
        avatar: MISSING_AVATAR,
        description: 'Account with broken avatar and mixed mutuals',
        preview: {
          mutuals: [
            { handle: 'mutual-ok.bsky.social', avatar: MUTUAL_VALID_AVATAR },
            { handle: 'mutual-404.bsky.social', avatar: MUTUAL_MISSING_AVATAR },
            { handle: 'mutual-csp.example', avatar: MUTUAL_CSP_AVATAR },
          ],
          lastPost: null,
        },
        criteria: { mutualsCount: 3 },
      },
      2: {
        avatar: CSP_BLOCKED_AVATAR,
        description: 'Account with CSP-blocked avatar',
        preview: { mutuals: [], lastPost: null },
        criteria: { mutualsCount: 0 },
      },
    },
  });
  await mockAvatarRoutes(page);

  await page.goto('/');
  await expect(page.locator('#table-body tr')).toHaveCount(4);

  // Wait for lazy table row avatars to finish failing before clearing the session cache,
  // so late row error events cannot race with and repopulate the cache before the modal opens.
  await waitForTableRowFallbacks(page, ['did:plc:acct1', 'did:plc:acct2']);

  // Clear the session failure cache so the preview modal itself exercises live error fallback.
  await page.evaluate(async () => {
    const { clearFailedAvatarUrls } = await import('/src/app/avatar.js');
    clearFailedAvatarUrls();
  });

  const openPreview = async (did) => {
    const button = page.locator(`#table-body tr[data-did="${did}"] .preview-btn`);
    if (hasTouch) {
      await button.tap();
    } else {
      await button.focus();
      await page.keyboard.press('Enter');
    }
  };

  await openPreview('did:plc:acct1');
  const sheet = page.locator('#preview-sheet');
  await expect(sheet).toBeVisible();

  // Main avatar (404) falls back cleanly.
  const mainAvatar = sheet.locator('img.hover-card-avatar');
  await expectImageLoadedWithSrc(mainAvatar, DEFAULT_AVATAR_URL);
  await expect(mainAvatar).toHaveAttribute('data-avatar-fallback', 'applied');

  // Mutual avatars: valid stays intact, 404 and CSP-blocked both fall back cleanly.
  const mutualImgs = sheet.locator('.hover-card-mutual-avatars img');
  await expect(mutualImgs).toHaveCount(3);
  await expectImageLoadedWithSrc(mutualImgs.nth(0), MUTUAL_VALID_AVATAR);
  await expectImageLoadedWithSrc(mutualImgs.nth(1), DEFAULT_AVATAR_URL);
  await expect(mutualImgs.nth(1)).toHaveAttribute('data-avatar-fallback', 'applied');
  await expectImageLoadedWithSrc(mutualImgs.nth(2), DEFAULT_AVATAR_URL);
  await expect(mutualImgs.nth(2)).toHaveAttribute('data-avatar-fallback', 'applied');

  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  // Also verify CSP-blocked main avatar in the preview modal.
  await page.evaluate(async () => {
    const { clearFailedAvatarUrls } = await import('/src/app/avatar.js');
    clearFailedAvatarUrls();
  });
  await openPreview('did:plc:acct2');
  await expect(sheet).toBeVisible();
  await expectImageLoadedWithSrc(sheet.locator('img.hover-card-avatar'), DEFAULT_AVATAR_URL);
  await expect(sheet.locator('img.hover-card-avatar')).toHaveAttribute(
    'data-avatar-fallback',
    'applied',
  );

  await expectNoScriptCspViolations(page);
});

test('hover card falls back cleanly for broken main and mutual avatars under production CSP', async ({
  page,
  hasTouch,
}) => {
  test.skip(hasTouch, 'No hover on touch devices');

  await enableProductionCspAndTracking(page);
  await mockSignedInApp(page, {
    count: 4,
    patches: {
      2: {
        avatar: CSP_BLOCKED_AVATAR,
        description: 'Hover card CSP-blocked avatar test',
        preview: {
          mutuals: [
            { handle: 'mutual-ok.bsky.social', avatar: MUTUAL_VALID_AVATAR },
            { handle: 'mutual-404.bsky.social', avatar: MUTUAL_MISSING_AVATAR },
            { handle: 'mutual-csp.example', avatar: MUTUAL_CSP_AVATAR },
          ],
          lastPost: null,
        },
        criteria: { mutualsCount: 3 },
      },
    },
  });
  await mockAvatarRoutes(page);

  await page.goto('/');
  await expect(page.locator('#table-body tr')).toHaveCount(4);

  // Wait for the lazy table row avatar to finish failing before clearing the session cache.
  await waitForTableRowFallbacks(page, ['did:plc:acct2']);

  // Clear the session failure cache so the hover card itself exercises live error fallback.
  await page.evaluate(async () => {
    const { clearFailedAvatarUrls } = await import('/src/app/avatar.js');
    clearFailedAvatarUrls();
  });

  await page.locator('#table-body tr[data-did="did:plc:acct2"] .profile-cell').hover();
  const hoverCard = page.locator('#profile-hover-card');
  await expect(hoverCard).toBeVisible();

  await expectImageLoadedWithSrc(hoverCard.locator('img.hover-card-avatar'), DEFAULT_AVATAR_URL);
  await expect(hoverCard.locator('img.hover-card-avatar')).toHaveAttribute(
    'data-avatar-fallback',
    'applied',
  );

  const mutualImgs = hoverCard.locator('.hover-card-mutual-avatars img');
  await expect(mutualImgs).toHaveCount(3);
  await expectImageLoadedWithSrc(mutualImgs.nth(0), MUTUAL_VALID_AVATAR);
  await expectImageLoadedWithSrc(mutualImgs.nth(1), DEFAULT_AVATAR_URL);
  await expect(mutualImgs.nth(1)).toHaveAttribute('data-avatar-fallback', 'applied');
  await expectImageLoadedWithSrc(mutualImgs.nth(2), DEFAULT_AVATAR_URL);
  await expect(mutualImgs.nth(2)).toHaveAttribute('data-avatar-fallback', 'applied');

  await expectNoScriptCspViolations(page);
});
