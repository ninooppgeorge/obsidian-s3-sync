import type { Vault } from 'obsidian';
import { ConflictError, SyncApi } from './api';
import type { FileResponse, ManifestEntry } from './protocol';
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

/**
 * What the local vault looks like right now.
 *
 * Deliberately holds no content: a vault with large attachments would put
 * hundreds of megabytes resident on a phone if every file's bytes were kept
 * for the duration of a sync. Content is re-read on demand for the few files
 * that actually need uploading.
 */
interface LocalFile {
  path: string;
  hash: string;
}

/** Files uploaded concurrently. Enough to hide mobile latency, few enough
 * not to swamp the radio or hold many file buffers at once. */
const CONCURRENCY = 4;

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
    const paths = [...new Set<string>([...local.keys(), ...remote.keys()])];

    // Work a few files at a time. Sync is latency-bound on mobile, so serial
    // round-trips dominate wall-clock on a large change set. Each worker
    // takes a distinct path and every path owns its own fileState key, so
    // concurrent workers never touch the same state. A failing file records
    // its error and never rejects, so one bad file cannot abort the sync.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < paths.length) {
        const path = paths[next++];
        try {
          await this.syncOne(
            path,
            local.get(path),
            remote.get(path),
            lastSync[path],
            result,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.log(`error on ${path}: ${message}`);
          result.errors.push(`${path}: ${message}`);
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, paths.length) }, worker),
    );

    // Persist once, after every worker has drained.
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
        await this.push(path, base?.rev ?? remote.rev, result);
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

      // Hand the fetched file on, so resolving costs no second download.
      await this.resolveConflict(path, result, undefined, remoteFile);
      return;
    }

    // Local only.
    if (local && !remote) {
      if (base) {
        // It existed at last sync and is gone from the server, so another
        // device deleted it. Honour the delete unless we also edited it.
        if (localChanged) {
          // Deleted remotely but edited here — keep our copy by re-creating it.
          await this.push(path, null, result);
        } else {
          await this.vault.adapter.remove(path);
          delete this.settings.fileState[path];
          result.deletedLocal++;
          this.log(`deleted locally: ${path}`);
        }
      } else {
        // New here, never seen by the server.
        await this.push(path, null, result);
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

  /**
   * Upload the local file, conditional on `baseRev`.
   *
   * Takes no LocalFile: content and hash are both derived here at push time
   * from a fresh read, so the caller need only say which path to send.
   */
  private async push(
    path: string,
    baseRev: string | null,
    result: SyncResult,
  ): Promise<void> {
    // Read at push time rather than holding every file's bytes for the whole
    // sync. Re-hash rather than trusting the hash from the scan: the file may
    // have been edited in between, and uploading content under a stale hash
    // would record sync state that does not match what was sent.
    //
    // The file may also be gone — deleted or renamed since the scan. That is
    // an ordinary thing for a user to do, not a sync failure: skip it and let
    // the next sync see the deletion and propagate it properly.
    if (!(await this.vault.adapter.exists(path))) {
      this.log(`skipped, no longer present: ${path}`);
      return;
    }

    const data = await this.vault.adapter.readBinary(path);
    const hash = await sha256(data);

    try {
      const res = await this.api.putFile(path, baseRev, toBase64(data));
      this.settings.fileState[path] = { hash, rev: res.rev };
      result.pushed++;
      this.log(`pushed: ${path}`);
    } catch (err) {
      if (err instanceof ConflictError) {
        // The server moved between our manifest read and this write. The
        // bytes are already in hand, so only the server's copy is fetched.
        await this.resolveConflict(path, result, data);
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
    result: SyncResult,
    localData?: ArrayBuffer,
    serverFile?: FileResponse,
  ): Promise<void> {
    // Both may already be in hand depending on which path detected the
    // conflict. Fetch only what is missing, so no file is downloaded or read
    // twice for a single conflict.
    const localBytes =
      localData ?? (await this.vault.adapter.readBinary(path));
    // Hash the bytes actually being written, never a hash captured earlier.
    // A scan-time hash goes stale the moment the file is edited again, and
    // recording it against different content would make the next sync see a
    // phantom local edit and conflict the file with itself.
    const localHash = await sha256(localBytes);
    const server = serverFile ?? (await this.api.getFile(path));
    const serverBytes = fromBase64(server.content);

    const copyPath = conflictPath(path, this.settings.deviceName, new Date());

    await this.ensureParentFolder(copyPath);
    await this.vault.adapter.writeBinary(copyPath, localBytes);

    // Adopt the server's version at the canonical path.
    await this.vault.adapter.writeBinary(path, serverBytes);
    this.settings.fileState[path] = {
      hash: await sha256(serverBytes),
      rev: server.rev,
    };

    // Push the conflict copy so the divergence is visible everywhere, not
    // just on the device that happened to lose.
    try {
      const res = await this.api.putFile(copyPath, null, toBase64(localBytes));
      this.settings.fileState[copyPath] = { hash: localHash, rev: res.rev };
    } catch (err) {
      // If the copy cannot be pushed it still exists locally and will be
      // picked up on the next sync, so this is not fatal.
      this.log(`could not push conflict copy ${copyPath}: ${String(err)}`);
    }

    result.conflicts.push(copyPath);
    result.pulled++;
    this.log(
      `conflict on ${path}, kept your version as ${copyPath} (server rev ${server.rev})`,
    );
  }

  /**
   * Create any missing parent folders for a path.
   *
   * Checking `exists` and then calling `mkdir` is not atomic, and workers run
   * concurrently — two files landing in the same new folder can both see it
   * missing and both try to create it. Attempt the create and treat an
   * already-exists rejection as success, which is the outcome either way.
   */
  private async ensureParentFolder(path: string): Promise<void> {
    const lastSlash = path.lastIndexOf('/');
    if (lastSlash === -1) return;
    const dir = path.slice(0, lastSlash);
    if (!dir) return;
    if (await this.vault.adapter.exists(dir)) return;

    try {
      await this.vault.adapter.mkdir(dir);
    } catch (err) {
      // Someone else created it in the meantime. Anything else is real.
      if (await this.vault.adapter.exists(dir)) return;
      throw err;
    }
  }

  /**
   * Hash every syncable file in the vault.
   *
   * Each file's bytes are read, hashed, and immediately released, so peak
   * memory is one file rather than the whole vault.
   */
  private async readLocalFiles(): Promise<Map<string, LocalFile>> {
    const files = new Map<string, LocalFile>();

    // `getFiles` covers markdown and attachments but omits dotfolders such as
    // .obsidian, which is what we want: config sync is a separate concern and
    // syncing it would carry this plugin's own token into the vault.
    for (const file of this.vault.getFiles()) {
      const path = file.path;
      if (isExcluded(path, this.settings.excludePatterns)) continue;

      const data = await this.vault.adapter.readBinary(path);
      files.set(path, { path, hash: await sha256(data) });
    }

    return files;
  }
}
