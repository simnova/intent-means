/**
 * Agent-friendly command runner.
 *
 * Usage: node scripts/agent-run.mjs <tool> -- <command> [args...]
 *
 * Detects an AI coding agent and, in agent mode, appends compact output flags
 * to the underlying command. In human mode the command runs unchanged.
 * Exit codes and signals are propagated and stdio is forwarded.
 *
 * Primary detector: std-env (the same package Vitest 5 uses), via detectAgent().
 * It recognizes AI_AGENT, CLAUDECODE, CLAUDE_CODE, OPENCODE, CURSOR_AGENT,
 * CODEX_SANDBOX, CODEX_THREAD_ID, GEMINI_CLI, Copilot, Devin, Goose, Junie,
 * Auggie, Replit, Pi, and Kiro.
 * Fallback for bare names std-env does not know: CODEX, AGENT.
 * Override: INTENTMEANS_AGENT_OUTPUT=1 forces agent output;
 *           INTENTMEANS_AGENT_OUTPUT=0 forces human output.
 */

import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { detectAgent as detectAgentFromStdEnv } from 'std-env';

/** Bare env names that std-env does not treat as agent signals. */
export const FALLBACK_AGENT_ENV_VARS = ['CODEX', 'AGENT', 'CODEX_CI'];

export const ALLOWED_TOOLS = ['turbo', 'biome', 'knip', 'e18e', 'rolldown', 'audit', 'vitest'];

export function isTruthy(value) {
  if (value === undefined || value === null) return false;
  const v = String(value).trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no';
}

export function detectAgent(env = process.env) {
  if (env.INTENTMEANS_AGENT_OUTPUT === '1') return true;
  if (env.INTENTMEANS_AGENT_OUTPUT === '0') return false;
  if (stdEnvDetects(env)) return true;
  return FALLBACK_AGENT_ENV_VARS.some((key) => isTruthy(env[key]));
}

function stdEnvDetects(env) {
  // std-env reads process.env properties at call time. Swapping the object lets
  // a caller evaluate a different environment; the wrapper itself passes process.env.
  const previous = process.env;
  try {
    if (env !== previous) process.env = env;
    const info = detectAgentFromStdEnv();
    return Boolean(info?.name);
  } finally {
    process.env = previous;
  }
}

export function hasFlag(args, flag) {
  return args.some((arg) => arg === flag || String(arg).startsWith(`${flag}=`));
}

export function buildArgs(tool, args, agent) {
  const out = [...args];
  if (!agent) return out;
  switch (tool) {
    case 'turbo':
      // Flags after `--` go to the tasks, so Turborepo's own must come before it.
      out.splice(
        out.includes('--') ? out.indexOf('--') : out.length,
        0,
        ...['--ui=stream', '--output-logs=errors-only'].filter(
          (flag) => !hasFlag(out, flag.split('=')[0]),
        ),
      );
      break;
    case 'biome':
      // One line per problem with its place and message; warnings do not fail the run.
      if (!hasFlag(out, '--reporter')) out.push('--reporter=concise');
      if (!hasFlag(out, '--diagnostic-level')) out.push('--diagnostic-level=error');
      break;
    case 'knip':
      if (!hasFlag(out, '--no-progress')) out.push('--no-progress');
      if (!hasFlag(out, '--reporter')) out.push('--reporter', 'compact');
      break;
    case 'e18e':
      if (!hasFlag(out, '--quiet')) out.push('--quiet');
      break;
    case 'rolldown':
      if (!hasFlag(out, '--silent')) out.push('--silent');
      break;
    case 'vitest':
      if (!hasFlag(out, '--reporter')) out.push('--reporter=agent');
      break;
    case 'audit':
      if (!hasFlag(out, '--json')) out.push('--json');
      break;
    default:
      break;
  }
  return out;
}

function finish(result) {
  if (result.error) {
    console.error(result.error.message || String(result.error));
    process.exit(1);
  }
  if (result.signal) {
    try {
      process.kill(process.pid, result.signal);
    } catch {
      process.exit(1);
    }
    return;
  }
  process.exit(result.status === null ? 1 : result.status);
}

function runInherited(cmdArgs) {
  const [cmd, ...args] = cmdArgs;
  const result = spawnSync(cmd, args, { stdio: 'inherit', env: process.env });
  finish(result);
}

function runAudit(cmdArgs) {
  const [cmd, ...args] = cmdArgs;
  const result = spawnSync(cmd, args, {
    stdio: 'pipe',
    env: process.env,
    encoding: 'utf8',
  });
  if (result.error) {
    console.error(result.error.message || String(result.error));
    process.exit(1);
  }
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  if (stderr) process.stderr.write(stderr);

  try {
    const json = JSON.parse(stdout.trim());
    if (json?.error) {
      const error = json.error;
      const code =
        typeof error === 'object' && error !== null ? (error.code ?? error.name) : undefined;
      const message =
        typeof error === 'string'
          ? error
          : typeof error === 'object' && error !== null
            ? error.message
            : undefined;
      const details = [code, message].filter(Boolean).join(' ');
      console.log(details ? `audit failed: ${details}` : 'audit failed');
    } else if (
      json?.metadata?.vulnerabilities &&
      typeof json.metadata.vulnerabilities === 'object' &&
      !Array.isArray(json.metadata.vulnerabilities)
    ) {
      const vulns = json.metadata.vulnerabilities;
      const keys = ['info', 'low', 'moderate', 'high', 'critical'];
      const counts = keys.map((k) => `${k}=${vulns[k] ?? 0}`).join(' ');
      console.log(`audit: ${counts}`);
      const advisories = json?.advisories || {};
      for (const [key, adv] of Object.entries(advisories)) {
        const severity = adv?.severity;
        if (severity === 'high' || severity === 'critical') {
          const id = adv?.id ?? key;
          const title = adv?.title || '';
          const moduleName = adv?.module_name || adv?.module || '';
          console.log(`  ${severity} ${id} ${title} (${moduleName})`.trim());
        }
      }
    } else if (stdout) {
      process.stdout.write(stdout);
    }
  } catch {
    if (stdout) process.stdout.write(stdout);
  }

  finish(result);
}

function main() {
  const argv = process.argv.slice(2);
  const tool = argv[0];
  const sepIndex = argv.indexOf('--');
  const cmdArgs = sepIndex === -1 ? argv.slice(1) : argv.slice(sepIndex + 1);

  if (!tool || !ALLOWED_TOOLS.includes(tool) || cmdArgs.length === 0) {
    console.error(
      'Usage: node scripts/agent-run.mjs <tool> -- <command> [args...]\n' +
        'Tools: ' +
        ALLOWED_TOOLS.join(', '),
    );
    process.exit(2);
  }

  const agent = detectAgent(process.env);
  // Bare CODEX/AGENT are invisible to std-env, so publish AI_AGENT for Vitest
  // and for nested processes started by turbo.
  if (agent && !process.env.AI_AGENT) {
    process.env.AI_AGENT = 'intentmeans';
  }

  const finalArgs = buildArgs(tool, cmdArgs, agent);

  if (tool === 'audit' && agent) {
    runAudit(finalArgs);
  } else {
    runInherited(finalArgs);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main();
}
