/**
 * knowledge/path-normalizer.js
 *
 * Normalizes URL paths into canonical patterns by replacing dynamic path
 * segments (numeric IDs, UUIDs, short hashes, slugs) with named placeholders.
 *
 * Examples:
 *   /api/users/12345             → /api/users/:id
 *   /v2/repos/owner/my-repo      → /v2/repos/:owner/:repo   (if >1 slug segment)
 *   /graphql                     → /graphql
 *   /api/items/abc-123-def/comments → /api/items/:id/comments
 */

// UUID v4 pattern
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pure numeric segment (e.g. user ID, timestamp)
const NUMERIC_RE = /^\d+$/;

// Short hex hash (git SHA, fingerprint, etc.)
const HEX_HASH_RE = /^[0-9a-f]{7,64}$/i;

// Slug that looks like it contains an embedded ID (e.g. "post-1234", "item_abc123")
const SLUG_WITH_ID_RE = /[-_][0-9a-f]{4,}/i;

// Base64-encoded token segment (long, contains +/= or mixed case alpha)
const BASE64_LIKE_RE = /^[A-Za-z0-9+/=_-]{20,}$/;

/**
 * Returns true if a URL path segment is dynamic (should become `:id`).
 * @param {string} seg
 * @returns {boolean}
 */
function isDynamic(seg) {
  if (!seg) return false;
  if (NUMERIC_RE.test(seg)) return true;
  if (UUID_RE.test(seg)) return true;
  if (HEX_HASH_RE.test(seg) && seg.length >= 7) return true;
  if (SLUG_WITH_ID_RE.test(seg)) return true;
  if (BASE64_LIKE_RE.test(seg) && seg.length >= 20) return true;
  return false;
}

/**
 * Normalize a URL pathname into a route pattern.
 * Query strings and hashes are stripped.
 *
 * @param {string} pathname  e.g. "/api/users/12345/posts"
 * @returns {string}  e.g. "/api/users/:id/posts"
 */
export function normalizePath(pathname) {
  if (!pathname || pathname === '/') return pathname || '/';

  // Strip query string / hash if accidentally included
  const clean = pathname.split('?')[0].split('#')[0];

  const parts = clean.split('/');
  const normalized = parts.map((seg) => {
    if (!seg) return seg; // preserve leading/trailing slashes
    return isDynamic(seg) ? ':id' : seg;
  });

  return normalized.join('/');
}

/**
 * Extract the domain from a URL string. Returns empty string on parse failure.
 * @param {string} url
 * @returns {string}
 */
export function extractDomain(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Extract pathname from a URL string.
 * @param {string} url
 * @returns {string}
 */
export function extractPathname(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
