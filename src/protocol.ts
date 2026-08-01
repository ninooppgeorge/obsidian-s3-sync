/**
 * Wire contract between the Lambda backend and the Obsidian plugin.
 *
 * This file is duplicated verbatim in the infra repo at
 * src/handler/protocol.ts. The two repos deploy independently, so the types
 * are copied rather than shared through a package. Change one, change the other.
 */

/**
 * Header carrying the vault identifier on every request.
 *
 * One bucket holds many vaults, each under its own key prefix. The server
 * derives that prefix from this header, so a request can only ever address
 * the vault it names — there is no operation that spans vaults.
 */
export const VAULT_HEADER = 'x-vault-id';

/**
 * Constraints on a vault identifier.
 *
 * Deliberately narrow, because the value becomes part of an S3 key prefix:
 * anything that could alter path structure — slashes, dots, control
 * characters — is rejected rather than escaped. Lowercase only, so two
 * vaults cannot differ solely by case and read as identical to a human.
 */
export const VAULT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** One file as the server sees it. */
export interface ManifestEntry {
  /** Vault-relative POSIX path, e.g. "notes/daily/2026-08-01.md". */
  path: string;
  /**
   * Opaque server-side version of this file's content.
   *
   * Clients must treat it as a bare token: send back what was last received
   * and never attempt to parse or order it. Backed by the S3 ETag.
   */
  rev: string;
  /** Size in bytes of the decoded content. */
  size: number;
  /** Server-side last-modified time, epoch milliseconds. */
  mtime: number;
}

export interface ManifestResponse {
  entries: ManifestEntry[];
}

export interface FileResponse {
  path: string;
  rev: string;
  mtime: number;
  /** Base64-encoded file content. Binary-safe, so attachments work. */
  content: string;
}

export interface PutFileRequest {
  /**
   * The rev this edit was based on, or null if the client believes the file
   * is new. A mismatch against the server's current rev is a conflict.
   */
  baseRev: string | null;
  /** Base64-encoded file content. */
  content: string;
}

export interface PutFileResponse {
  path: string;
  rev: string;
  mtime: number;
}

/**
 * Returned with HTTP 409 when a write was based on a stale rev, so the client
 * can keep its own version as a conflict copy and adopt the server's.
 */
export interface ConflictResponse {
  error: 'conflict';
  path: string;
  /** The server's current rev, which the client should now treat as the base. */
  currentRev: string;
}
