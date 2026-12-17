> **Fork notice:** this repository is a fork of [useplunk/plunk](https://github.com/useplunk/plunk).
> Every difference from upstream is documented in [FORK.md](FORK.md).

![card.png](https://www.useplunk.com/api/og?title=Open-Source%0AEmail%20Platform&description=%E2%82%AC0.001+per+email.+No+contact+limits.+Free+to+self-host.)

<h1 align="center">Plunk</h1>

<p align="center">
    The Open-Source Email Platform
</p>

<p align="center">
    <a href="https://github.com/useplunk/plunk/graphs/contributors"><img src="https://img.shields.io/github/contributors/useplunk/plunk" alt="Contributors"/></a>
    <a href="https://github.com/useplunk/plunk/actions"><img src="https://img.shields.io/github/actions/workflow/status/useplunk/plunk/docker-publish.yml" alt="Build Status"/></a>
    <a href="https://github.com/useplunk/plunk/blob/next/LICENSE"><img src="https://img.shields.io/github/license/useplunk/plunk" alt="License"/></a>
    <a href="https://github.com/useplunk/plunk/stargazers"><img src="https://img.shields.io/github/stars/useplunk/plunk" alt="Stars"/></a>
    <a href="https://github.com/useplunk/plunk/issues"><img src="https://img.shields.io/github/issues/useplunk/plunk" alt="Issues"/></a>
    <a href="https://github.com/useplunk/plunk/network/members"><img src="https://img.shields.io/github/forks/useplunk/plunk" alt="Forks"/></a>
    <a href="https://github.com/useplunk/plunk/pkgs/container/plunk"><img src="https://img.shields.io/badge/docker-available-blue?logo=docker" alt="Docker"/></a>
    <a href="https://github.com/sponsors/driaug"><img src="https://img.shields.io/badge/sponsor-❤-ff69b4" alt="Sponsor"/></a>
    <a href="https://docs.useplunk.com"><img src="https://img.shields.io/badge/docs-docs.useplunk.com-black" alt="Documentation"/></a>
    <a href="https://useplunk.com/discord"><img src="https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white" alt="Discord"/></a>
</p>

## Introduction

Transactional emails, marketing campaigns, and workflow automation — in one platform. Self-hostable, €0.001 per email, no contact limits.

An open-source, self-hosted alternative to tools [SendGrid](https://sendgrid.com/), [Resend](https://resend.com) or [Mailgun](https://www.mailgun.com/).

## Features

- **Transactional Emails**: Send emails straight from your API with template support and variable substitution
- **SMTP**: Use Plunk as an SMTP relay to send emails from any existing tool or framework
- **Campaigns**: Send newsletters and product updates to large audiences
- **Workflows**: Create advanced automations with triggers, delays, and conditional logic
- **Segments**: Organize contacts with dynamic filtering and target the right audience
- **Contact Management**: Manage contacts with custom fields and full activity history
- **Analytics**: Track opens, clicks, bounces, and engagement metrics in real-time
- **Custom Domains**: Verify and send from your own domains with DKIM/SPF support
- **Inbound Emails**: Receive and process incoming emails with custom routing rules

## Sponsors

Plunk is made possible by the support of our sponsors. If you self-host Plunk, consider supporting
via [GitHub Sponsors](https://github.com/sponsors/driaug).

## Self-hosting Plunk

Use the version in [docker-compose.yml](docker-compose.yml) and pin its digest from the
[release table](FORK.md#releases). By default the image runs migrations at startup. Before upgrading from 0.18,
read the [migration and rollback notes](FORK.md#rollback-notes). The old application requires a column
that upstream removes. Back up PostgreSQL and verify that the backup restores before you upgrade.

### Rolling HTTP deployments

Use `PLUNK_ROLLING=true` on both application containers only after you verify that their schemas, queue
jobs and recurring schedules are compatible. Set it directly on the image. The bundled Compose stack
uses fixed ports and container names and does not support overlapping deployments. This procedure
does not drain SMTP connections. Keep SMTP ports private.

1. Use the same external PostgreSQL and Redis for both containers. Allow capacity for both sets of
   connections and workers. A candidate can consume jobs before it receives HTTP traffic.
2. Check migration history first. Rolling startup runs `prisma migrate status` and exits on error.
   If migrations are pending, leave the current image running. Review and rehearse the migration and
   rollback separately. Never switch off the check to force a rollout.
3. Use port 80 inside the container network. Configure the proxy to check `GET /ready` every 2 seconds
   with a timeout of at most 3 seconds. Set the container stop timeout to at least 210 seconds.
   Wait for the new container to answer 200 and verify the public routes before retiring the old one.
4. Send SIGTERM to the old container. It returns 503 on `/ready` for 15 seconds while serving traffic,
   then gives nginx 60 seconds to finish requests and PM2 up to 120 seconds to drain the worker.
   Check for `[WORKER] All workers stopped` and verify queue progress on the replacement. If shutdown
   exceeded a limit, check delivery records before any retry. An interrupted send can have reached SES.

Run `node scripts/fork/test-rolling.mjs IMAGE` against the candidate digest before promotion.
It uses an internal Docker network, a disposable database and Redis, a slow HTTP request and a real
maintenance job. It does not test the external proxy or mail delivery.

## Working on this fork

Use Node.js 24.22.1 or later in the 24 series and the pnpm version in [package.json](package.json).
Run `corepack enable pnpm` with Node 24, then `pnpm install --frozen-lockfile`. Keep the lockfile in sync.
The API and BullMQ worker run as separate processes. The API accepts a send, PostgreSQL records the
email, Redis queues the job, and the worker submits it to SES. `/health` only tests the API.
Check the worker, queue and email statuses separately.

### Local setup

1. Start disposable PostgreSQL, Redis and MinIO with `pnpm services:up`. Check the ports in
   [the development Compose file](docker/docker-compose.dev.yml) first.
2. Copy the example environment file in each of `apps/api`, `apps/web`, `apps/landing`, `apps/wiki` and
   `packages/db` to `.env` in the same directory if absent. Tests read a separate root `.env` based on
   [the API example](apps/api/.env.example). Set both database URLs to local PostgreSQL. Use test credentials.
   Never point the suite at shared data. It truncates tables in worker databases and uses Redis database numbers.
3. Run `pnpm build --filter=@plunk/shared`, then `pnpm --filter @plunk/db migrate:prod` on the local database.
   Run `pnpm dev`, or start the API and worker with `pnpm --filter api dev:server` and `pnpm --filter api dev:worker`.
   Use `pnpm dev --filter=web` for the dashboard. Regenerate Prisma with `pnpm --filter @plunk/db db:generate`
   after schema changes.

### Implementation and verification

- Keep API contracts in `packages/types`, shared validators in `packages/shared`, Prisma in `packages/db`,
  shared components in `packages/ui` and platform mail in `packages/email`. Keep app components under
  `src/components`. Use strict TypeScript, type-only imports and an underscore for unused parameters.
  Group built-in, external, internal, parent and sibling imports in that order.
- Design for millions of contacts. Use indexed cursor queries, bounded batches and background jobs for
  bulk work. Avoid queries per row. Check JSON queries and GIN indexes with representative query plans.
  Cache expensive counts where stale values are safe. Aim for reads under 200 ms and writes under 500 ms.
- Keep environment settings consistent across [development](apps/api/.env.example),
  [self-hosting](.env.self-host.example), Compose and [the reference](apps/wiki/content/docs/self-hosting/environment-variables.mdx).
  Document scope and defaults once. Never commit secrets. Set public build variables separately from runtime settings.
- Run `pnpm lint`, `pnpm test:run`, `pnpm build`, `pnpm --filter wiki generate-docs` and
  `node scripts/fork/typecheck-changed-tests.mjs --working-tree`. If Prisma reports a missing relation,
  check the database URLs and migration status before changing data.
- Record every difference from upstream in [FORK.md](FORK.md) in the same PR. Keep fork settings generic.
  Follow its [schema policy](FORK.md#policy). Never edit upstream migrations or reformat the entire schema.
  Run `node scripts/fork/audit-divergence.mjs --working-tree`. Ask the operator before any destructive
  operation or a change that could widen access or a campaign audience.
- Use a merge commit for an [upstream sync](FORK.md#sync-with-upstream). Follow the
  [release procedure](FORK.md#releases) to verify and promote the same image digest.

## Community

- **Documentation**: [docs.useplunk.com](https://docs.useplunk.com)
- **Discord**: [useplunk.com/discord](https://useplunk.com/discord)

## Contributing

You are welcome to contribute to Plunk. You can find a guide on how to contribute in [CONTRIBUTING.md](CONTRIBUTING.md).

<a href="https://github.com/useplunk/plunk/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=useplunk/plunk" alt="Contributors" />
</a>

## License

AGPL-3.0 License - see [LICENSE](LICENSE) for details.
