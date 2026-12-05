# pgguard, as a GitHub Action

Reads the Postgres migrations a pull request changes and says which statements
will lock, rewrite or break a table that already has rows in it. The findings
come back as a pull request comment, as inline annotations, and as a run kept
on your pgguard account.

👉 **Test any `.sql` migration free in your browser (no signup):** [pgguard.vercel.app](https://pgguard.vercel.app)

- **Browser sandbox & 1 repository:** Free
- **Unlimited repositories & team scan history:** $29/mo at [pgguard.vercel.app](https://pgguard.vercel.app)

```yaml
name: pgguard
on: pull_request

jobs:
  migrations:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: pm679534-commits/pgguard-action@v1.0.0
        with:
          paths: db/migrate
          token: ${{ secrets.PGGUARD_TOKEN }}
```

The job fails when a finding reaches `fail-on`, which defaults to `high`.

## The token

Create an account at [pgguard.vercel.app](https://pgguard.vercel.app), connect
the repository, and create an ingest token on the Repositories page. Put it in
the repository as the secret `PGGUARD_TOKEN`. One repository is free.

## What is sent

The text of the migration files the pull request changes, the repository name,
the commit, the branch and the pull request number. Nothing else: no other
source file, no database connection, no credentials. The reading happens on
pgguard's servers, which is why this Action is a hundred lines of plumbing and
has no dependencies.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `token` | — | Ingest token. Required. |
| `paths` | `.` | Where to look. Ignored on a pull request unless `changed-files-only` is `false`. |
| `fail-on` | `high` | `low`, `medium`, `high`, `critical`, or `never` to always succeed. |
| `changed-files-only` | `true` | On a pull request, send only the migrations it touches. |
| `comment` | `true` | Keep one pull request comment up to date. |
| `annotate` | `true` | Inline annotations on the changed lines. |
| `disable` | — | Rule ids to skip, for example `PG005,PG014`. |
| `working-directory` | `.` | Read from a subdirectory of the repository. |
| `api-url` | `https://pgguard.vercel.app` | Change it only for a self-hosted pgguard. |
| `github-token` | `github.token` | Used to read the pull request files and post the comment. |

## Outputs

`passed`, `total`, `critical`, `high`, `files-scanned`, `run-url`.

## What it reads

Every `*.sql` file, and every `*.py` file inside a directory called
`migrations`, which is where Django keeps them. Prisma migrations are `.sql`
and are read as such.

The rules, what each one catches and how to rewrite it:
[pgguard.vercel.app/rules](https://pgguard.vercel.app/rules).
          
