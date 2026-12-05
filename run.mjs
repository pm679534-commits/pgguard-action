/**
 * pgguard, as a GitHub Action.
 *
 * This file is the whole Action. It collects the migration files a pull
 * request touches, posts them to pgguard, and writes back what comes
 * returned: inline annotations, a pull request comment, a job summary and
 * the outputs. It holds no rules and makes no judgement of its own -- the
 * reading happens at https://pgguard.vercel.app, against your account.
 *
 * Zero dependencies: the runtime's own fetch and nothing else.
 */
import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ inputs */

/** An action input. GitHub keeps the hyphen: fail-on is INPUT_FAIL-ON. */
function input(name, fallback = '') {
  const key = `INPUT_${name.toUpperCase()}`;
  const raw = process.env[key] ?? process.env[key.replace(/-/g, '_')] ?? '';
  const value = raw.trim();
  return value === '' ? fallback : value;
}

function flag(name, fallback) {
  const raw = input(name);
  if (raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function fatal(message) {
  process.stdout.write(`::error title=pgguard::${message.replace(/\n/g, '%0A')}\n`);
  process.exit(2);
}

function notice(message) {
  process.stdout.write(`::notice title=pgguard::${message.replace(/\n/g, '%0A')}\n`);
}

function warn(message) {
  process.stdout.write(`::warning title=pgguard::${message.replace(/\n/g, ' ')}\n`);
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const line = `${name}=${String(value)}\n`;
  if (file) fs.appendFileSync(file, line, 'utf8');
  else process.stdout.write(`[output] ${line}`);
}

function appendSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${markdown}\n`, 'utf8');
}

/* ------------------------------------------------------- which files to send */

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', '.next']);

/**
 * Is this a migration pgguard reads? Any .sql file, and a .py file sitting in
 * a directory called migrations, which is where Django keeps them.
 */
function isMigration(file) {
  const posix = file.split(path.sep).join('/');
  if (posix.endsWith('.sql')) return true;
  if (!posix.endsWith('.py')) return false;
  const base = posix.slice(posix.lastIndexOf('/') + 1);
  if (base === '__init__.py') return false;
  const dir = posix.slice(0, posix.lastIndexOf('/'));
  return dir.slice(dir.lastIndexOf('/') + 1) === 'migrations';
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(full, out);
    } else if (e.isFile() && isMigration(full)) {
      out.push(full);
    }
  }
  return out;
}

/* --------------------------------------------------------------- github api */

const githubToken = input('github-token');
const apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com';
const repoSlug = process.env.GITHUB_REPOSITORY ?? '';

async function api(method, pathname, body) {
  const res = await fetch(`${apiBase}${pathname}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${githubToken}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'pgguard-action',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${method} ${pathname} -> ${res.status} ${res.statusText} ${text.slice(0, 300)}`);
  }
  return res.status === 204 ? null : res.json();
}

async function changedMigrationFiles(prNumber) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const files = await api('GET', `/repos/${repoSlug}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    for (const f of files) {
      if (f.status === 'removed') continue;
      if (isMigration(f.filename)) out.push(f.filename);
    }
    if (files.length < 100) break;
  }
  return out;
}

/** Create the comment, or update the one pgguard already left. */
async function upsertComment(prNumber, body) {
  const marker = '<!-- pgguard-report -->';
  for (let page = 1; page <= 10; page++) {
    const comments = await api(
      'GET',
      `/repos/${repoSlug}/issues/${prNumber}/comments?per_page=100&page=${page}`,
    );
    const mine = comments.find((c) => typeof c.body === 'string' && c.body.includes(marker));
    if (mine) {
      await api('PATCH', `/repos/${repoSlug}/issues/comments/${mine.id}`, { body });
      return { action: 'updated', url: mine.html_url };
    }
    if (comments.length < 100) break;
  }
  const created = await api('POST', `/repos/${repoSlug}/issues/${prNumber}/comments`, { body });
  return { action: 'created', url: created.html_url };
}

/* --------------------------------------------------------------------- main */

const token = input('token');
if (!token) {
  fatal(
    'This Action needs an ingest token. Create one on the Repositories page at ' +
      'https://pgguard.vercel.app, put it in the repository as the secret PGGUARD_TOKEN, ' +
      'and pass it as "token: ${{ secrets.PGGUARD_TOKEN }}".',
  );
}

const workingDirectory = input('working-directory', '.');
const cwd = path.resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), workingDirectory);
if (!fs.existsSync(cwd)) fatal(`working-directory does not exist: ${workingDirectory}`);

let event = null;
try {
  const file = process.env.GITHUB_EVENT_PATH;
  if (file && fs.existsSync(file)) event = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  event = null;
}
const prNumber = event?.pull_request?.number ?? null;

const changedOnly = flag('changed-files-only', true);
let absPaths = [];
let scope = '';

if (changedOnly && prNumber && githubToken) {
  let changed;
  try {
    changed = await changedMigrationFiles(prNumber);
  } catch (err) {
    fatal(`could not list the files in pull request #${prNumber}: ${err.message}`);
  }
  const workspace = process.env.GITHUB_WORKSPACE ?? cwd;
  absPaths = changed
    .map((p) => path.resolve(workspace, p))
    .filter((p) => fs.existsSync(p) && p.startsWith(cwd));
  scope = `${absPaths.length} migration file(s) changed in #${prNumber}`;
} else {
  const inputs = input('paths', '.').split(/\s+/).filter(Boolean);
  for (const p of inputs) {
    const full = path.resolve(cwd, p);
    if (!fs.existsSync(full)) continue;
    if (fs.statSync(full).isDirectory()) walk(full, absPaths);
    else if (isMigration(full)) absPaths.push(full);
  }
  scope = `${absPaths.length} migration file(s) under ${inputs.join(' ')}`;
}

absPaths = [...new Set(absPaths)].sort();

if (absPaths.length === 0) {
  notice(
    changedOnly && prNumber
      ? 'No migration files changed in this pull request, so there was nothing to check.'
      : 'No migration files found. pgguard reads *.sql, and *.py inside a "migrations" directory.',
  );
  for (const [k, v] of [
    ['passed', 'true'],
    ['total', 0],
    ['critical', 0],
    ['high', 0],
    ['files-scanned', 0],
    ['run-url', ''],
  ]) {
    setOutput(k, v);
  }
  appendSummary('### pgguard\n\nNo migration files to check.');
  process.exit(0);
}

const root = process.env.GITHUB_WORKSPACE ?? cwd;
const files = absPaths.map((p) => ({
  path: path.relative(root, p).split(path.sep).join('/'),
  source: fs.readFileSync(p, 'utf8'),
}));

const base = input('api-url', 'https://pgguard.vercel.app').replace(/\/$/, '');
const payload = {
  repository: repoSlug,
  commit_sha: event?.pull_request?.head?.sha ?? process.env.GITHUB_SHA ?? 'unknown',
  branch:
    event?.pull_request?.head?.ref ?? (process.env.GITHUB_REF ?? '').replace(/^refs\/heads\//, ''),
  pull_request: prNumber,
  actor: process.env.GITHUB_ACTOR ?? null,
  default_branch: event?.repository?.default_branch ?? 'main',
  fail_on: input('fail-on', 'high'),
  disable: input('disable')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  files,
};

let result;
try {
  const res = await fetch(`${base}/api/action`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'user-agent': 'pgguard-action',
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 400);
    try {
      message = JSON.parse(text).message ?? message;
    } catch {}
    fatal(`${base} refused the scan (${res.status}): ${message}`);
  }
  result = JSON.parse(text);
} catch (err) {
  fatal(`could not reach ${base}: ${err.message}`);
}

if (flag('annotate', true) && result.annotations) {
  process.stdout.write(`${result.annotations}\n`);
}

appendSummary(result.markdown ?? '');

const runUrl = result.scan_run_id ? `${base}/runs/${result.scan_run_id}` : '';

if (flag('comment', true) && prNumber && githubToken) {
  try {
    const comment = await upsertComment(prNumber, result.markdown);
    notice(`pgguard ${comment.action} its comment on #${prNumber}: ${comment.url}`);
  } catch (err) {
    warn(
      `Could not post the pull request comment (${err.message}). ` +
        'Grant the job "permissions: pull-requests: write".',
    );
  }
}

const s = result.summary ?? { total: 0, critical: 0, high: 0, medium: 0, low: 0, filesScanned: 0 };
setOutput('passed', String(result.passed));
setOutput('total', s.total);
setOutput('critical', s.critical);
setOutput('high', s.high);
setOutput('files-scanned', s.filesScanned);
setOutput('run-url', runUrl);

process.stdout.write(
  `pgguard: ${scope}; ${s.total} finding(s) ` +
    `(${s.critical} critical, ${s.high} high, ${s.medium} medium, ${s.low} low); ` +
    `${result.passed ? 'pass' : 'FAIL'} at threshold ${result.fail_on}` +
    `${runUrl ? `; kept at ${runUrl}` : ''}\n`,
);

/* Node pools the connection it just used, and calling process.exit() while
   that socket is still open trips a libuv assertion on Windows runners: the
   job then reports exit 127 instead of the verdict. Closing the dispatcher
   lets the process end by itself, with the exit code set. */
try {
  await globalThis[Symbol.for('undici.globalDispatcher.1')]?.close();
} catch {
  /* an older Node, or a dispatcher that is already closed */
}

process.exitCode = result.passed ? 0 : 1;
