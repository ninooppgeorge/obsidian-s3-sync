import { Notice, Plugin } from 'obsidian';
import { SyncApi } from './api';
import {
  DEFAULT_SETTINGS,
  S3SyncSettingTab,
  type S3SyncSettings,
} from './settings';
import { SyncEngine, type SyncResult } from './sync';

/** What caused a sync to run. Affects only how loudly the result is reported. */
type SyncTrigger = 'manual' | 'timer' | 'focus' | 'startup';

/** Wait this long after startup before the first sync, so launch stays fast. */
const STARTUP_DELAY_MS = 4000;

/**
 * Ignore focus events that arrive within this window of the last sync.
 * Alt-tabbing repeatedly should not hammer the API.
 */
const FOCUS_DEBOUNCE_MS = 60_000;

export default class S3SyncPlugin extends Plugin {
  settings: S3SyncSettings = DEFAULT_SETTINGS;

  private syncing = false;
  private lastSyncAt = 0;
  private timer: number | null = null;
  private statusBar: HTMLElement | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addSettingTab(new S3SyncSettingTab(this.app, this));

    this.statusBar = this.addStatusBarItem();
    this.setStatus('idle');

    this.addRibbonIcon('refresh-cw', 'Sync vault to S3', () => {
      void this.runSync('manual');
    });

    this.addCommand({
      id: 'sync-now',
      name: 'Sync now',
      callback: () => {
        void this.runSync('manual');
      },
    });

    if (this.settings.syncOnFocus) {
      this.registerDomEvent(window, 'focus', () => {
        if (Date.now() - this.lastSyncAt < FOCUS_DEBOUNCE_MS) return;
        void this.runSync('focus');
      });
    }

    this.restartSyncTimer();

    if (this.settings.syncOnStartup) {
      // Defer past layout-ready so the first sync never competes with the
      // vault opening.
      this.app.workspace.onLayoutReady(() => {
        window.setTimeout(() => void this.runSync('startup'), STARTUP_DELAY_MS);
      });
    }
  }

  onunload(): void {
    this.clearSyncTimer();
  }

  async loadSettings(): Promise<void> {
    const stored = (await this.loadData()) as Partial<S3SyncSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
    // fileState is written on every sync; a stored null would break indexing.
    if (!this.settings.fileState) this.settings.fileState = {};
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  notifyUser(message: string): void {
    new Notice(message);
  }

  restartSyncTimer(): void {
    this.clearSyncTimer();
    if (!this.settings.autoSync) return;

    const minutes = Math.max(1, this.settings.syncIntervalMinutes);
    this.timer = window.setInterval(
      () => void this.runSync('timer'),
      minutes * 60_000,
    );
    // registerInterval ensures the timer dies with the plugin.
    this.registerInterval(this.timer);
  }

  private clearSyncTimer(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private setStatus(text: string): void {
    this.statusBar?.setText(`S3: ${text}`);
  }

  private configured(): boolean {
    return Boolean(
      this.settings.apiUrl && this.settings.apiToken && this.settings.vaultId,
    );
  }

  /**
   * Refuse to sync if this vault's local state was built against a different
   * vault ID.
   *
   * Local state records what each file looked like at the last sync. Point it
   * at a different remote vault and every one of that vault's notes reads as
   * new, so both vaults pull each other's contents and merge — across every
   * device, within a couple of syncs. Nothing is destroyed, but untangling it
   * by hand is miserable, so a mismatch stops rather than proceeds.
   *
   * Returns an error message, or null when it is safe to sync.
   */
  private vaultBindingError(): string | null {
    const { vaultId, boundVaultId } = this.settings;
    if (!boundVaultId || boundVaultId === vaultId) return null;
    return (
      `This vault is synced with "${boundVaultId}" but the Vault ID is now ` +
      `"${vaultId}". Syncing would merge two vaults together. Change it back, ` +
      `or use Reset sync state to deliberately rebind.`
    );
  }

  async testConnection(): Promise<void> {
    if (!this.configured()) {
      this.notifyUser('Set the API URL, token and vault ID first.');
      return;
    }
    try {
      const api = new SyncApi(
        this.settings.apiUrl,
        this.settings.apiToken,
        this.settings.vaultId,
      );
      const count = await api.ping();
      this.notifyUser(
        `Connected. ${count} file(s) in vault "${this.settings.vaultId}".`,
      );
    } catch (err) {
      this.notifyUser(
        `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Run one sync.
   *
   * `trigger` only affects how loudly we report: a manual sync always shows a
   * result, while background syncs stay quiet unless something needs
   * attention. The guard means overlapping triggers cannot run two syncs at
   * once and race each other's writes.
   */
  async runSync(trigger: SyncTrigger): Promise<void> {
    if (this.syncing) {
      if (trigger === 'manual') this.notifyUser('Sync already in progress.');
      return;
    }

    if (!this.configured()) {
      if (trigger === 'manual') {
        this.notifyUser('Set the API URL, token and vault ID in settings first.');
      }
      return;
    }

    // Always surface a binding mismatch, whatever the trigger: silently not
    // syncing is how people lose work, and this one is user-fixable.
    const bindingError = this.vaultBindingError();
    if (bindingError) {
      this.setStatus('vault mismatch');
      this.notifyUser(bindingError);
      return;
    }

    this.syncing = true;
    this.setStatus('syncing…');

    try {
      const api = new SyncApi(
        this.settings.apiUrl,
        this.settings.apiToken,
        this.settings.vaultId,
      );
      const engine = new SyncEngine(
        this.app.vault,
        api,
        this.settings,
        () => this.saveSettings(),
        (message) => console.log(`[s3-sync] ${message}`),
      );

      const result = await engine.sync();

      // Claim the binding once a sync has actually succeeded, so local state
      // and the vault it describes can no longer drift apart unnoticed.
      if (this.settings.boundVaultId !== this.settings.vaultId) {
        this.settings.boundVaultId = this.settings.vaultId;
        await this.saveSettings();
      }

      this.lastSyncAt = Date.now();
      this.report(result, trigger);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[s3-sync] sync failed', err);
      this.setStatus('failed');
      // Always surface a total failure: silently not syncing is how people
      // lose work.
      this.notifyUser(`Sync failed: ${message}`);
    } finally {
      this.syncing = false;
    }
  }

  private report(result: SyncResult, trigger: SyncTrigger): void {
    const changed =
      result.pulled + result.pushed + result.deletedLocal + result.deletedRemote;

    const parts: string[] = [];
    if (result.pulled) parts.push(`↓${result.pulled}`);
    if (result.pushed) parts.push(`↑${result.pushed}`);
    if (result.deletedLocal || result.deletedRemote) {
      parts.push(`−${result.deletedLocal + result.deletedRemote}`);
    }

    this.setStatus(parts.length ? parts.join(' ') : 'up to date');

    // Conflicts and errors always warrant a notice, whatever the trigger.
    if (result.conflicts.length) {
      this.notifyUser(
        `${result.conflicts.length} conflict(s). Your version saved as: ` +
          result.conflicts.slice(0, 3).join(', ') +
          (result.conflicts.length > 3 ? '…' : ''),
      );
    }

    if (result.errors.length) {
      this.notifyUser(
        `${result.errors.length} file(s) failed to sync. See console for detail.`,
      );
    }

    if (trigger === 'manual' && !result.conflicts.length && !result.errors.length) {
      this.notifyUser(changed ? `Synced (${parts.join(' ')})` : 'Already up to date.');
    }
  }
}
