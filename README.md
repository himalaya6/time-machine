# ⏳ Supabase Time Machine

**Git blame for your database.** Every insert, update and delete on a Supabase table shows up live, with who made it and what the row was before. When an AI agent wrecks your data, one click puts it back, photos included.

**Live demo:** https://supabase-time-machine.netlify.app. Open it, type a name, change something, and watch yourself appear in the change log.

**Join:** pick a name, no sign-up.

![Join screen](screenshot-join.png)

**Board:** to-dos over time (drag back to any moment), shared to-dos, and a live log of every change.

![Board with timeline and change log](screenshot.png)

Built at Supabase Builder Day, Toronto, 10 December 2026.

## Try the demo
1. Add a few to-dos (attach a photo to one) and check one off.
2. Click **Let the AI agent tidy up**. The "agent" deletes finished items (and their photos) and rewrites every title.
3. Click **Undo**. Rows and photos come back exactly as they were.
4. Drag the white line on the **to-dos over time** chart to any time and date. It tells you how many to-dos would change, and **Go back to this moment** takes the board back there.

## How it works (all Supabase)
| Piece | Supabase feature |
|---|---|
| Change log | A Postgres `AFTER INSERT/UPDATE/DELETE` trigger writes a `history` row: op, old row, new row, changed columns, who |
| Live updates | Realtime `postgres_changes` on `todos` and `history` |
| Safe history | RLS: anyone signed in can read history, **nobody** can write or edit it (only the security-definer trigger) |
| Undo / Rewind | `undo_after(cutoff)` SQL function: restores every row changed after a history id (ids, not client clocks) |
| Photo restore | **Storage Object Versioning** (public alpha): a delete leaves a delete marker; removing the marker restores the file |
| Retention | `pg_cron` expires history older than 30 days; bucket lifecycle expires old file versions |
| Sign-in | Anonymous sign-ins: type a name and you're in |

Details: no-op updates aren't recorded, `updated_at` is ignored, and deleting a user (erasure) cascades cleanly.

## Run it yourself
1. New Supabase project → run [`supabase/time_machine.sql`](supabase/time_machine.sql) in the SQL Editor.
2. Auth → allow anonymous sign-ins. Storage → private bucket `notes-files`, image/*, 5 MB, versioning on.
3. Put your Project URL + **publishable** key in `web/config.js`, then serve `web/` from any static host.

Only the publishable key is in this repo. Row-level security protects the data.
