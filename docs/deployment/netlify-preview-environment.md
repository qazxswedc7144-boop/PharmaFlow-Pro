# Netlify isolated preview runtime

## Scope and safety

- Deploy Preview and Branch Deploy contexts only. The function rejects every other Netlify context.
- Preview database URLs are mandatory and are the only values copied into the application's existing `DATABASE_URL` and `DIRECT_URL` variables.
- The preview hostname must match `PREVIEW_DATABASE_HOST` and must not match `PRODUCTION_DATABASE_HOST`.
- Preview JWT and encryption secrets are separate from production secrets.
- No migration, seed, bootstrap, or database write is run by the build command or function bootstrap.
- The build command runs `npm run build:vercel` and then re-bundles `serverless.ts` with local/backend dependencies bundled while keeping `@prisma/client` and `pg` external for runtime packaging. `build:vercel` runs `prisma generate`; neither command runs Prisma migrations or seeds.
- Netlify Functions are request-scoped serverless executions. Persistent WebSocket upgrades, in-memory connection registries, heartbeats, and long-lived replication sessions are not supported by this adapter. Preview acceptance must cover HTTP REST endpoints and REST Sync only. Do not treat this as validation of WebSocket replication.

## Netlify UI environment variable names

Configure these in Netlify UI for **Deploy Previews** and **Branch Deploys** only:

- `PREVIEW_DATABASE_URL`
- `PREVIEW_DIRECT_URL`
- `PREVIEW_DATABASE_HOST`
- `PRODUCTION_DATABASE_HOST` (hostname only; not a connection string)
- `PREVIEW_JWT_SECRET`
- `PREVIEW_JWT_REFRESH_SECRET`
- `PREVIEW_ENCRYPTION_KEY`

Netlify supplies `CONTEXT` automatically. Do not add production credentials, generic `DATABASE_URL`, or generic `DIRECT_URL` in Netlify. The function maps the preview-only variables to the names Prisma and the existing server runtime expect, after validating context and host isolation.

Optional integrations may require their own preview-only credentials, such as Redis or third-party API keys. Do not reuse production values.

## Deployment separation still requiring dashboard configuration

- Netlify's production branch must not be `main`; keep production deploys disabled or point them at a non-production branch before enabling this site.
- Vercel's production branch remains `main`. Do not change Vercel production settings until Netlify Deploy Preview and REST API/REST Sync checks have passed. The repository PR intentionally does not alter `vercel.json` or Vercel project settings.
- No database migration or seed is authorized by this change. Schema provisioning requires a separate approval.
