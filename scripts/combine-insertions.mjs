#!/usr/bin/env node
/**
 * Opt-in CLI for combining independent insertions left by parallel branches.
 *
 * Resolve mode (default) runs inside a conflicted merge (MERGE_HEAD) or a
 * conflicted squash merge (SQUASH_MSG with unmerged paths) and rewrites only
 * conflicted files whose diff3 sections are independent insertions.
 * Replay mode performs an in-memory merge-tree and reports the same
 * resolution without touching the checked-out branch, index, or refs.
 * Unresolved sections always keep their conflict markers.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MAX_BUFFER = 64 * 1024 * 1024;
const ORDERS = new Set(['auto', 'ours-first', 'theirs-first']);

const USAGE = `Usage:
  node scripts/combine-insertions.mjs [--dry-run] [--order auto|ours-first|theirs-first] [--json] [--repo path]
  node scripts/combine-insertions.mjs --replay <ours-commit> <theirs-commit> [--repo path] [--order auto|ours-first|theirs-first] [--json] [--dry-run] [--out dir]

Options:
  --dry-run          Report only; change nothing.
  --order <order>    ours-first, theirs-first, or auto (default: auto).
  --json             Print the JSON summary (JSON is always printed).
  --repo <path>      Repository to operate on (default: current directory).
  --out <dir>        Replay only: write resolved contents under dir.
  -h, --help         Show this help.

Resolve refuses to overwrite a conflicted file whose working copy no longer
matches its index stages (manual edits are never silently destroyed), and
writes never follow symlinked paths outside the repo or --out directory.

Exit codes: 0 = no sections remain, 1 = some sections remain, 2 = usage error.`;

class UsageError extends Error {}

async function loadKernelFromSource() {
  // The TypeScript source imports sibling modules with `.js` specifiers
  // (for example `./merge-insertions-go.js`), which only exist as `.ts`
  // files before a build. Map a missing relative `.js` specifier to its
  // `.ts` counterpart so Node's type stripping can load the source tree.
  try {
    const { registerHooks } = await import('node:module');
    if (typeof registerHooks === 'function') {
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (
            (specifier.startsWith('./') || specifier.startsWith('../')) &&
            specifier.endsWith('.js')
          ) {
            try {
              return nextResolve(specifier, context);
            } catch (error) {
              if (error?.code !== 'ERR_MODULE_NOT_FOUND') {
                throw error;
              }
            }
            return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
          }
          return nextResolve(specifier, context);
        },
      });
    }
  } catch {
    // registerHooks is unavailable on older Node; the plain import below
    // still works for import-free sources.
  }
  return import(new URL('../packages/kernel/src/merge-insertions.ts', import.meta.url).href);
}

async function loadKernel() {
  try {
    const kernel = await import('@intentmeans/kernel');
    if (typeof kernel.combineDiff3Insertions === 'function') {
      return kernel;
    }
  } catch {
    return loadKernelFromSource();
  }
  return loadKernelFromSource();
}

function parseArgs(rawArgv) {
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  const options = {
    dryRun: false,
    order: 'auto',
    json: false,
    repo: process.cwd(),
    replay: null,
    out: null,
    help: false,
  };
  const positionals = [];

  const valueAfter = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';

    if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--order') {
      const value = valueAfter(index, '--order');
      index += 1;
      if (!ORDERS.has(value)) {
        throw new UsageError(`Invalid --order value: ${value}`);
      }
      options.order = value;
    } else if (arg.startsWith('--order=')) {
      const value = arg.slice('--order='.length);
      if (!ORDERS.has(value)) {
        throw new UsageError(`Invalid --order value: ${value}`);
      }
      options.order = value;
    } else if (arg === '--repo') {
      options.repo = valueAfter(index, '--repo');
      index += 1;
    } else if (arg.startsWith('--repo=')) {
      options.repo = arg.slice('--repo='.length);
    } else if (arg === '--out') {
      options.out = valueAfter(index, '--out');
      index += 1;
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    } else if (arg === '--replay') {
      const ours = valueAfter(index, '--replay');
      const theirs = argv[index + 2];
      if (theirs === undefined || theirs.startsWith('--')) {
        throw new UsageError('--replay requires <ours-commit> <theirs-commit>');
      }
      options.replay = [ours, theirs];
      index += 2;
    } else if (arg.startsWith('--replay=')) {
      const ours = arg.slice('--replay='.length);
      const theirs = argv[index + 1];
      if (ours === '' || theirs === undefined || theirs.startsWith('--')) {
        throw new UsageError('--replay requires <ours-commit> <theirs-commit>');
      }
      options.replay = [ours, theirs];
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new UsageError(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length > 0) {
    throw new UsageError(`Unexpected argument(s): ${positionals.join(' ')}`);
  }
  if (options.repo === '') {
    throw new UsageError('Missing value for --repo');
  }
  if (options.out !== null && options.replay === null) {
    throw new UsageError('--out is only valid with --replay');
  }
  if (options.out !== null && options.out.length === 0) {
    throw new UsageError('Missing value for --out');
  }

  options.repo = path.resolve(options.repo);
  if (options.out !== null) {
    options.out = path.resolve(options.out);
  }
  return options;
}

// Standalone runs inherit the caller's environment; a stray GIT_DIR /
// GIT_INDEX_FILE / GIT_CONFIG_* must never redirect stage reads or `git add`
// to a foreign repository/index while writes land in `--repo`.
const STRIPPED_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
]);

// Resolve git by absolute path so a caller-supplied PATH cannot shadow it.
// The child environment deliberately keeps the caller's PATH for git's own
// subprocesses (hooks may legitimately invoke node/pnpm through it).
const GIT_BIN =
  ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git', '/bin/git'].find((candidate) =>
    existsSync(candidate),
  ) ?? '/usr/bin/git';

function buildStrippedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV_KEYS.has(key) || key.startsWith('GIT_CONFIG_')) {
      delete env[key];
    }
  }
  return env;
}

const childEnv = buildStrippedEnv();

function gitBuffer(repo, args) {
  return spawnSync(GIT_BIN, ['-C', repo, ...args], { maxBuffer: MAX_BUFFER, env: childEnv });
}

function gitText(repo, args) {
  const result = spawnSync(GIT_BIN, ['-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    env: childEnv,
  });
  return result;
}

function requireGitText(repo, args, description) {
  const result = gitText(repo, args);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim() || (result.stdout ?? '').trim();
    throw new UsageError(`${description} failed${detail === '' ? '' : `: ${detail}`}`);
  }
  return result.stdout ?? '';
}

function bufferToLines(buffer) {
  if (!buffer || buffer.length === 0) {
    return [];
  }
  return buffer
    .toString('utf8')
    .split('\0')
    .filter((part) => part !== '');
}

function isBinary(buffer) {
  return Boolean(buffer) && buffer.includes(0);
}

// Style-independent projections of a conflicted text: `oursView` is the
// outside-conflict lines plus the ours-section lines, in file order,
// `theirsView` is the outside lines plus the theirs-section lines, and
// `baseView` is the outside lines plus the base-section lines (marker
// lines are skipped in all three). Git writes the working file in its
// configured conflict style, which may move lines common to both sides
// outside the markers, while the script regenerates the text from the index
// stages with `git merge-file --diff3`, which keeps those lines inside both
// sections. Moving a common line across a marker leaves the ours/theirs
// views unchanged, whereas a manual edit outside the markers or in either
// side changes at least one view. `baseView` is only meaningful when the
// working file has a base section: a two-way working file has nowhere for
// base lines to appear, while a zealous diff3 working file moves common
// lines outside the markers and into `baseView`, so the caller retries
// those against a `--zdiff3` regeneration. Markers must match exactly for
// their state and one trailing `\r` is stripped first (so CRLF files
// compare equal to LF regenerations); any other line, including a broken
// marker, is ordinary content, and ending mid-conflict is invalid (null).
const OURS_MARKER = /^<{7}(?: .*)?$/;
const BASE_MARKER = /^\|{7}(?: .*)?$/;
const SEPARATOR_MARKER = /^={7}$/;
const THEIRS_MARKER = /^>{7}(?: .*)?$/;

function conflictViews(text) {
  const oursView = [];
  const theirsView = [];
  const baseView = [];
  let hasBase = false;
  let state = 'outside';
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (state === 'outside' && OURS_MARKER.test(line)) {
      state = 'ours';
      continue;
    }
    if (state === 'ours' && BASE_MARKER.test(line)) {
      state = 'base';
      hasBase = true;
      continue;
    }
    if ((state === 'ours' || state === 'base') && SEPARATOR_MARKER.test(line)) {
      state = 'theirs';
      continue;
    }
    if (state === 'theirs' && THEIRS_MARKER.test(line)) {
      state = 'outside';
      continue;
    }
    if (state === 'outside') {
      oursView.push(line);
      theirsView.push(line);
      baseView.push(line);
    } else if (state === 'ours') {
      oursView.push(line);
    } else if (state === 'base') {
      baseView.push(line);
    } else if (state === 'theirs') {
      theirsView.push(line);
    }
  }
  if (state !== 'outside') {
    return null;
  }
  return { oursView, theirsView, baseView, hasBase };
}

function sameConflictViews(left, right) {
  const leftViews = conflictViews(left);
  const rightViews = conflictViews(right);
  if (leftViews === null || rightViews === null) {
    return false;
  }
  if (JSON.stringify(leftViews.oursView) !== JSON.stringify(rightViews.oursView)) {
    return false;
  }
  if (JSON.stringify(leftViews.theirsView) !== JSON.stringify(rightViews.theirsView)) {
    return false;
  }
  if (
    leftViews.hasBase &&
    JSON.stringify(leftViews.baseView) !== JSON.stringify(rightViews.baseView)
  ) {
    return false;
  }
  return true;
}

function runMergeFile(tempDir, styleFlag) {
  return spawnSync(GIT_BIN, ['merge-file', '-p', styleFlag, 'ours', 'base', 'theirs'], {
    cwd: tempDir,
    maxBuffer: MAX_BUFFER,
    env: childEnv,
  });
}

function existingAncestorPath(targetPath) {
  let current = targetPath;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return current;
}

// Resolve a write destination contained in `rootDir`: symlinked directory
// components must not let writes escape the repo (resolve) or `--out`
// (replay), and a symlinked destination file is refused outright.
function resolveContainedWritePath(rootDir, destination) {
  mkdirSync(rootDir, { recursive: true });
  const realRoot = realpathSync(rootDir);
  const parent = path.dirname(destination);
  const realAncestor = realpathSync(existingAncestorPath(parent));
  if (realAncestor !== realRoot && !realAncestor.startsWith(`${realRoot}${path.sep}`)) {
    throw new UsageError(`Refusing to write outside the output directory: ${destination}`);
  }
  mkdirSync(parent, { recursive: true });
  const realParent = realpathSync(parent);
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) {
    throw new UsageError(`Refusing to write outside the output directory: ${destination}`);
  }
  let destStat = null;
  try {
    destStat = lstatSync(destination);
  } catch {
    destStat = null;
  }
  if (destStat?.isSymbolicLink()) {
    throw new UsageError(`Refusing to write through a symlinked file: ${destination}`);
  }
  return path.join(realParent, path.basename(destination));
}

function sectionSummaries(sections, reasonOverride) {
  return sections.map((section) => ({
    index: section.index,
    startLine: section.startLine,
    endLine: section.endLine,
    resolved: reasonOverride === undefined ? section.resolved : false,
    reason: reasonOverride === undefined ? section.reason : reasonOverride,
  }));
}

function summarizeFile(detail, sections) {
  detail.sections = sections;
  detail.sectionsTotal = sections.length;
  detail.sectionsResolved = sections.filter((section) => section.resolved).length;
  detail.sectionsLeft = detail.sectionsTotal - detail.sectionsResolved;
  return detail;
}

function emptyFileDetail(filePath) {
  return summarizeFile(
    {
      path: filePath,
      sectionsTotal: 0,
      sectionsResolved: 0,
      sectionsLeft: 0,
      sections: [],
    },
    [],
  );
}

function workingTreeSections(repo, filePath, kernel, reasonOverride) {
  const fullPath = path.join(repo, filePath);
  if (!existsSync(fullPath)) {
    return [];
  }
  const buffer = readFileSync(fullPath);
  if (isBinary(buffer)) {
    return [];
  }
  const text = buffer.toString('utf8');
  if (typeof kernel.parseDiff3Conflicts === 'function') {
    return sectionSummaries(kernel.parseDiff3Conflicts(text).sections, reasonOverride);
  }
  const count = (text.match(/^<{7}(?:\s.*)?$/gm) ?? []).length;
  return Array.from({ length: count }, (_, index) => ({
    index,
    startLine: 0,
    endLine: 0,
    resolved: false,
    reason: reasonOverride ?? 'missing-base',
  }));
}

function buildSummary(mode, options, files, extra = {}) {
  return {
    mode,
    dryRun: options.dryRun,
    order: options.order,
    ...extra,
    filesExamined: files.length,
    sectionsTotal: files.reduce((total, file) => total + file.sectionsTotal, 0),
    sectionsResolved: files.reduce((total, file) => total + file.sectionsResolved, 0),
    sectionsLeft: files.reduce((total, file) => total + file.sectionsLeft, 0),
    files,
  };
}

function runResolve(repo, options, kernel) {
  const inside = gitText(repo, ['rev-parse', '--is-inside-work-tree']);
  if (inside.error || inside.status !== 0 || (inside.stdout ?? '').trim() !== 'true') {
    throw new UsageError(`Not inside a git work tree: ${repo}`);
  }
  const diffResult = gitBuffer(repo, ['diff', '--name-only', '--diff-filter=U', '-z', '--']);
  if (diffResult.error) {
    throw diffResult.error;
  }
  if (diffResult.status !== 0) {
    throw new UsageError(
      `git diff failed: ${(diffResult.stderr ?? Buffer.alloc(0)).toString('utf8').trim()}`,
    );
  }
  const conflictedPaths = bufferToLines(diffResult.stdout);

  const mergeHead = gitText(repo, ['rev-parse', '--verify', '-q', 'MERGE_HEAD^{commit}']);
  const hasMergeHead = !mergeHead.error && mergeHead.status === 0;
  let hasSquashMerge = false;
  if (!hasMergeHead && conflictedPaths.length > 0) {
    const squashMsg = gitText(repo, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'SQUASH_MSG',
    ]);
    const squashMsgPath = (squashMsg.stdout ?? '').trim();
    hasSquashMerge =
      !squashMsg.error &&
      squashMsg.status === 0 &&
      squashMsgPath !== '' &&
      existsSync(squashMsgPath);
  }
  if (!hasMergeHead && !hasSquashMerge) {
    throw new UsageError(
      'Not in the middle of a conflicted merge (no MERGE_HEAD, or SQUASH_MSG with unmerged paths)',
    );
  }

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'merge-insertions-'));
  const files = [];
  try {
    conflictedPaths.forEach((filePath, fileIndex) => {
      const detail = emptyFileDetail(filePath);
      files.push(detail);

      const stages = [1, 2, 3].map((stage) => gitBuffer(repo, ['show', `:${stage}:${filePath}`]));
      for (const stage of stages) {
        if (stage.error) {
          throw stage.error;
        }
      }

      if (stages[1].status !== 0 || stages[2].status !== 0) {
        detail.skipped = true;
        detail.reason = 'missing-stage';
        summarizeFile(detail, workingTreeSections(repo, filePath, kernel, 'missing-stage'));
        return;
      }

      const baseBuffer = stages[0].status === 0 ? stages[0].stdout : Buffer.alloc(0);
      const oursBuffer = stages[1].stdout ?? Buffer.alloc(0);
      const theirsBuffer = stages[2].stdout ?? Buffer.alloc(0);

      if (isBinary(baseBuffer) || isBinary(oursBuffer) || isBinary(theirsBuffer)) {
        detail.skipped = true;
        detail.reason = 'binary';
        return;
      }

      const tempDir = path.join(tempRoot, String(fileIndex));
      mkdirSync(tempDir, { recursive: true });
      writeFileSync(path.join(tempDir, 'ours'), oursBuffer);
      writeFileSync(path.join(tempDir, 'base'), baseBuffer);
      writeFileSync(path.join(tempDir, 'theirs'), theirsBuffer);

      const merged = runMergeFile(tempDir, '--diff3');
      if (merged.error) {
        throw merged.error;
      }

      const fullPath = path.join(repo, filePath);
      const workingText = existsSync(fullPath) ? readFileSync(fullPath).toString('utf8') : null;
      let mergedText;
      if (merged.status === 255 || merged.stdout === undefined || merged.stdout === null) {
        mergedText = workingText ?? Buffer.from(oursBuffer).toString('utf8');
      } else {
        mergedText = merged.stdout.toString('utf8');
      }

      let workingMatches = workingText === null || sameConflictViews(workingText, mergedText);
      if (workingText !== null && !workingMatches) {
        // A zdiff3 working file's baseView holds the common lines git moved
        // outside its markers, so retry against the zealous regeneration;
        // the --diff3 text above remains what the combiner sees.
        const workingViews = conflictViews(workingText);
        if (workingViews?.hasBase) {
          const zdiff3 = runMergeFile(tempDir, '--zdiff3');
          if (
            !zdiff3.error &&
            zdiff3.status !== 255 &&
            zdiff3.stdout !== undefined &&
            zdiff3.stdout !== null
          ) {
            workingMatches = sameConflictViews(workingText, zdiff3.stdout.toString('utf8'));
          }
        }
      }

      if (workingText !== null && !workingMatches) {
        // The working file no longer matches what the index stages merge to:
        // someone edited it by hand. Refuse to overwrite those edits.
        detail.skipped = true;
        detail.reason = 'working-tree-modified';
        summarizeFile(detail, workingTreeSections(repo, filePath, kernel, 'working-tree-modified'));
        return;
      }

      const combined = kernel.combineDiff3Insertions(mergedText, {
        order: options.order,
        filePath,
      });
      summarizeFile(detail, sectionSummaries(combined.sections));

      const shouldWrite =
        combined.changed || (!combined.hasConflicts && workingText !== combined.content);
      detail.written = false;
      detail.staged = false;
      if (!options.dryRun && shouldWrite) {
        let targetPath;
        try {
          targetPath = resolveContainedWritePath(repo, fullPath);
        } catch (error) {
          if (!(error instanceof UsageError)) {
            throw error;
          }
          detail.skipped = true;
          detail.reason = 'path-escape';
          return;
        }
        writeFileSync(targetPath, combined.content, 'utf8');
        detail.written = true;
      }
      if (!options.dryRun && !combined.hasConflicts) {
        const addResult = gitText(repo, ['add', '--', filePath]);
        if (addResult.error) {
          throw addResult.error;
        }
        if (addResult.status !== 0) {
          throw new UsageError(
            `git add failed for ${filePath}: ${(addResult.stderr ?? '').trim()}`,
          );
        }
        detail.staged = true;
      }
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  return buildSummary('resolve', options, files);
}

function parseTreeNameOnly(stdout) {
  const lines = stdout.split('\n');
  const tree = (lines[0] ?? '').trim();
  if (!/^[0-9a-f]{40,64}$/i.test(tree)) {
    return null;
  }
  const paths = [];
  for (const rawLine of lines.slice(1)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === '') {
      break;
    }
    if (
      line.startsWith('Auto-merging ') ||
      line.startsWith('CONFLICT') ||
      line.startsWith('warning:')
    ) {
      break;
    }
    paths.push(line);
  }
  return { tree, paths };
}

function parseExpectedTreeStages(stdout) {
  const lines = stdout.split('\n');
  const tree = (lines[0] ?? '').trim();
  if (!/^[0-9a-f]{40,64}$/i.test(tree)) {
    return null;
  }
  const paths = [];
  for (const rawLine of lines.slice(1)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === '') {
      break;
    }
    const match = /^\d{6} [0-9a-f]+ [123]\t(.+)$/.exec(line);
    if (match?.[1] && !paths.includes(match[1])) {
      paths.push(match[1]);
    }
  }
  return { tree, paths };
}

function runReplay(repo, options, kernel) {
  const [ours, theirs] = options.replay;
  for (const commit of [ours, theirs]) {
    if (commit.startsWith('-')) {
      throw new UsageError(`Invalid commit argument: ${commit}`);
    }
  }
  requireGitText(
    repo,
    ['rev-parse', '--verify', '-q', '--end-of-options', `${ours}^{commit}`],
    'ours commit',
  );
  requireGitText(
    repo,
    ['rev-parse', '--verify', '-q', '--end-of-options', `${theirs}^{commit}`],
    'theirs commit',
  );

  const baseArgs = ['-c', 'merge.conflictstyle=diff3', 'merge-tree', '--write-tree'];
  let result = gitBuffer(repo, [...baseArgs, '--name-only', ours, theirs]);
  if (result.error) {
    throw result.error;
  }
  let parsed = null;
  if (result.status === 0 || result.status === 1) {
    parsed = parseTreeNameOnly(result.stdout?.toString('utf8') ?? '');
  }
  if (parsed === null) {
    result = gitBuffer(repo, [...baseArgs, ours, theirs]);
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0 && result.status !== 1) {
      const detail =
        (result.stderr?.toString('utf8') ?? '').trim() ||
        (result.stdout?.toString('utf8') ?? '').trim();
      throw new UsageError(`git merge-tree failed${detail === '' ? '' : `: ${detail}`}`);
    }
    parsed = parseExpectedTreeStages(result.stdout?.toString('utf8') ?? '');
  }
  if (parsed === null) {
    throw new UsageError('Could not parse git merge-tree output');
  }
  if (options.out !== null && !options.dryRun) {
    // Validate every destination before writing any file, so a symlinked
    // component inside `--out` refuses the whole replay instead of escaping.
    for (const filePath of parsed.paths) {
      resolveContainedWritePath(options.out, path.join(options.out, filePath));
    }
  }

  const files = parsed.paths.map((filePath) => {
    const detail = emptyFileDetail(filePath);
    const blob = gitBuffer(repo, ['cat-file', '-p', `${parsed.tree}:${filePath}`]);
    if (blob.error) {
      throw blob.error;
    }
    if (blob.status !== 0) {
      detail.skipped = true;
      detail.reason = 'missing-blob';
      return detail;
    }
    const buffer = blob.stdout ?? Buffer.alloc(0);
    if (isBinary(buffer)) {
      detail.skipped = true;
      detail.reason = 'binary';
      return detail;
    }

    const combined = kernel.combineDiff3Insertions(buffer.toString('utf8'), {
      order: options.order,
      filePath,
    });
    summarizeFile(detail, sectionSummaries(combined.sections));

    if (options.out !== null && !options.dryRun) {
      const destination = path.join(options.out, filePath);
      const targetPath = resolveContainedWritePath(options.out, destination);
      writeFileSync(targetPath, combined.content, 'utf8');
    }
    return detail;
  });

  return buildSummary('replay', options, files, {
    ours,
    theirs,
    tree: parsed.tree,
  });
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }

  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  let kernel;
  try {
    kernel = await loadKernel();
  } catch (error) {
    console.error(
      `Could not load @intentmeans/kernel: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }
  if (typeof kernel.combineDiff3Insertions !== 'function') {
    console.error('Loaded kernel does not export combineDiff3Insertions');
    return 2;
  }

  let summary;
  try {
    summary =
      options.replay !== null
        ? runReplay(options.repo, options, kernel)
        : runResolve(options.repo, options, kernel);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      console.error(USAGE);
      return 2;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  console.log(JSON.stringify(summary, null, 2));
  if (summary.sectionsLeft > 0 || summary.files.some((file) => file.skipped)) {
    return 1;
  }
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
