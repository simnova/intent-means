/**
 * Finds work that is already on main, or was already reviewed, for the same
 * files or under a similar title as a task.
 */
import { execFileSync } from 'node:child_process';

const RECENT_DAYS = 14;
const COMMITS_PER_FILE = 5;
const MAX_PULL_REQUESTS = 100;
const COMMON_WORDS = new Set(
  'a add against all an and are as at be before by can do fix for from has if in into is it its keep make no not of on only or reject so that the their them then this to use when with without'.split(
    ' ',
  ),
);

function words(text) {
  return new Set(
    String(text ?? '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 1 && !COMMON_WORDS.has(word)),
  );
}

/** True when two titles share at least three words, and half of the shorter title. */
export function similarTitles(left, right) {
  const a = words(left);
  const b = words(right);
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared >= 3 && shared * 2 >= Math.min(a.size, b.size);
}

/** The repository's files that a text names, by full path or by the end of it. */
export function namedFiles(text, repoFiles) {
  const names = new Set(
    (String(text ?? '').match(/[\w@./-]+\.[A-Za-z]\w*/g) ?? [])
      .map((name) => name.replace(/^\.?\//, ''))
      .filter((name) => name.length > 3),
  );
  return repoFiles.filter((file) => {
    const parts = file.split('/');
    return parts.some((_, index) => names.has(parts.slice(index).join('/')));
  });
}

/** Pick out what matters for one task. `files` are the files the task names. */
function matchPriorWork({ title, files, commits, pullRequests }) {
  const named = new Set(files);
  return {
    files,
    commits,
    pullRequests: pullRequests.filter(
      (pr) =>
        similarTitles(title, pr.title) || (pr.files ?? []).some((file) => named.has(file.path)),
    ),
  };
}

export function formatPriorWork({ commits, pullRequests }) {
  const short = (text) =>
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .slice(0, 160);
  return [
    ...commits.map((commit) => `- on main: ${short(commit)}`),
    ...pullRequests.map(
      (pr) => `- PR #${pr.number} (${pr.state.toLowerCase()}): ${short(pr.title)}`,
    ),
  ].join('\n');
}

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  }).trim();
}

/** Fetches main first. Throws when git or gh cannot answer, so a caller never mistakes that for "nothing found". */
export function findPriorWork({ repoRoot, title, description, exec = run }) {
  exec('git', ['fetch', '-q', 'origin', 'main'], repoRoot);
  const repoFiles = exec('git', ['ls-tree', '-r', '--name-only', 'origin/main'], repoRoot).split(
    '\n',
  );
  const files = namedFiles(`${title}\n${description ?? ''}`, repoFiles).slice(0, 20);
  const since = `--since=${RECENT_DAYS}.days`;
  const commits = files.flatMap((file) =>
    exec(
      'git',
      ['log', since, '-n', String(COMMITS_PER_FILE), '--format=%h %s', 'origin/main', '--', file],
      repoRoot,
    )
      .split('\n')
      .filter(Boolean),
  );
  const pullRequests = JSON.parse(
    exec(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'all',
        '--limit',
        String(MAX_PULL_REQUESTS),
        '--json',
        'number,title,state,files',
      ],
      repoRoot,
    ),
  );
  return matchPriorWork({ title, files, commits: [...new Set(commits)], pullRequests });
}
