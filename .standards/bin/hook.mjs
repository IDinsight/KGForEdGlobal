#!/usr/bin/env node
// Stop hook for Claude Code and Codex. The client sends the event as JSON on
// stdin; exit code 2 with a message on stderr sends the agent back (both
// clients support this), and exit code 0 lets it stop.
//
//   node .standards/bin/hook.mjs stop
//
// When workflow files changed, run the STANDARDS check and, if it finds
// problems, send the agent back once per turn with them. It does not hold the
// current state's own COMPLETE records to full acceptance coverage, since the
// turn may have ended with a handoff to that state's owner, who reconciles
// them. During recovery it holds the record of the state whose role made the
// last handoff instead, except while in SCOPING.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runCheck } from './check.mjs';
import { git, isMain, projectRootFor } from './lib/core.mjs';

const BLOCK = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const MARKER_NAME = /^turn-[a-f0-9]{32}-([0-9]+)\.marker$/;
const SHOWN_PROBLEMS = 15;

async function readInput() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

// Only check when the agent may have changed workflow files: uncommitted
// changes under `.standards/` or in any Markdown file. Outside git there is no
// way to tell, so always check.
async function workflowFilesChanged(root) {
  const status = await git(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.standards', '*.md']);
  return status === null || status.length > 0;
}

// A user-owned home directory protects the marker directory from replacement
// by another user. Windows uses the access controls of the user's profile.
async function privateMarkerDirectory() {
  const home = os.homedir();
  if (!path.isAbsolute(home)) return null;
  const uid = process.geteuid?.();
  const parent = await lstat(home, { bigint: true });
  if (!parent.isDirectory() || (uid !== undefined && (parent.uid !== BigInt(uid) || (parent.mode & 0o022n)))) return null;

  // This standalone hook has finished all project-relative work. Pin its cwd
  // to the verified home so renaming an ancestor cannot redirect later calls.
  process.chdir(home);
  const pinned = await lstat('.', { bigint: true });
  if (pinned.dev !== parent.dev || pinned.ino !== parent.ino) return null;
  const dir = '.standards-hook-markers';
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const entry = await lstat(dir);
  if (!entry.isDirectory() || (uid !== undefined && (entry.uid !== uid || (entry.mode & 0o077)))) return null;
  return dir;
}

// Fallback for clients without `stop_hook_active`: record that this turn was
// already sent back, so the next stop goes through. If storage is unavailable
// the caller lets the turn finish.
async function markTurn(root, input) {
  const turn = input.turn_id ?? input.prompt_id ?? 'session';
  const key = createHash('sha256').update(`${root}\0${input.session_id ?? ''}\0${turn}`).digest('hex').slice(0, 32);
  try {
    const dir = await privateMarkerDirectory();
    if (!dir) return false;
    const now = Date.now();
    const day = Math.floor(now / DAY_MS);
    await removeOldMarkers(dir, day, now - DAY_MS);

    // Adjacent days share one exclusive claim, including when two stops span
    // midnight. Yesterday's marker suppresses a repeat for 24 hours from its
    // creation. Cleanup never removes either slot while this day is active.
    for (const slot of [day - 1, day]) {
      const file = path.join(dir, `turn-${key}-${slot}.marker`);
      try {
        await writeFile(file, '', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (slot === day) return false;
        const entry = await lstat(file);
        if (!entry.isFile() || entry.size !== 0 || entry.mtimeMs >= now - DAY_MS) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function removeOldMarkers(dir, day, cutoff) {
  for (const name of await readdir(dir)) {
    const match = MARKER_NAME.exec(name);
    if (!match || Number(match[1]) >= day - 1) continue;
    const file = path.join(dir, name);
    try {
      const entry = await lstat(file);
      if (entry.isFile() && entry.size === 0 && entry.mtimeMs < cutoff) await unlink(file);
    } catch {
      // Another hook may have removed it already.
    }
  }
}

export function stopMessage(problems) {
  const shown = problems.slice(0, SHOWN_PROBLEMS).map(({ file, message }) => `- ${file}: ${message}`);
  const more = problems.length - shown.length;
  return [
    'STANDARDS check found problems in the workflow files:',
    ...shown,
    ...(more > 0 ? [`- ...and ${more} more. Run \`node .standards/bin/check.mjs\` to see them all.`] : []),
    '',
    'Do not guess a repair. If a problem is in work your current role owns, fix it now. If another role '
      + 'owns it, route it as .standards/PROTOCOL.md describes. If you are not sure, you are Navigator, or '
      + 'you are only answering a help request, report the problems to the user and stop.',
  ].join('\n');
}

async function onStop(root, input) {
  // Claude Code and Codex both send `stop_hook_active`, which is true when the
  // agent is already continuing because a Stop hook sent it back. That flag is
  // the once-per-turn guard; the marker file is only a fallback for clients
  // that do not send it.
  if (input.stop_hook_active === true) return 0;
  if (!(await workflowFilesChanged(root))) return 0;
  const { problems } = await runCheck(root, { atTurnEnd: true });
  if (problems.length === 0) return 0;
  if (typeof input.stop_hook_active !== 'boolean' && !(await markTurn(root, input))) return 0;
  process.stderr.write(`${stopMessage(problems)}\n`);
  return BLOCK;
}

async function main(args) {
  if (args.length !== 1 || args[0] !== 'stop') {
    process.stderr.write('Usage: node .standards/bin/hook.mjs stop\n');
    return 1;
  }
  const input = await readInput();
  const root = await projectRootFor(import.meta.url);
  return onStop(root, input);
}

if (isMain(import.meta.url)) {
  // A failing hook must never trap the agent: report the error without blocking.
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`STANDARDS hook error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
