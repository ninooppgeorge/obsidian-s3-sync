# S3 Sync for Obsidian

Sync your vault to your own S3 bucket, through your own AWS backend. No third
party ever holds your notes or your credentials.

Works on Windows, macOS, Linux, iOS and Android.

## How it works

Your devices never talk to S3 directly. They talk to a small Lambda you deploy
yourself ([obsidian-s3-sync-infra](https://github.com/ninooppgeorge/obsidian-s3-sync-infra)),
which is the only thing holding AWS credentials. Each device holds just a
bearer token for that API — so a lost phone costs you one revocable token, not
your AWS account.

Every sync compares three things per file: what is on disk now, what was on
disk at the last successful sync, and what the server has. Two are not enough:
without the last-sync record you cannot tell "I created this note" from
"another device deleted it", and deleted notes would resurrect forever.

## Conflicts

If a file changed in two places, the server's version keeps the original
filename and your version is saved next to it as
`note (conflict phone 2026-08-02 143000).md`.

The server's copy wins the real name because every other device already agrees
on it, which keeps the vault convergent. Nothing is discarded — your edit
becomes a normal note that syncs everywhere, so you can merge it by hand and
delete it.

This is enforced by a compare-and-swap on the backend, not by comparing
timestamps. Two devices saving the same note at the same instant cannot both
win; one succeeds and the other is told it lost.

## Install

Install on each device with [BRAT](https://github.com/TfTHacker/obsidian42-brat),
which handles GitHub-hosted plugins on desktop and mobile alike.

1. Install **BRAT** from Settings → Community plugins → Browse
2. In BRAT: *Add beta plugin* → `ninooppgeorge/obsidian-s3-sync`
3. Enable **S3 Sync** in Community plugins
4. Open its settings and fill in:
   - **API URL** — the `ApiUrl` from your `cdk deploy`
   - **API token** — the token you put in SSM
   - **Vault ID** — which vault in the bucket this syncs with; `default` is fine
     for your first one
   - **Device name** — `windows`, `ipad`, `phone`; used to label conflict copies
5. Hit **Test** to confirm it connects

Repeat on each device. Deploy the backend first — see the infra repo.

## Multiple vaults

One backend serves as many vaults as you like. Give each Obsidian vault a
different **Vault ID** and they stay completely separate — the server stores
each under its own key prefix and no request can reach across them. Nothing to
deploy for a second vault; just pick a new ID.

Every device holding the same notes must use the same ID. A different ID is a
different vault, not a different view of the same one.

The plugin records which ID it synced with and refuses to sync if you later
change it, because pointing an already-synced vault at a different one would
pull in that vault's notes and merge the two across every device. If you
genuinely want to rebind, use **Reset sync state** first.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Vault ID | `default` | Which vault in the bucket this syncs with |
| Sync automatically | on | Sync on a timer while Obsidian is open |
| Sync interval | 5 min | |
| Sync when app regains focus | on | Catches edits made elsewhere while closed; debounced to once a minute |
| Sync on startup | on | Runs a few seconds after launch |
| Excluded paths | see below | One pattern per line |

### Exclusions

Excluded by default:

```
.obsidian/plugins/obsidian-s3-sync/
.obsidian/workspace.json
.obsidian/workspace-mobile.json
.trash/
.git/
.DS_Store
```

**Leave the first line in place.** This plugin stores your API token in its own
`data.json`. Syncing that folder would push your token into the vault and out
to every device, defeating the point of having a backend at all.

Patterns are simple: a trailing `/` excludes a folder and everything under it,
`*` matches within one path segment, and a bare filename matches at any depth.

### Reset sync state

Forgets what was synced last time. The next sync re-compares everything and
treats any difference as a conflict rather than guessing — so you may get
conflict copies, but you will not lose anything. Use it if sync state looks
wrong.

## Status bar

`↓3 ↑1` means three pulled, one pushed. `−2` counts deletions propagated in
either direction. Conflicts and errors always raise a notice, even for
background syncs; a background sync that changed nothing stays quiet.

## Development

```bash
npm install
npm run dev     # watch build
npm run build   # typecheck + production bundle
```

To test against a real vault, symlink or copy `main.js`, `manifest.json` and
`styles.css` into `<vault>/.obsidian/plugins/obsidian-s3-sync/`.

The build deliberately excludes Node builtins and the tsconfig omits `@types/node`,
so an accidental `fs` or `crypto` import fails at build time rather than
breaking only on mobile.

### Releasing

```bash
npm version patch   # updates manifest.json and versions.json
git push --follow-tags
```

CI builds and attaches `main.js`, `manifest.json` and `styles.css` to the
release, which is what BRAT installs from.

## Not published to the community plugin store

This is a personal tool that holds an AWS token, and store review is aimed at
plugins for general use. BRAT gives you the same install and auto-update
experience without either of us signing up for that.

## License

MIT
