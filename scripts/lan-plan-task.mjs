#!/usr/bin/env node
/**
 * Creates a task for the planner, after checking that the work is not already
 * on main or in a recent pull request.
 *
 *   node scripts/lan-plan-task.mjs --repo <checkout> [--new-because "<reason>"] \
 *     -- <the options of lan-client.mjs task-create>
 *
 * When something similar exists it prints that and creates nothing (exit 3).
 * After reading it, run the same command with --new-because to say what is
 * still missing. The reason is added to the task's description.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPriorWork, formatPriorWork } from './lan-prior-work.mjs';

const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lan-client.mjs');

function createTask(args) {
  return spawnSync(process.execPath, [CLIENT, 'task-create', ...args], { stdio: 'inherit' }).status;
}

export function planTask(
  argv,
  { find = findPriorWork, create = createTask, err = console.error } = {},
) {
  const split = argv.indexOf('--');
  const own = argv.slice(0, split < 0 ? argv.length : split);
  const task = split < 0 ? [] : argv.slice(split + 1);
  const value = (args, name) => {
    const at = args.indexOf(name);
    return at < 0 ? '' : (args[at + 1] ?? '').trim();
  };
  const repoRoot = value(own, '--repo');
  const title = value(task, '--title');
  const description = value(task, '--description');
  if (!repoRoot || !title || !description) {
    err('Needs --repo before "--", and --title and --description after it. Nothing was created.');
    return 2;
  }
  const reason = value(own, '--new-because');
  let prior;
  try {
    prior = find({ repoRoot, title, description });
  } catch (error) {
    err(
      `Could not check main and the pull requests: ${error?.message ?? error}\nNothing was created.`,
    );
    return 1;
  }
  const found = formatPriorWork(prior);
  if (found && !reason) {
    err(
      `This may be done already:\n${found}\n\nNothing was created. Read these first, including PRs closed without merging. ` +
        'If work is still missing, run this again with --new-because "<what is missing and where you checked>".',
    );
    return 3;
  }
  if (!found) return create(task);
  const args = [...task];
  args[args.indexOf('--description') + 1] =
    `${description}\n\nChecked against earlier work: ${reason}`;
  return create(args);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = planTask(process.argv.slice(2)) ?? 1;
}
