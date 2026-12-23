# Local Link on MongoDB Atlas

MongoDB is the permanent store when `MONGODB_URI` is set. Without it, the app behaves exactly as before.

## Switch over

1. **Create the database.** In Vercel, open the `local-link-3d` project → Storage → MongoDB Atlas, choose **Mumbai (ap-south-1)** and connect it to **Production only**. This should add `MONGODB_URI` for you.
   If you create the cluster at mongodb.com instead: add a database user, allow access from `0.0.0.0/0` (Vercel has no fixed address), copy the connection string, and add it in Vercel → Settings → Environment Variables as `MONGODB_URI` (Production, Sensitive).
2. **Keep** `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in Vercel. The copy reads from them.
3. **Unblock Turso reads** (upgrade the plan, or wait for the monthly quota to reset).
4. **Merge and let Vercel deploy.** If `MONGODB_URI` was added after the last deploy, redeploy.
5. **Open `https://www.locallink.shop/api/health`.** The copy starts by itself on the first request.
   - `"migration": {"state": "waiting"}`: Turso is still blocked or a copy is running. It retries by itself.
   - `"migration": {"state": "done"}`: every row was compared with Turso; the row count of each table is listed.

Until the copy is verified the site is **view-only**: visitors can browse the original shops kept in the code (in memory only), with a notice, while sign-in, orders, registration and admin are paused. Nothing is saved in that time, so nothing can be lost or mixed up. The app asks Turso again every two minutes and switches to the real data by itself.

## Start without Turso

Set `ADMIN_PASSWORD` (12 characters or more, Production, Sensitive) in Vercel and redeploy. On the first request the app opens fully on MongoDB with:

- the original catalogue from the code, without owners (an admin can link one),
- one account: the administrator, `admin@locallink.app` (or `ADMIN_EMAIL`) with `ADMIN_PASSWORD`. To change the password, change the setting and redeploy,
- no demo logins, orders, chats or leads.

Turso is not contacted, and the automatic copy above no longer runs. **Do not delete the Turso database:** earlier registrations, logins and orders exist only there. New records get ids from 1,000,001 up, so the old rows can be added later under their own ids. That needs a separate import, which must also decide what to do when a phone number exists in both.

`/api/health` shows `"migration": {"state": "fresh"}`. Without `ADMIN_PASSWORD`, nothing in this section applies.

## What is guaranteed

This section is about the copy from Turso.

- Turso is only read, never changed. Keep it as a backup.
- Ids, passwords/PINs, dates, orders, chats and photos keep their values. Existing logins and links keep working.
- The app opens only if every row in MongoDB equals its row in Turso. One difference stops the switch.
- The copy runs once. Later changes in Turso are ignored.
- Demo data is never added.
- "Saved" is shown only after MongoDB has confirmed the write.

## How it works

`src/store.js` keeps an in-memory SQL copy in each server instance, so the existing queries run unchanged. Each request first pulls changes made by other instances; each write takes a database-wide lock and is saved to MongoDB in one transaction before the reply. Photos are in `_photos` and served from `/api/photo/<id>`.

One collection per table (`users`, `businesses`, `orders`, …), `_id` = the row's id. Do not edit these collections by hand in Atlas: running servers would not notice. Use the admin panel.

Limits: writes run one at a time, and each new instance loads all rows (not photos) at start. That suits thousands of shops; well beyond that, move the busiest screens to direct MongoDB queries.

## Going back

Before the copy is done: remove `MONGODB_URI` and redeploy. After it is done, Turso no longer receives new data, so going back would lose everything saved since.

## Test

    TEST_MONGODB_URI="mongodb://127.0.0.1:27017/?directConnection=true" node tests/mongo-store.test.mjs

Needs a throwaway replica set. It refuses to run against Atlas.
