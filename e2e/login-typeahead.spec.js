import { test, expect } from '@playwright/test';

const DEFAULT_ACTORS = [
  { handle: 'rowan.fyi', avatar: '' },
  { handle: 'rowan.bsky.social', avatar: '' },
];

async function mockSignedOutLogin(page, { actors = DEFAULT_ACTORS, blockTypeahead = false } = {}) {
  // Register the catch-all abort first because Playwright matches routes in LIFO order.
  await page.route(
    (url) => url.hostname !== '127.0.0.1',
    (route) => route.abort(),
  );

  await page.route(
    (url) => url.pathname === '/src/auth.js',
    (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `
          export function initOAuthClient() {
            return {
              async init() { return {}; },
              signIn(handle) {
                (window.__signInCalls ||= []).push(handle);
                return new Promise(() => {});
              },
            };
          }
        `,
      }),
  );

  if (blockTypeahead) {
    await page.route(
      (url) => url.pathname.includes('actor-typeahead'),
      (route) =>
        route.fulfill({
          contentType: 'text/javascript',
          body: 'export {};',
        }),
    );
  }

  await page.route('**/xrpc/app.bsky.actor.searchActorsTypeahead*', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ actors }),
    }),
  );
}

async function fillAndAwaitTypeahead(page, loginHandle, value) {
  const responsePromise = page.waitForResponse('**/xrpc/app.bsky.actor.searchActorsTypeahead*');
  await loginHandle.fill(value);
  await responsePromise;
  // Allow actor-typeahead's async res.json() + shadow DOM render to flush.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

test('submits on Enter when no suggestions are returned', async ({ page }) => {
  await mockSignedOutLogin(page, { actors: [] });
  await page.goto('/');

  const loginHandle = page.locator('#login-handle');
  const loginBtn = page.locator('#login-btn');

  await fillAndAwaitTypeahead(page, loginHandle, 'custom.pds.example');
  await loginHandle.press('Enter');

  await expect(loginBtn).toBeDisabled();
  await expect(loginBtn).toHaveText('Connecting...');
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['custom.pds.example']);
});

test('submits on Enter when dropdown is open with no suggestion highlighted', async ({ page }) => {
  await mockSignedOutLogin(page);
  await page.goto('/');

  const loginHandle = page.locator('#login-handle');
  const loginBtn = page.locator('#login-btn');

  await fillAndAwaitTypeahead(page, loginHandle, 'rowan.fyi');
  await loginHandle.press('Enter');

  await expect(loginBtn).toBeDisabled();
  await expect(loginBtn).toHaveText('Connecting...');
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['rowan.fyi']);
});

test('ArrowDown + Enter selects a suggestion without submitting, then Enter submits', async ({
  page,
}) => {
  await mockSignedOutLogin(page);
  await page.goto('/');

  const loginHandle = page.locator('#login-handle');
  const loginBtn = page.locator('#login-btn');

  // Verify no property descriptor monkey-patch is installed on the input element.
  const hasOwnValueDescriptor = await page.evaluate(
    () => Object.getOwnPropertyDescriptor(document.getElementById('login-handle'), 'value') != null,
  );
  expect(hasOwnValueDescriptor).toBe(false);

  await fillAndAwaitTypeahead(page, loginHandle, 'rowan');
  await loginHandle.press('ArrowDown');
  await loginHandle.press('ArrowDown');
  await loginHandle.press('Enter');

  await expect(loginHandle).toHaveValue('rowan.bsky.social');
  await expect(loginBtn).toBeEnabled();
  expect(await page.evaluate(() => window.__signInCalls || [])).toEqual([]);

  // Pressing Enter after selecting submits the form.
  await loginHandle.press('Enter');
  await expect(loginBtn).toBeDisabled();
  await expect(loginBtn).toHaveText('Connecting...');
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['rowan.bsky.social']);
});

test('clicking a suggestion selects it cleanly without submitting, then Enter submits', async ({
  page,
}) => {
  await mockSignedOutLogin(page);
  await page.goto('/');

  const loginHandle = page.locator('#login-handle');
  const loginBtn = page.locator('#login-btn');

  await loginHandle.scrollIntoViewIfNeeded();
  await fillAndAwaitTypeahead(page, loginHandle, 'rowan');

  // actor-typeahead renders its menu inside a closed shadow root directly below the input.
  const box = await loginHandle.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height + 24);

  await expect(loginHandle).toHaveValue('rowan.fyi');
  await expect(loginBtn).toBeEnabled();
  expect(await page.evaluate(() => window.__signInCalls || [])).toEqual([]);

  await loginHandle.press('Enter');
  await expect(loginBtn).toBeDisabled();
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['rowan.fyi']);
});

test('Escape closes the dropdown without submitting, and Enter then submits typed input', async ({
  page,
}) => {
  await mockSignedOutLogin(page);
  await page.goto('/');

  const loginHandle = page.locator('#login-handle');
  const loginBtn = page.locator('#login-btn');

  await fillAndAwaitTypeahead(page, loginHandle, 'rowan');
  await loginHandle.press('ArrowDown');
  await loginHandle.press('Escape');

  await expect(loginHandle).toHaveValue('rowan');
  await expect(loginBtn).toBeEnabled();
  expect(await page.evaluate(() => window.__signInCalls || [])).toEqual([]);

  // ArrowDown + Enter after Escape confirms the dropdown list was cleared (does not pick rowan.fyi).
  await loginHandle.press('ArrowDown');
  await loginHandle.press('Enter');
  await expect(loginHandle).toHaveValue('rowan');
  await expect(loginBtn).toBeDisabled();
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['rowan']);
});

test('does not submit on Enter when input is empty, composing, repeated, modified, or disabled', async ({
  page,
}) => {
  await mockSignedOutLogin(page, { actors: [] });
  await page.goto('/');

  const loginHandle = page.locator('#login-handle');
  const loginBtn = page.locator('#login-btn');

  // Empty required input must not submit even though actor-typeahead cancels Enter.
  await loginHandle.focus();
  await loginHandle.press('Enter');
  await expect(loginBtn).toBeEnabled();
  expect(await page.evaluate(() => window.__signInCalls || [])).toEqual([]);

  await fillAndAwaitTypeahead(page, loginHandle, 'rowan.fyi');

  // IME composition (standard isComposing and Safari/WebKit keyCode 229), key repeat, and
  // modified chords must not submit.
  await loginHandle.evaluate((el) => {
    const events = [
      { key: 'Enter', isComposing: true },
      { key: 'Enter', keyCode: 229, isComposing: false },
      { key: 'Enter', repeat: true },
    ];
    for (const init of events) {
      el.dispatchEvent(
        new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
      );
    }
  });
  await loginHandle.press('Control+Enter');
  await loginHandle.press('Meta+Enter');

  await expect(loginBtn).toBeEnabled();
  expect(await page.evaluate(() => window.__signInCalls || [])).toEqual([]);

  // Once connecting (input disabled), a subsequent Enter must not re-submit the form.
  await loginHandle.press('Enter');
  await expect(loginHandle).toBeDisabled();
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['rowan.fyi']);

  await loginHandle.evaluate((el) => {
    el.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
  });
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['rowan.fyi']);
});

test('Enter submits once natively when actor-typeahead is not upgraded', async ({ page }) => {
  await mockSignedOutLogin(page, { blockTypeahead: true });
  await page.goto('/');

  const isDefined = await page.evaluate(() =>
    Boolean(window.customElements.get('actor-typeahead')),
  );
  expect(isDefined).toBe(false);

  // Spy on requestSubmit to prove the custom keydown fallback stays inactive when Enter is not prevented.
  await page.evaluate(() => {
    const form = document.getElementById('login-form');
    const orig = form.requestSubmit.bind(form);
    window.__requestSubmitCalls = 0;
    form.requestSubmit = (...args) => {
      window.__requestSubmitCalls++;
      return orig(...args);
    };
  });

  const loginHandle = page.locator('#login-handle');
  const loginBtn = page.locator('#login-btn');

  // Empty required input must not submit.
  await loginHandle.focus();
  await loginHandle.press('Enter');
  await expect(loginBtn).toBeEnabled();
  expect(await page.evaluate(() => window.__signInCalls || [])).toEqual([]);
  expect(await page.evaluate(() => window.__requestSubmitCalls)).toBe(0);

  // Filled input submits once via native form submission, without calling requestSubmit().
  await loginHandle.fill('rowan.fyi');
  await loginHandle.press('Enter');
  await expect(loginBtn).toBeDisabled();
  expect(await page.evaluate(() => window.__signInCalls)).toEqual(['rowan.fyi']);
  expect(await page.evaluate(() => window.__requestSubmitCalls)).toBe(0);
});
