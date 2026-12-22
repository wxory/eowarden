<p align="center">
  <img src="./eowarden.svg" width="440" alt="eowarden" />
</p>

<p align="center">
  A self-hosted, Bitwarden-compatible password vault for Tencent EdgeOne Makers
</p>
<p align="center">
  <a href="./README_ZH.md">简体中文</a> ·
  <a href="#deploy-on-edgeone-makers">Deployment</a> ·
  <a href="./LICENSE">LGPL-3.0</a>
</p>

**eowarden** brings [NodeWarden](https://github.com/shuaiplus/nodewarden) to EdgeOne Makers. Use the included web vault or connect a Bitwarden client to your own HTTPS domain. Cloud Functions handle the API, PostgreSQL or [KV](#use-makers-kv-instead-of-postgresql) stores vault records, and Blob stores encrypted files.

## Where your data lives

| Data | Storage |
| --- | --- |
| Accounts, encrypted vault items and folders | Makers PostgreSQL, or Makers KV with `NW_STORAGE=kv` |
| Encrypted text Sends, file metadata, access limits and expiry dates | PostgreSQL, `sends` table |
| Attachments and encrypted Send files | Project Blob store `nodewarden-files` |

The web vault encrypts Send text and files before upload. A file Send uses the Blob key `sends/<sendId>/<fileId>`. When moving to a new Makers project, migrate the Blob objects as well as the database.

This port supports manual backup export. Scheduled backups, full server restores and real-time push sync are still pending. Use manual sync to fetch changes on another device.

## Deploy on EdgeOne Makers

You need a Makers project with Cloud Functions, PostgreSQL and Blob access. Use a **dedicated database**. The [Makers migration](./db/migrations/0002_makers.sql) changes permissions on all tables in the `public` schema.

### 1. Connect the repository and Makers PostgreSQL

Fork this repository and connect the fork to your Makers project. Select `main` for production. [edgeone.json](./edgeone.json) sets the build command to `npm run build:makers`, the output directory to `dist`, and the PostgreSQL migration directory to `db/migrations`.

eowarden can use the PostgreSQL database managed by Makers. Cloud Functions access it through the HTTPS Data API. See the [official Makers PostgreSQL quick start](https://makers.edgeone.link/document/postgresql-quick-start).

1. In your Makers workspace, open **Storage → PostgreSQL**. If prompted, request access and wait for approval.
2. Select **Create database**, enter a name, choose a region and submit. The database alias is optional.
3. Open the database, go to **Project bindings → Bind project** and select your eowarden project in the same workspace. Change the **variable prefix** from `MY_PG` to `NW_PG` and confirm the binding.

In project settings, verify that Makers injected `NW_PG_URL` and `NW_PG_SECRET_KEY`. Add the following production variables. The next deployment applies them and runs the database migrations described in step 2.

| Variable | Value |
| --- | --- |
| `JWT_SECRET` | A random signing secret of at least 32 characters |
| `FIRST_ADMIN_INVITE_CODE` | A separate random invite code for the first administrator |
| `NW_DATABASE_SIGNING_KEY` | 32 random bytes encoded as 64 hexadecimal characters |
| `NODEWARDEN_PUBLIC_ORIGIN` | The public origin, such as `https://vault.example.com`, without a path or trailing slash |

Run `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` separately for each secret. Keep the values in the project settings and out of Git.

### 2. Initialize PostgreSQL

The first deployment initializes the schema. With the `NW_PG` binding in place, Makers runs the idempotent files in [db/migrations](./db/migrations) in order as the database owner:

1. [0001_schema.sql](./db/migrations/0001_schema.sql) creates the tables and indexes. It is the PostgreSQL-ready form of [0001_init.sql](./migrations/0001_init.sql).
2. [0002_makers.sql](./db/migrations/0002_makers.sql) adds the Makers-specific columns and tables, installs the signed `nw_execute` function, and sets its permissions.

Wait for the deployment to finish and check that both migrations were applied. Then replace `<NW_DATABASE_SIGNING_KEY>` below with the same 64 hex characters used in the production variable, and run the statement once in the database SQL editor. Do not commit the real key.

```sql
INSERT INTO public.nw_database_signing_key (singleton, key_value)
VALUES (TRUE, decode('<NW_DATABASE_SIGNING_KEY>', 'hex'))
ON CONFLICT (singleton) DO NOTHING;
```

This is the only manual database statement. If you prefer to initialize the database yourself, run the two files from `db/migrations` in order in the SQL editor before running the key statement.

### 3. Register and connect

After the deployment and key setup above, open `/api/config` on your public domain and check that `environment.vault` matches the origin in your browser. Register the first account with `FIRST_ADMIN_INVITE_CODE`. That account becomes the administrator.

In a Bitwarden client, select **Self-hosted** and enter the same origin as the server URL. If registration returns `Forbidden origin` after a domain change, update `NODEWARDEN_PUBLIC_ORIGIN` and redeploy.

## Use Makers KV instead of PostgreSQL

eowarden can keep vault records in Makers KV instead of PostgreSQL. Set `NW_STORAGE=kv` to choose KV. Without it, or with `NW_STORAGE=postgres`, eowarden uses PostgreSQL exactly as described above. Attachments and Send files stay in Blob in both modes.

Makers KV can only be read from Edge Functions, while the eowarden API runs in Cloud Functions. The Edge Function [edge-functions/eowarden-kv.js](./edge-functions/eowarden-kv.js) serves `/eowarden-kv` and reads and writes KV for the API. Every request to it is signed with `NW_KV_SECRET`. On each API request, the Cloud Function loads the tables it needs into an in-memory SQLite database, runs the same SQL as the other storage modes, and sends only the changed rows back to KV.

1. In your Makers workspace, open **Storage → KV**, request access if prompted, and create a namespace.
2. Bind the namespace to your eowarden project and set the **variable name** to `NW_KV`.
3. Add these production variables. You don't need the PostgreSQL binding, `NW_PG_*` or `NW_DATABASE_SIGNING_KEY` in KV mode.

| Variable | Value |
| --- | --- |
| `NW_STORAGE` | `kv` |
| `NW_KV_SECRET` | A random secret of at least 32 characters, shared by the Cloud Functions and the KV Edge Function |
| `JWT_SECRET` | A random signing secret of at least 32 characters |
| `FIRST_ADMIN_INVITE_CODE` | A separate random invite code for the first administrator |
| `NODEWARDEN_PUBLIC_ORIGIN` | The public origin, such as `https://vault.example.com`. The API calls `<origin>/eowarden-kv` |
| `NW_KV_BRIDGE_URL` | Optional. A full URL for the KV Edge Function if it is not served at `<origin>/eowarden-kv` |

4. Deploy, then register the first account as described in step 3 above.

Each table is stored as one KV value named `eowarden_t_<table>`. Keep these limits in mind:

- Makers KV is eventually consistent. Edge nodes other than the one that wrote a value can serve the old value for up to 60 seconds. KV mode suits a personal vault or a small group. Use PostgreSQL when many people share the vault or edit it at the same time.
- Writes are merged row by row. If two requests change the same row at nearly the same moment, the later write wins.
- A single table can hold up to 25 MB, the Makers KV value limit.
- Switching between PostgreSQL and KV doesn't move existing data. The new mode starts with an empty vault.

## Build locally

Use the Node.js version in [.node-version](./.node-version).

```sh
git clone https://github.com/wxory/eowarden.git
cd eowarden
npm ci
npm run build:makers
```

The build generates the web vault in `dist/` and the Cloud Functions handler in `build/makers-handler.mjs`.

## Credits and license

Based on [NodeWarden](https://github.com/shuaiplus/nodewarden) by shuaiplus and its contributors. Thanks to [Bitwarden](https://bitwarden.com/) for the clients and [Vaultwarden](https://github.com/dani-garcia/vaultwarden) for the server reference. eowarden is an independent community project licensed under [LGPL-3.0](./LICENSE).
