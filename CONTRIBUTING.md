# Contributing to eowarden

eowarden is a Bitwarden-compatible password vault for EdgeOne Makers. Cloud
Functions serve the API, PostgreSQL stores vault records, and Blob stores
encrypted attachments and Send files.

Start with the [deployment guide](./README.md#deploy-on-edgeone-makers)
or [中文部署指南](./README_ZH.md#部署到-edgeone-makers). For suspected
vulnerabilities, follow the [security policy](./SECURITY.md) before sharing details.

## Before Opening an Issue

Search [eowarden issues](https://github.com/wxory/eowarden/issues) first.
For a new bug report, include the following details.

- The client or browser you used.
- The page, API route, or action that failed.
- The deployed commit and steps to reproduce using test data.
- Whether the problem started after an upgrade, a fresh deployment, or a domain change.
- The exact error message, with credentials, invitation codes and vault data removed.

## Pull Request Guidelines

Keep pull requests small enough to review. A good PR should explain:

- What changed and why.
- What user-facing behavior changed.
- Which related areas were checked.
- Which commands were run before submitting.

Avoid mixing unrelated refactors with feature or bug-fix work. If a cleanup is
needed before the real fix, mention that clearly in the PR.

## Areas That Need Extra Care

Some parts of the codebase are deliberately connected. When changing one of
these areas, check the related files before calling the work complete.

### Database Changes

The runtime D1 schema lives in `src/services/storage-schema.ts`, and the
initial D1 schema lives in `migrations/0001_init.sql`. Makers PostgreSQL uses
the generated migrations in `db/migrations`, which the platform applies
automatically on deployment. `migrations/makers.sql` holds the
PostgreSQL-specific objects and permissions.

If you add or change a table, column, or index:

- Update both schema files.
- Bump `STORAGE_SCHEMA_VERSION` in `src/services/storage.ts`.
- Check SQL compatibility in `src/makers/postgres.ts` and the permissions
  in `migrations/makers.sql`. Put PostgreSQL-specific objects and grants in
  `migrations/makers.sql`. Document any steps for existing databases.
- Run `npm run migrations:makers` and commit the regenerated files in
  `db/migrations`. Do not edit those files directly. Each generated file must
  stay within Makers' 10,000-character limit per SQL call; split the migration
  if the generator reports that the limit is exceeded.
- Decide whether the data should be included in instance backup.
- Give every table a primary key. KV mode (`src/makers/kv-database.ts`) builds its
  schema from `src/services/storage-schema.ts` and stores rows by primary key.
  Run `npm run test:kv-storage` and `npm run test:kv-makers`.

### Backup And Restore

Makers supports manual backup export. Full server restore and scheduled
backups are pending. Keep the export and import field lists explicit so
backups exclude transient data and runtime secrets.

When adding persistent data, check:

- `src/services/backup-archive.ts`
- `src/services/backup-import.ts`
- `webapp/src/lib/api/backup.ts`

Do not export runtime lock rows such as `backup.runner.lock.v1`. Do not import
retired sensitive fields such as `users.api_key`.

### Secrets And Provider Settings

Provider credentials must not be stored or exported as plain config JSON. Follow
the encrypted settings pattern in `src/services/backup-settings-crypto.ts`, or
document a replacement design before changing it.

### Bitwarden Client Compatibility

Official Bitwarden clients may send or expect fields that are not used directly
by the web vault. Cipher and sync changes should preserve unknown client fields
unless they are known-invalid or server-owned.

Check these files when changing vault item shape or sync behavior:

- `src/handlers/ciphers.ts`
- `src/handlers/sync.ts`
- `src/services/storage-cipher-repo.ts`

### Domain Rules

Equivalent-domain settings store both client/UI rule state and derived active
groups. Do not remove `equivalent_domains`, `custom_equivalent_domains`, or
`excluded_global_equivalent_domains` as duplicates without a migration and
compatibility plan.

### Accounts And Passwords

`users.master_password_hash` is for server-side login verification. It is not the
vault decryption key. Password changes, key material, `securityStamp`, and
refresh-token revocation must stay aligned.

Password hints are reminders, not recovery secrets. They must never contain the
master password, recovery codes, API keys, or anything that directly unlocks the
vault.

### Web Vault Styles

The web vault uses Tailwind CSS 4 through `@tailwindcss/vite`. Theme aliases,
dark-mode variants, and source paths are defined in `webapp/src/tailwind.css`,
which also imports `styles.css` so component `@apply` rules share the same theme.
Keep runtime light/dark design tokens in `webapp/src/styles/tokens.css`.
Tailwind 4's browser baseline is Safari 16.4+, Chrome 111+, and Firefox 128+.

### i18n

Locale files are complete standalone bundles. When adding or changing user-facing
text, keep every locale in sync and run the validation script.

For new locales, update:

- `webapp/src/lib/i18n.ts`
- `webapp/src/lib/i18n/locales/*`
- `scripts/i18n-utils.cjs`

## Recommended Checks

Use the Node.js version in [.node-version](./.node-version) and install
dependencies with `npm ci`. The Makers build produces both the web vault
and the Cloud Functions handler.

```sh
npx tsc -p tsconfig.json --noEmit
npm run build:makers
```

For database schema or Makers migration changes, also run the following check.
It verifies that `db/migrations` matches its sources and that each file fits the
Makers SQL size limit.

```sh
npm run test:makers-migrations
```

For web vault text or locale changes, also run the following checks.

```sh
npm run i18n:validate
npx tsc -p webapp/tsconfig.json --noEmit
```

For vault or sync changes, run `npm run test:vault-compatibility`.
For documentation-only changes, check the diff.

```sh
git diff --check
```
