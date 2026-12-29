# Operations

## Deploy

```sh
npm run check && npm test
npm run build        # commit the rebuilt WASM; CI fails when it is stale
npm run db:migrate   # only when migrations/ changed, before deploying
npm run deploy
```

Roll back the Worker with `npx wrangler rollback`. Migrations are not rolled back, so keep them compatible with the previous Worker.

## Scheduled jobs

| Cron | Jobs |
| --- | --- |
| Every 2 minutes | Finish queued or interrupted indexing, copy new media to the backup bucket, resume interrupted purges |
| Daily, 03:17 UTC | Dump the database, purge trash older than 30 days, drop backups of media purged over 30 days ago, delete expired sessions |

Failures show up as traces with `outcome = error` in the Cloudflare dashboard, under the Worker's Observability tab. See [observability.md](observability.md).

Indexing is a queue in the `reactions` table: `status = 'indexing'` with `index_started_at = 0` means queued. A run that has not finished after 5 minutes is retried, up to 3 attempts, and then marked `failed`. Settings → "Index unindexed items" queues failed ones again.

## Image conversion

The `IMAGES` binding makes a still for GIFs that arrive without one (iPhone Shortcut, links), because the vision models cannot read animated GIF files. The free allowance is 5,000 unique transformations a month. If a conversion fails, the original is saved as it is. HEIC photos are refused: this is a reaction library, not photo storage.

## Backups

The `reaction-vault-backup` bucket holds:

- `db/YYYY-MM-DD.sql`: users, settings, reactions and pending purges. A bucket lifecycle rule deletes dumps after 30 days. Sessions are left out, so everyone signs in again after a full restore. Embeddings are left out and rebuilt by the indexing queue.
- Media, under the same keys as in `reaction-vault-media`.

### Export

`npm run export` downloads every reaction to `export/<date>/`: the original files in `media/`, and notes, captions and tags in `reactions.json`. Run it again to continue after a dropped connection. If the vault has several accounts, name yours: `npm run export -- you@example.com`.

### Restore

For a recent mistake, D1 Time Travel is simplest: `npx wrangler d1 time-travel restore reaction-vault-db --timestamp=<ISO time>`.

To restore from a dump:

```sh
npx wrangler r2 object get reaction-vault-backup/db/<date>.sql --file dump.sql --remote
npx wrangler d1 execute reaction-vault-db --remote --file dump.sql
```

Existing rows are left alone, so this only brings back missing data. For a new database, apply the migrations first.

To restore media, copy the missing keys back from the backup bucket, for example with `rclone copy`.
