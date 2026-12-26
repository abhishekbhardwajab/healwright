# Backups

The studio keeps tests, people, settings and run history in one file, `DATA_DIR/db.json`. It backs that file up **once a day**, and at start if the newest backup is over a day old. The newest 14 are kept in `DATA_DIR/backups`. There is nothing to turn on.

## What is in a backup

| Included | Left out |
|---|---|
| `db.json`, encrypted if the original is | Screenshots and videos of runs (`artifacts`, `grid`, `script-runs`) |
| Approved baselines of visual checks (`snapshots`) | **The encryption key** (`.data-key`) |
| Files used by upload steps (`uploads`) | |
| Uploaded script suites (`suites`) | |

Files that did not change since the last backup are linked to it instead of copied, so they take no extra space.

## Go back to a backup

```bash
npx healwright backup list
npx healwright backup restore latest        # or an id from the list
```

Then restart the studio. The command checks that the backup is whole and that your key opens it; the data is swapped the next time the studio starts, before anything is loaded. That makes it safe to run while the studio is up. The data being replaced is backed up first, so a restore can be undone the same way. `npx healwright backup cancel` forgets a restore that has not happened yet.

Baselines, uploads and suites added after the backup stay on disk; those in the backup are put back as they were.

With Docker:

```bash
docker compose exec studio npx healwright backup restore latest
docker compose restart studio
```

`npx healwright backup create` makes an extra backup now, for example before an upgrade.

## Keep them somewhere else

Backups inside the data folder help after a mistake or a damaged file, not after losing the disk. For that:

1. Set `BACKUP_DIR` to a folder on another disk or a synced folder.
2. Keep the encryption key somewhere safe: set `DATA_KEY` yourself, or save a copy of `DATA_DIR/.data-key`. **Without the key, an encrypted backup cannot be opened by anyone.** It is left out on purpose, so whoever gets hold of a backup cannot read the database.

`snapshots`, `uploads` and `suites` are not encrypted, in the data folder or in backups.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `BACKUPS` | on | `off` turns automatic backups off |
| `BACKUP_DIR` | `DATA_DIR/backups` | Where backups go |
| `BACKUP_EVERY_HOURS` | `24` | How old the newest backup may get before a new one is made |
| `BACKUP_KEEP` | `14` | How many to keep |

A backup that fails (a full disk, a missing folder) is written to the studio's log and tried again ten minutes later. Older backups are only dropped after a new one worked.

A hosted deployment that keeps its data in a database backs it up with that database's own tools.
