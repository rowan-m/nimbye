import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { buildClientMetadata } from './src/scopes.js';

/**
 * The headers Firebase Hosting sends for every path, so `npm run preview` runs the build
 * under the same Content-Security-Policy and other headers as production.
 */
function productionHeaders() {
  const { hosting } = JSON.parse(readFileSync('./firebase.json', 'utf8'));
  const rule = hosting.headers.find((h) => h.source === '**');
  return Object.fromEntries((rule?.headers ?? []).map(({ key, value }) => [key, value]));
}

export const DEFAULT_SITE_ORIGIN = 'https://nimbye.web.app';

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Resolves and validates the origin used to generate `oauth-client-metadata.json`.
 * PR preview deploys pass the preview channel URL via `SITE_ORIGIN` at build time.
 */
export function resolveSiteOrigin(rawOrigin) {
  if (rawOrigin == null) return DEFAULT_SITE_ORIGIN;

  if (hasControlChar(rawOrigin)) {
    throw new Error(`Invalid SITE_ORIGIN: "${rawOrigin}"`);
  }

  const trimmed = rawOrigin.trim();
  if (!trimmed) return DEFAULT_SITE_ORIGIN;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid SITE_ORIGIN: "${trimmed}"`);
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.href !== `${parsed.origin}/` ||
    parsed.username ||
    parsed.password ||
    trimmed.includes('@') ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new Error(
      `SITE_ORIGIN must be an HTTPS origin without a path, query, or fragment: "${trimmed}"`,
    );
  }

  return parsed.origin;
}

/** Emits oauth-client-metadata.json from the same source the OAuth client uses at runtime. */
export function clientMetadataPlugin(rawOrigin) {
  let siteOrigin = DEFAULT_SITE_ORIGIN;
  return {
    name: 'nimbye-client-metadata',
    apply: 'build',
    buildStart() {
      siteOrigin = resolveSiteOrigin(rawOrigin ?? process.env.SITE_ORIGIN);
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'oauth-client-metadata.json',
        source: JSON.stringify(buildClientMetadata(siteOrigin), null, 2) + '\n',
      });
    },
  };
}

export default defineConfig({
  plugins: [clientMetadataPlugin()],
  preview: {
    host: '127.0.0.1',
    headers: productionHeaders(),
  },
  build: {
    // The lazily-loaded atproto.js chunk is dominated by @atproto/api's generated lexicon
    // schemas (~650 kB minified, ~115 kB gzip), which can't be split further. It's only
    // fetched once a session exists, so raise the warning threshold to just above it.
    chunkSizeWarningLimit: 700,
  },
});
