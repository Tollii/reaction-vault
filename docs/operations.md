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

Failures show up in the Cloudflare dashboard under the Worker's Logs, or live with `npx wrangler tail`.

Indexing is a queue in the `reactions` table: `status = 'indexing'` with `index_started_at = 0` means queued. A run that has not finished after 5 minutes is retried, up to 3 attempts, and then marked `failed`. Settings → "Index unindexed items" queues failed ones again.

## Backups

The `reaction-vault-backup` bucket holds:

- `db/YYYY-MM-DD.sql`: users, settings, reactions and pending purges. A bucket lifecycle rule deletes dumps after 30 days. Sessions are left out, so everyone signs in again after a full restore. Embeddings are left out and rebuilt by the indexing queue.
- Media, under the same keys as in `reaction-vault-media`.

### Restore

For a recent mistake, D1 Time Travel is simplest: `npx wrangler d1 time-travel restore reaction-vault-db --timestamp=<ISO time>`.

To restore from a dump:

```sh
npx wrangler r2 object get reaction-vault-backup/db/<date>.sql --file dump.sql --remote
npx wrangler d1 execute reaction-vault-db --remote --file dump.sql
```

Existing rows are left alone, so this only brings back missing data. For a new database, apply the migrations first.

To restore media, copy the missing keys back from the backup bucket, for example with `rclone copy`.
