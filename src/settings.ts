import { App, PluginSettingTab, Setting } from 'obsidian';
import type S3SyncPlugin from './main';
import { VAULT_ID_PATTERN } from './protocol';

export interface S3SyncSettings {
  /** Base URL of the API, e.g. https://abc123.execute-api.ap-south-1.amazonaws.com */
  apiUrl: string;
  /** Bearer token for the API. */
  apiToken: string;
  /**
   * Which vault in the bucket this Obsidian vault syncs with.
   *
   * One backend holds many vaults, each under its own key prefix, so this is
   * what keeps them apart. Every device syncing the same notes must use the
   * same value.
   */
  vaultId: string;
  /**
   * The vaultId this local state was built against.
   *
   * Recorded on the first successful sync and compared before every later
   * one. Changing the vaultId of an already-synced vault would make the whole
   * remote look new and merge two vaults together, so it is refused rather
   * than obeyed. Reset sync state to deliberately rebind.
   */
  boundVaultId: string;
  /**
   * Label for this device, used to name conflict copies so you can tell
   * which device produced the losing edit.
   */
  deviceName: string;
  /** Whether to sync automatically on a timer. */
  autoSync: boolean;
  /** Minutes between automatic syncs. */
  syncIntervalMinutes: number;
  /** Sync when the app regains focus. */
  syncOnFocus: boolean;
  /** Sync shortly after startup. */
  syncOnStartup: boolean;
  /**
   * Glob-ish patterns to never sync. Matched against the vault-relative path.
   * A trailing "/" matches a whole directory.
   */
  excludePatterns: string[];
  /**
   * Per-file sync state as of the last successful sync, keyed by path.
   * This is what makes three-way comparison possible: without it, the plugin
   * cannot tell "changed locally" from "new on the server".
   */
  fileState: Record<string, FileState>;
}

export interface FileState {
  /** Content hash of the file as of the last successful sync. */
  hash: string;
  /** Server rev as of the last successful sync. */
  rev: string;
}

export const DEFAULT_SETTINGS: S3SyncSettings = {
  apiUrl: '',
  apiToken: '',
  vaultId: 'default',
  boundVaultId: '',
  deviceName: '',
  autoSync: true,
  syncIntervalMinutes: 5,
  syncOnFocus: true,
  syncOnStartup: true,
  excludePatterns: [
    // The plugin's own settings hold the API token. Syncing them would push
    // the token into the vault and onto every device, which is exactly what
    // the backend design is meant to avoid.
    '.obsidian/plugins/obsidian-s3-sync/',
    '.obsidian/workspace.json',
    '.obsidian/workspace-mobile.json',
    '.trash/',
    '.git/',
    '.DS_Store',
  ],
  fileState: {},
};

export class S3SyncSettingTab extends PluginSettingTab {
  plugin: S3SyncPlugin;

  constructor(app: App, plugin: S3SyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('API URL')
      .setDesc('The ApiUrl output from your CDK deploy.')
      .addText((text) =>
        text
          .setPlaceholder('https://abc123.execute-api.ap-south-1.amazonaws.com')
          .setValue(this.plugin.settings.apiUrl)
          .onChange(async (value) => {
            // Trailing slashes would produce "//file" when we build URLs.
            this.plugin.settings.apiUrl = value.trim().replace(/\/+$/, '');
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('API token')
      .setDesc('The bearer token you stored in SSM.')
      .addText((text) => {
        text
          .setPlaceholder('paste your token')
          .setValue(this.plugin.settings.apiToken)
          .onChange(async (value) => {
            this.plugin.settings.apiToken = value.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = 'password';
      });

    new Setting(containerEl)
      .setName('Vault ID')
      .setDesc(
        'Which vault in the bucket this syncs with. Every device holding these ' +
          'same notes must use the same value; a different value is a different, ' +
          'separate vault. Lowercase letters, digits, dashes and underscores.',
      )
      .addText((text) =>
        text
          .setPlaceholder('default')
          .setValue(this.plugin.settings.vaultId)
          .onChange(async (value) => {
            const next = value.trim();
            // Surface a bad id here rather than as a 400 on the next sync.
            if (next && !VAULT_ID_PATTERN.test(next)) {
              text.inputEl.addClass('s3-sync-invalid');
              return;
            }
            text.inputEl.removeClass('s3-sync-invalid');
            this.plugin.settings.vaultId = next;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Device name')
      .setDesc('Used to name conflict copies, so you can tell which device lost.')
      .addText((text) =>
        text
          .setPlaceholder('windows / ipad / phone')
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            this.plugin.settings.deviceName = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Test connection')
      .setDesc('Check that the URL and token work before syncing.')
      .addButton((btn) =>
        btn.setButtonText('Test').onClick(async () => {
          await this.plugin.testConnection();
        }),
      );

    containerEl.createEl('h3', { text: 'Sync triggers' });

    new Setting(containerEl)
      .setName('Sync automatically')
      .setDesc('Sync on a timer while Obsidian is open.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSync)
          .onChange(async (value) => {
            this.plugin.settings.autoSync = value;
            await this.plugin.saveSettings();
            this.plugin.restartSyncTimer();
          }),
      );

    new Setting(containerEl)
      .setName('Sync interval')
      .setDesc('Minutes between automatic syncs.')
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.syncIntervalMinutes))
          .onChange(async (value) => {
            const n = Number(value);
            if (Number.isFinite(n) && n >= 1) {
              this.plugin.settings.syncIntervalMinutes = n;
              await this.plugin.saveSettings();
              this.plugin.restartSyncTimer();
            }
          }),
      );

    new Setting(containerEl)
      .setName('Sync when app regains focus')
      .setDesc('Catches edits made on another device while this one was closed.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.syncOnFocus)
          .onChange(async (value) => {
            this.plugin.settings.syncOnFocus = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Sync on startup')
      .setDesc('Sync shortly after Obsidian opens.')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.syncOnStartup)
          .onChange(async (value) => {
            this.plugin.settings.syncOnStartup = value;
            await this.plugin.saveSettings();
          }),
      );

    containerEl.createEl('h3', { text: 'Exclusions' });

    new Setting(containerEl)
      .setName('Excluded paths')
      .setDesc(
        'One pattern per line. A trailing slash excludes a whole folder. ' +
          "This plugin's own folder is excluded by default because its settings hold your API token.",
      )
      .addTextArea((text) => {
        text
          .setValue(this.plugin.settings.excludePatterns.join('\n'))
          .onChange(async (value) => {
            this.plugin.settings.excludePatterns = value
              .split('\n')
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 8;
        text.inputEl.style.width = '100%';
      });

    containerEl.createEl('h3', { text: 'Maintenance' });

    new Setting(containerEl)
      .setName('Reset sync state')
      .setDesc(
        'Forget what was synced last time. The next sync re-compares everything ' +
          'and treats any difference as a conflict rather than guessing. ' +
          'Use this if sync state looks wrong, or to deliberately point this ' +
          'vault at a different Vault ID.',
      )
      .addButton((btn) =>
        btn
          .setButtonText('Reset')
          .setWarning()
          .onClick(async () => {
            this.plugin.settings.fileState = {};
            // Also release the vault binding: resetting state is exactly when
            // rebinding to a different vault is intended.
            this.plugin.settings.boundVaultId = '';
            await this.plugin.saveSettings();
            this.plugin.notifyUser('Sync state reset.');
          }),
      );
  }
}
