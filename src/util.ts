import { arrayBufferToBase64, arrayBufferToHex, base64ToArrayBuffer } from 'obsidian';

/**
 * Helpers that must work identically on desktop and mobile.
 *
 * Nothing here may touch Node APIs: `Buffer` and the `crypto` module do not
 * exist in Obsidian's mobile runtime. Encoding goes through Obsidian's own
 * helpers, which are part of its cross-platform API.
 */

/**
 * Encode raw bytes as base64.
 *
 * Delegates to Obsidian rather than a local `btoa` loop. A naive
 * implementation passes the whole buffer through `String.fromCharCode(...)`,
 * which exceeds the JS argument limit and throws on attachments over a few
 * hundred KB; Obsidian's helper handles large buffers correctly.
 */
export function toBase64(bytes: ArrayBuffer): string {
  return arrayBufferToBase64(bytes);
}

/** Decode base64 back to raw bytes. Counterpart to {@link toBase64}. */
export function fromBase64(b64: string): ArrayBuffer {
  return base64ToArrayBuffer(b64);
}

/**
 * SHA-256 of the given bytes, hex encoded.
 *
 * Used to decide whether a local file changed since the last sync. It is
 * compared only against other hashes produced here, never against the
 * server's rev, so the algorithm is a local implementation detail.
 */
export async function sha256(bytes: ArrayBuffer): Promise<string> {
  // `crypto.subtle` is the Web Crypto API, present on desktop and mobile —
  // not Node's crypto module.
  return arrayBufferToHex(await crypto.subtle.digest('SHA-256', bytes));
}

/**
 * True if `path` matches any exclusion pattern.
 *
 * Patterns are deliberately simple rather than full globs:
 *   - trailing "/" matches the folder and everything under it
 *   - "*" matches within a single path segment
 *   - anything else is an exact match or a bare filename match
 */
export function isExcluded(path: string, patterns: string[]): boolean {
  for (const pattern of patterns) {
    if (!pattern) continue;

    if (pattern.endsWith('/')) {
      if (path === pattern.slice(0, -1) || path.startsWith(pattern)) return true;
      continue;
    }

    if (pattern.includes('*')) {
      const escaped = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*');
      if (new RegExp(`^${escaped}$`).test(path)) return true;
      // Also match a bare filename pattern at any depth, so "*.tmp" works
      // without the user having to write "**/*.tmp".
      const base = path.split('/').pop() ?? '';
      if (!pattern.includes('/') && new RegExp(`^${escaped}$`).test(base)) {
        return true;
      }
      continue;
    }

    if (path === pattern) return true;
    // A bare name with no slash matches that name anywhere in the tree.
    if (!pattern.includes('/') && (path.split('/').pop() ?? '') === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Build the name for a conflict copy, preserving the extension so Obsidian
 * still treats it as a note: "notes/a.md" -> "notes/a (conflict phone 2026-08-02).md"
 */
export function conflictPath(
  path: string,
  deviceName: string,
  timestamp: Date,
): string {
  const stamp = [
    timestamp.getFullYear(),
    String(timestamp.getMonth() + 1).padStart(2, '0'),
    String(timestamp.getDate()).padStart(2, '0'),
  ].join('-');
  const time = [
    String(timestamp.getHours()).padStart(2, '0'),
    String(timestamp.getMinutes()).padStart(2, '0'),
    String(timestamp.getSeconds()).padStart(2, '0'),
  ].join('');

  const device = deviceName || 'device';
  const suffix = ` (conflict ${device} ${stamp} ${time})`;

  const lastSlash = path.lastIndexOf('/');
  const dir = lastSlash === -1 ? '' : path.slice(0, lastSlash + 1);
  const name = lastSlash === -1 ? path : path.slice(lastSlash + 1);

  const lastDot = name.lastIndexOf('.');
  // A leading dot is part of the name, not an extension separator.
  if (lastDot <= 0) return `${dir}${name}${suffix}`;
  return `${dir}${name.slice(0, lastDot)}${suffix}${name.slice(lastDot)}`;
}
