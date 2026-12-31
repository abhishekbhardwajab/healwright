# Where the studio keeps its data

Tests, people, settings and run history live in one SQLite database, `DATA_DIR/healwright.db`. SQLite is built into Node.js, so there is no server to install or run.

## Upgrading from db.json

Earlier versions kept everything in `DATA_DIR/db.json`. The first start after the upgrade moves it over:

1. The database is built under another name and read back; every record is compared with the original.
2. Only then does it take its place. If anything goes wrong before that, the studio says so, stops, and `db.json` is untouched.
3. `db.json` is kept as `db.json.migrated`. Delete it once you are happy with everything.

It takes a few seconds at most for a normal studio (about 1.6 s for 5,000 studio runs and 5,000 history records).

**Node.js 22.16 or newer is needed.** On an older version the studio keeps using `db.json` and says so when it starts. A studio that already has a database does not start on an older version.

## Going back

`STORAGE=json` moves the data back to `db.json` on the next start, including everything saved since the upgrade. The database is kept as `healwright.db.migrated`. Do this before going back to an older healwright, which only knows `db.json`.

## What changed

Measured on 4 cores with 1,000 tests of 11 steps, encrypted. A save makes everyone wait for as long as it takes.

| Studio runs + history records | One save, db.json | One save, database | Start, db.json | Start, database |
|---|---|---|---|---|
| 5,000 + 5,000 | 213 ms | under 1 ms | 0.5 s | 0.4 s |
| 5,000 + 50,000 (the most kept by default) | 814 ms | under 1 ms | 1.2 s | 1.2 s |
| 50,000 + 50,000 (`STUDIO_RUNS_KEEP=all`) | 2,304 ms | under 1 ms | 3.0 s | 1.1 s |

The 512 MB limit of `db.json` is gone. Studio runs, the bulk of the data, are read from the database when someone opens them; everything else is also kept in memory, so lists and the dashboard are as fast as before.

## Encryption

With encryption on (the default), every record is sealed with AES-256-GCM and bound to its place, so a record cannot be changed or swapped with another unnoticed. The names records are filed under are replaced by keyed hashes. What can be seen without the key: how many records of each kind there are and how large they are, and the random id and start time of each studio run.

Changing `DATA_KEY` (with the old one in `DATA_KEY_PREVIOUS`) or turning encryption on rewrites the whole database on the next start.

## Good to know

- While the studio runs there are two more files, `healwright.db-wal` and `healwright.db-shm`. They belong to the database: **do not copy `healwright.db` by hand while the studio runs**, use `npx healwright backup create` ([BACKUPS.md](BACKUPS.md)).
- Keep `DATA_DIR` on a local disk. SQLite does not work reliably on network folders.
- Run one studio per data folder.
- `healwright run --data-dir` only reads the database, also while the studio is running.

## For developers

`MemoryStore` (`src/store/Store.ts`) holds the data and all queries. `SqliteStore` and `JsonFileStore` decide how it reaches the disk; `openStore` (`src/store/open.ts`) picks one and moves data between them. Every change goes through `put()`, `drop()` or `changed()`, and the compiler refuses to write to a collection directly. An object you read from the store and change must be saved again, or the change is gone after a restart.

One database holds one tenant. The tenant is sealed into every record, so a hosted deployment can give each tenant its own file and key. Several servers sharing one database is what [schema.sql](schema.sql) (PostgreSQL) is for; that adapter is not built.
