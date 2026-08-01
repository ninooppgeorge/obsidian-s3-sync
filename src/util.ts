/**
 * Helpers that must work identically on desktop and mobile.
 *
 * Nothing here may touch Node APIs: `Buffer` and `crypto` do not exist in
 * Obsidian's mobile runtime. Everything below uses Web APIs only.
 */

/** Encode raw bytes as base64. */
export function toBase64(bytes: ArrayBuffer): string {
  const arr = new Uint8Array(bytes);
  // Chunked to avoid blowing the argument limit of String.fromCharCode on
  // large attachments, which would throw for files over a few hundred KB.
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < arr.length; i += CHUNK) {
    binary += String.fromCharCode(...arr.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Decode base64 back to raw bytes. */
export function fromBase64(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * SHA-256 of the given bytes, hex encoded.
 *
 * Used to decide whether a local file changed since the last sync. It is
 * compared only against other hashes produced here, never against the
 * server's rev, so the algorithm is a local implementation detail.
 */
export async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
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
