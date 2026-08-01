import type { Vault } from 'obsidian';
import { ConflictError, SyncApi } from './api';
import type { ManifestEntry } from './protocol';
import type { FileState, S3SyncSettings } from './settings';
import { conflictPath, fromBase64, isExcluded, sha256, toBase64 } from './util';

export interface SyncResult {
  pulled: number;
  pushed: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: string[];
  errors: string[];
}

/** What the local vault looks like right now. */
interface LocalFile {
  path: string;
  hash: string;
  data: ArrayBuffer;
}

type Logger = (message: string) => void;

/**
 * The sync engine.
 *
 * Decides what to do per file by comparing three things: the file on disk
 * now, what was on disk at the last successful sync (`fileState`), and what
 * the server has. Two of those are not enough — without the last-sync record
 * you cannot distinguish "I created this file" from "someone else deleted it",
 * and you would resurrect deleted notes forever.
 */
export class SyncEngine {
  constructor(
    private readonly vault: Vault,
    private readonly api: SyncApi,
    private readonly settings: S3SyncSettings,
    private readonly saveSettings: () => Promise<void>,
    private readonly log: Logger = () => {},
  ) {}

  async sync(): Promise<SyncResult> {
    const result: SyncResult = {
      pulled: 0,
      pushed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: [],
      errors: [],
    };

    const [local, manifest] = await Promise.all([
      this.readLocalFiles(),
      this.api.getManifest(),
    ]);

    const remote = new Map<string, ManifestEntry>();
    for (const entry of manifest.entries) {
      if (isExcluded(entry.path, this.settings.excludePatterns)) continue;
      remote.set(entry.path, entry);
    }

    const lastSync = this.settings.fileState;
    const paths = new Set<string>([...local.keys(), ...remote.keys()]);

    for (const path of paths) {
      try {
        await this.syncOne(path, local.get(path), remote.get(path), lastSync[path], result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log(`error on ${path}: ${message}`);
        result.errors.push(`${path}: ${message}`);
      }
    }

    await this.saveSettings();
    return result;
  }

  /**
   * Resolve one path.
   *
   * `base` is the state recorded at the last successful sync, and is what
   * turns an ambiguous two-way difference into a decidable three-way one.
   */
  private async syncOne(
    path: string,
    local: LocalFile | undefined,
    remote: ManifestEntry | undefined,
    base: FileState | undefined,
    result: SyncResult,
  ): Promise<void> {
    const localChanged = local ? local.hash !== base?.hash : base !== undefined;
    const remoteChanged = remote ? remote.rev !== base?.rev : base !== undefined;

    // Present on both sides.
    if (local && remote) {
      if (!localChanged && !remoteChanged) return;

      if (localChanged && !remoteChanged) {
        await this.push(path, local, base?.rev ?? remote.rev, result);
        return;
      }

      if (!localChanged && remoteChanged) {
        await this.pull(path, result);
        return;
      }

      // Both sides moved. If they happen to agree byte-for-byte there is
      // nothing to reconcile — just record the new rev.
      const remoteFile = await this.api.getFile(path);
      const remoteHash = await sha256(fromBase64(remoteFile.content));
      if (remoteHash === local.hash) {
        this.settings.fileState[path] = { hash: local.hash, rev: remoteFile.rev };
        return;
      }

      await this.resolveConflict(path, local, remoteFile.rev, result);
      return;
    }

    // Local only.
    if (local && !remote) {
      if (base) {
        // It existed at last sync and is gone from the server, so another
        // device deleted it. Honour the delete unless we also edited it.
        if (localChanged) {
          // Deleted remotely but edited here — keep our copy by re-creating it.
          await this.push(path, local, null, result);
        } else {
          await this.vault.adapter.remove(path);
          delete this.settings.fileState[path];
          result.deletedLocal++;
          this.log(`deleted locally: ${path}`);
        }
      } else {
        // New here, never seen by the server.
        await this.push(path, local, null, result);
      }
      return;
    }

    // Remote only.
    if (!local && remote) {
      if (base) {
        // It existed at last sync and is gone from disk, so we deleted it.
        if (remoteChanged) {
          // Deleted here but edited elsewhere — the edit wins; pull it back.
          await this.pull(path, result);
        } else {
          await this.api.deleteFile(path);
          delete this.settings.fileState[path];
          result.deletedRemote++;
          this.log(`deleted remotely: ${path}`);
        }
      } else {
        await this.pull(path, result);
      }
    }
  }

  /**
   * Fetch the server's version and write it to disk.
   *
   * Takes only the path: the manifest entry's rev is not passed through
   * because the authoritative rev is whatever the file fetch returns, and
   * using the older manifest value could record a rev that is already stale.
   */
  private async pull(path: string, result: SyncResult): Promise<void> {
    const file = await this.api.getFile(path);
    const bytes = fromBase64(file.content);

    await this.ensureParentFolder(path);
    await this.vault.adapter.writeBinary(path, bytes);

    this.settings.fileState[path] = {
      hash: await sha256(bytes),
      rev: file.rev,
    };
    result.pulled++;
    this.log(`pulled: ${path}`);
  }

  private async push(
    path: string,
    local: LocalFile,
    baseRev: string | null,
    result: SyncResult,
  ): Promise<void> {
    try {
      const res = await this.api.putFile(path, baseRev, toBase64(local.data));
      this.settings.fileState[path] = { hash: local.hash, rev: res.rev };
      result.pushed++;
      this.log(`pushed: ${path}`);
    } catch (err) {
      if (err instanceof ConflictError) {
        // The server moved between our manifest read and this write.
        await this.resolveConflict(path, local, err.currentRev, result);
        return;
      }
      throw err;
    }
  }

  /**
   * Both sides changed: keep the server's version at the real path and write
   * ours alongside it as a conflict copy.
   *
   * The server's version wins the original filename because every other
   * device already agrees on it — adopting it keeps the vault convergent.
   * Nothing is discarded; the losing edit is preserved as a new note that
   * itself syncs to every device.
   */
  private async resolveConflict(
    path: string,
    local: LocalFile,
    currentRev: string,
    result: SyncResult,
  ): Promise<void> {
    const copyPath = conflictPath(path, this.settings.deviceName, new Date());

    await this.ensureParentFolder(copyPath);
    await this.vault.adapter.writeBinary(copyPath, local.data);

    // Adopt the server's version at the canonical path.
    const serverFile = await this.api.getFile(path);
    const serverBytes = fromBase64(serverFile.content);
    await this.vault.adapter.writeBinary(path, serverBytes);
    this.settings.fileState[path] = {
      hash: await sha256(serverBytes),
      rev: serverFile.rev,
    };

    // Push the conflict copy so the divergence is visible everywhere, not
    // just on the device that happened to lose.
    try {
      const res = await this.api.putFile(copyPath, null, toBase64(local.data));
      this.settings.fileState[copyPath] = { hash: local.hash, rev: res.rev };
    } catch (err) {
      // If the copy cannot be pushed it still exists locally and will be
      // picked up on the next sync, so this is not fatal.
      this.log(`could not push conflict copy ${copyPath}: ${String(err)}`);
    }

    result.conflicts.push(copyPath);
    result.pulled++;
    this.log(`conflict on ${path}, kept your version as ${copyPath} (server rev ${currentRev})`);
  }

  /** Create any missing parent folders for a path. */
  private async ensureParentFolder(path: string): Promise<void> {
    const lastSlash = path.lastIndexOf('/');
    if (lastSlash === -1) return;
    const dir = path.slice(0, lastSlash);
    if (!dir) return;
    if (await this.vault.adapter.exists(dir)) return;
    await this.vault.adapter.mkdir(dir);
  }

  /** Read every syncable file in the vault, with its content hash. */
  private async readLocalFiles(): Promise<Map<string, LocalFile>> {
    const files = new Map<string, LocalFile>();

    // `getFiles` covers markdown and attachments but omits dotfolders such as
    // .obsidian, which is what we want: config sync is a separate concern and
    // syncing it would carry this plugin's own token into the vault.
    for (const file of this.vault.getFiles()) {
      const path = file.path;
      if (isExcluded(path, this.settings.excludePatterns)) continue;

      const data = await this.vault.adapter.readBinary(path);
      files.set(path, { path, hash: await sha256(data), data });
    }

    return files;
  }
}
