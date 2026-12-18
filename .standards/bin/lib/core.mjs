// Shared helpers for the tools installed in `.standards/bin/`. These scripts run
// inside the user's project with plain Node.js, so they must not import
// anything outside `.standards/bin/` or any npm package.
import { execFile } from 'node:child_process';
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = '<!-- standards:framework-owned -->';
export const MODES = new Set(['GREENFIELD', 'BROWNFIELD']);
export const CYCLE_MODES = new Set(['UNSET', 'STANDARD', 'EXPEDITED', 'DOCUMENTATION']);
export const COMPLETION_POLICIES = ['NONE', 'FULL_DELIVERABLE', 'IMPLEMENTATION_REVIEWED'];
export const VERIFICATION_CADENCES = ['AFTER_IMPLEMENTATION', 'INCREMENTAL'];
export const STATES = new Set([
  'SCOPING', 'ARCHITECTING', 'AUDITING', 'DEVELOPING', 'TESTING',
  'REVIEWING_IMPLEMENTATION', 'DOCUMENTING', 'REVIEWING_FINAL',
  'SYNCHRONIZING', 'AWAITING_USER_SIGNOFF', 'SIGNED_OFF', 'CANCELLED',
]);
export const TERMINAL_STATES = new Set(['SIGNED_OFF', 'CANCELLED']);
export const FAILURE_TYPES = new Set([
  'SCOPING', 'ARCHITECTURE', 'PROJECT_CONTEXT', 'IMPLEMENTATION',
  'VERIFICATION', 'DOCUMENTATION', 'REVIEW', 'SYNCHRONIZATION',
]);
export const HANDOFF_KINDS = new Set([
  'INITIAL', 'FORWARD', 'CHECKPOINT', 'FAILURE', 'RESUME', 'PROMOTE', 'USER_REWORK',
  'NEW_CYCLE', 'SIGNOFF', 'CANCEL', 'COMPLETION_CHANGE',
]);
// Characters a cycle ID may use. Provenance blocks from any cycle are read
// with this rule.
export const CYCLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The exact shape `cycle.mjs new` generates: a lowercase slug of the request,
// the UTC time, and eight random hex digits, e.g.
// `add-user-search-20260927T190146Z-7bef0f04`.
export const GENERATED_CYCLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*-\d{8}T\d{6}Z-[0-9a-f]{8}$/;

// Tools live at `<project>/.standards/bin/<tool>.mjs`, so the project root is
// two directories above the script, whatever the caller's working directory.
export async function projectRootFor(scriptUrl) {
  const root = await resolveReal(fileURLToPath(new URL('../../', scriptUrl)));
  const protocol = await readWorkflowFile(root, '.standards/PROTOCOL.md');
  if (!protocol?.includes(MARKER)) {
    throw new UsageError(`No installed STANDARDS runtime found at ${root}`);
  }
  return root;
}

// Whether the script at `url` is the one Node was asked to run. Compares real
// paths: Node resolves symlinks in the running module's URL but not in
// process.argv[1], so a plain comparison fails when the project is reached
// through a symlink and the tool would silently do nothing.
export function isMain(url) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// A user mistake (bad arguments, wrong project); printed without a stack trace.
export class UsageError extends Error {}

// The real location of a path, following symlinks in the part that exists, so
// `/tmp/project/x` and `/private/tmp/project/x` compare equal. The path itself
// does not have to exist.
export async function resolveReal(target) {
  try {
    return await realpath(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const parent = path.dirname(target);
    return parent === target ? target : path.join(await resolveReal(parent), path.basename(target));
  }
}

// Resolve a user-supplied path to a project-relative one. A relative path is
// tried from the current folder first, then from the project root.
export async function projectRelative(root, file) {
  const inside = (relative) => relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
  const relativeToRoot = (target) => path.relative(root, target).split(path.sep).join('/');
  const cwdPath = path.resolve(file);
  const fromCwd = relativeToRoot(await resolveReal(cwdPath));
  if (inside(fromCwd) && (path.isAbsolute(file) || await exists(root, fromCwd))) return fromCwd;
  // An existing candidate in this checkout must not be reinterpreted if it points outside.
  if (!path.isAbsolute(file) && (inside(fromCwd) || !inside(relativeToRoot(cwdPath)))) {
    const fromRoot = relativeToRoot(await resolveReal(path.resolve(root, file)));
    if (inside(fromRoot)) return fromRoot;
  }
  throw new UsageError(`${file} is outside the project.`);
}

const PREFIX_BYTES = 4096;
export const MAX_WORKFLOW_BYTES = 4 * 1024 * 1024;

// Read at most the requested number of bytes, including when a read is short.
async function readBytes(handle, length) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

// lstat each parent so a listed or explicitly named file cannot redirect a read through a linked folder.
async function inspectParents(root, parts, createParents) {
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let entry;
    try {
      entry = await lstat(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!createParents) return false;
      await mkdir(current);
      continue;
    }
    if (!entry.isDirectory()) {
      throw new UsageError(`${path.relative(root, current)} is not a normal folder`);
    }
  }
  return true;
}

// Opening ordinary workflow files and discovering candidate records share the same bounds.
export async function readWorkflowFile(root, relative, { acceptPrefix } = {}) {
  const filename = path.join(root, relative);
  const local = path.relative(root, filename);
  const parts = local.split(path.sep);
  if (parts[0] === '..' || path.isAbsolute(local)) throw new UsageError(`${relative} is outside the project`);
  if (!await inspectParents(root, parts, false)) return null;
  let handle;
  try {
    const entry = await lstat(filename, { bigint: true });
    if (entry.isDirectory()) throw Object.assign(new Error('is a folder'), { code: 'EISDIR' });
    if (!entry.isFile()) throw new Error('expected a regular file');
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    handle = await open(filename, flags);
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new Error('expected a regular file');
    if (info.dev !== entry.dev || info.ino !== entry.ino) throw new Error('file changed while opening');
    if (acceptPrefix && info.size > PREFIX_BYTES) {
      const prefix = new TextDecoder().decode(await readBytes(handle, PREFIX_BYTES), { stream: true });
      if (!acceptPrefix(prefix)) return null;
    }
    if (info.size > MAX_WORKFLOW_BYTES) throw new Error('exceeds the 4 MiB workflow file limit');
    const size = Number(info.size);
    const bytes = await readBytes(handle, size + 1);
    if (bytes.length !== size) throw new Error('file size changed while reading');
    return bytes.toString('utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function readText(root, relative) {
  try {
    return await readFile(path.join(root, relative), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

export async function exists(root, relative) {
  try {
    await lstat(path.join(root, relative));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Validate the project-relative path and report whether a regular file exists there.
async function inspectDestination(root, relative, { createParents }) {
  const parts = relative.split('/');
  if (path.win32.parse(relative).root || relative.includes('\\') || parts.includes('..')) {
    throw new UsageError(`Invalid destination ${relative}: expected a project-relative path without parent traversal`);
  }
  if (!await inspectParents(root, parts, createParents)) return false;
  const target = path.join(root, relative);
  try {
    const entry = await lstat(target);
    if (!entry.isFile()) throw new UsageError(`Invalid destination ${relative}: expected a regular file`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Inspect a potential output without creating any of its missing folders.
export async function readExistingDestination(root, relative) {
  const present = await inspectDestination(root, relative, { createParents: false });
  if (!present) return null;
  return readText(root, relative);
}

// Create a new file, failing if anything already exists at that path.
export async function writeNew(root, relative, contents) {
  await inspectDestination(root, relative, { createParents: true });
  await writeFile(path.join(root, relative), contents, { flag: 'wx' });
}

// Run git in the project. Returns null when git is missing, the project is not
// a repository, or the command fails, so callers can skip git-based checks.
export function git(root, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => resolve(error ? null : stdout));
  });
}

// Read only the immutable blob whose mode and size we checked. A symlink's
// blob contains its target name, which is not a historical workflow record.
async function committedFile(root, file, revision, maxBytes) {
  if (maxBytes === undefined) return git(root, ['show', `${revision}:./${file}`]);
  const entry = await git(root, ['--literal-pathspecs', 'ls-tree', '-lz', revision, '--', file]);
  if (entry === null) throw new UsageError(`Cannot inspect committed version of ${file}`);
  if (!entry || !/^100(?:644|755) /.test(entry)) return null;
  // A tracked regular file with missing object data has no usable size.
  const blob = /^\d+ blob ([a-f0-9]+) +(\d+)\t/.exec(entry);
  if (!blob) throw new UsageError(`Cannot read committed version of ${file}`);
  const [, object, size] = blob;
  if (Number(size) > maxBytes) {
    throw new UsageError(`Committed version of ${file} exceeds the ${maxBytes / (1024 * 1024)} MiB workflow file limit`);
  }
  const text = await git(root, ['cat-file', 'blob', object]);
  if (text === null) throw new UsageError(`Cannot read committed version of ${file}`);
  return text;
}

// The committed version of a project file, or null when there is no commit,
// no repository, or the file is not in the last commit. Consult staged renames
// first: later worktree edits can make a moved file look unrelated to HEAD.
export async function committedText(root, relative, maxBytes) {
  const revision = maxBytes === undefined ? 'HEAD' : (await git(root, ['rev-parse', '--verify', 'HEAD']))?.trim();
  if (!revision) return null;
  const text = await committedFile(root, relative, revision, maxBytes);
  if (text !== null) return text;
  for (const options of [['--cached'], []]) {
    const changes = await git(root, ['diff', ...options, '--relative', '-M', '--diff-filter=R', '--name-status', '-z', revision]);
    if (changes === null) {
      if (maxBytes !== undefined) throw new UsageError(`Cannot inspect rename history for ${relative}`);
      return null;
    }
    const parts = changes.split('\0');
    for (let index = 0; index + 2 < parts.length; index += 3) {
      if (parts[index + 2] === relative) return committedFile(root, parts[index + 1], revision, maxBytes);
    }
  }
  return null;
}

// Every `Name`: `value` pair in a piece of Markdown, in order. Each value is a
// Markdown code span, so it may use more backticks to hold a backtick, as in
// `Request`: ``Add a `--json` flag``.
export function fieldPairs(text) {
  return [...text.matchAll(/`([A-Za-z][A-Za-z ]*)`:\s*(`+)(?!`)([\s\S]*?)(?<!`)\2(?!`)/g)]
    .map((match) => [match[1], /^ [\s\S]*\S[\s\S]* $/.test(match[3]) ? match[3].slice(1, -1) : match[3]]);
}

// Remove a UTF-8 byte order mark, which some editors add.
export const withoutBom = (text) => text.replace(/^\uFEFF/, '');

// Report a failure and return the process exit code.
export function printProblem(error) {
  process.stderr.write(`${error instanceof UsageError ? '' : 'Unexpected error: '}${error.message}\n`);
  return 1;
}
