import test from 'node:test';
import assert from 'node:assert';
import { DEFAULT_SITE_ORIGIN, clientMetadataPlugin, resolveSiteOrigin } from '../vite.config.js';
import { buildClientMetadata } from '../src/scopes.js';

function withSiteOriginEnv(value, fn) {
  const hadPrev = Object.prototype.hasOwnProperty.call(process.env, 'SITE_ORIGIN');
  const prev = process.env.SITE_ORIGIN;
  if (value === undefined) {
    delete process.env.SITE_ORIGIN;
  } else {
    process.env.SITE_ORIGIN = value;
  }
  try {
    return fn();
  } finally {
    if (hadPrev) {
      process.env.SITE_ORIGIN = prev;
    } else {
      delete process.env.SITE_ORIGIN;
    }
  }
}

function runPlugin(plugin) {
  const emitted = [];
  plugin.buildStart();
  plugin.generateBundle.call({
    emitFile(asset) {
      emitted.push(asset);
    },
  });
  return emitted;
}

test('resolveSiteOrigin', async (t) => {
  await t.test('falls back to production origin when unset or blank, ignoring process.env', () => {
    withSiteOriginEnv('https://nimbye--pr52-ambient.web.app', () => {
      assert.strictEqual(resolveSiteOrigin(undefined), DEFAULT_SITE_ORIGIN);
      assert.strictEqual(resolveSiteOrigin(null), DEFAULT_SITE_ORIGIN);
      assert.strictEqual(resolveSiteOrigin(''), DEFAULT_SITE_ORIGIN);
      assert.strictEqual(resolveSiteOrigin('   '), DEFAULT_SITE_ORIGIN);
    });
  });

  await t.test('accepts an HTTPS preview origin and strips a trailing slash', () => {
    assert.strictEqual(
      resolveSiteOrigin('https://nimbye--pr17-abc12345.web.app'),
      'https://nimbye--pr17-abc12345.web.app',
    );
    assert.strictEqual(
      resolveSiteOrigin('  https://nimbye--pr17-abc12345.web.app/  '),
      'https://nimbye--pr17-abc12345.web.app',
    );
  });

  await t.test('rejects invalid, non-origin, and control-character values', () => {
    for (const invalid of [
      'not-a-url',
      // eslint-disable-next-line sonarjs/no-clear-text-protocols -- intentionally testing non-HTTPS rejection
      'http://nimbye--pr17-abc12345.web.app',
      'https://nimbye--pr17-abc12345.web.app/subpath',
      'https://nimbye--pr17-abc12345.web.app//',
      'https://nimbye--pr17-abc12345.web.app?',
      'https://nimbye--pr17-abc12345.web.app?foo=1',
      'https://nimbye--pr17-abc12345.web.app#',
      'https://nimbye--pr17-abc12345.web.app#section',
      'https://@nimbye--pr17-abc12345.web.app',
      'https://user:pass@nimbye--pr17-abc12345.web.app',
      'https://nimbye--pr17\n-abc12345.web.app',
      'https://nimbye--pr17\r-abc12345.web.app',
      'https://nimbye--pr17\t-abc12345.web.app',
      'https://nimbye--pr17-abc12345.web.app\n',
    ]) {
      assert.throws(() => resolveSiteOrigin(invalid), /SITE_ORIGIN/);
    }
  });
});

test('clientMetadataPlugin', async (t) => {
  await t.test('emits oauth-client-metadata.json for an explicit origin', () => {
    const previewOrigin = 'https://nimbye--pr17-test.web.app';
    const emitted = runPlugin(clientMetadataPlugin(previewOrigin));

    assert.strictEqual(emitted.length, 1);
    assert.strictEqual(emitted[0].type, 'asset');
    assert.strictEqual(emitted[0].fileName, 'oauth-client-metadata.json');
    assert.deepStrictEqual(JSON.parse(emitted[0].source), buildClientMetadata(previewOrigin));
  });

  await t.test('reads process.env.SITE_ORIGIN when invoked with no argument', () => {
    const previewOrigin = 'https://nimbye--pr52-env.web.app';
    withSiteOriginEnv(previewOrigin, () => {
      const emitted = runPlugin(clientMetadataPlugin());
      assert.strictEqual(emitted.length, 1);
      assert.deepStrictEqual(JSON.parse(emitted[0].source), buildClientMetadata(previewOrigin));
    });
  });

  await t.test('falls back to DEFAULT_SITE_ORIGIN when process.env.SITE_ORIGIN is unset', () => {
    withSiteOriginEnv(undefined, () => {
      const emitted = runPlugin(clientMetadataPlugin());
      assert.strictEqual(emitted.length, 1);
      assert.deepStrictEqual(
        JSON.parse(emitted[0].source),
        buildClientMetadata(DEFAULT_SITE_ORIGIN),
      );
    });
  });

  await t.test('throws in buildStart when process.env.SITE_ORIGIN is invalid', () => {
    withSiteOriginEnv('https://nimbye--pr52-env.web.app/bad-path', () => {
      const plugin = clientMetadataPlugin();
      assert.throws(() => plugin.buildStart(), /SITE_ORIGIN/);
    });
  });
});
