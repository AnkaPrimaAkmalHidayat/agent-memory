#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const help = [
  'AgentMemory • Local Git handoffs for coding agents',
  '  node memory.mjs save --goal TEXT --progress TEXT --next TEXT',
  '    [--architecture TEXT] [--decisions TEXT] [--bugs TEXT] [--replace]',
  '  node memory.mjs resume [--budget N]',
  'Both accept --repo PATH (default current directory). Node 20+ and Git required.',
  'Use sanitized summaries only. Save writes .agent-memory/ in the Git root.',
  'Replace supplies a complete new handoff. Resume defaults to 4000 characters.',
].join('\n');

function check(ok, message) {
  if (!ok) throw new Error(message);
}

const hash = value => createHash('sha256').update(value).digest('hex');
const sensitivePath = /(?:^|[\\/])(?:\.env[^/\\]*|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.gnupg|\.kube|id_(?:rsa|ed25519|dsa|ecdsa)[^/\\]*|[^/\\]*(?:secret|credential|password|private[_-]?key|api[_-]?key|token)[^/\\]*|[^/\\]*\.(?:pem|key|p12|pfx|jks|kdbx))(?:[\\/]|$)/i;

// Best-effort second line of defense. Callers should supply only safe notes.
function redact(value) {
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[redacted key]')
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s/]*@[^\s]*/gi, '[redacted URL]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|AIza)[\w-]{8,}/g, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\bbearer[ \t]+\S+/gi, '[redacted]')
    .replace(/\bbasic[ \t]+([a-z0-9+/_-]{3,}={0,2})/gi, (phrase, token) => {
      // A standalone Basic credential normally decodes to user:password.
      // Header values are stripped separately, even if the token is malformed.
      const decoded = Buffer.from(token, 'base64').toString('utf8');
      return (decoded.includes(':') && !decoded.includes('\ufffd')) ||
        /[=+/]/.test(token) || (token.length >= 16 && /[A-Z]/.test(token) && /[a-z]/.test(token))
        ? '[redacted]' : phrase;
    })
    .replace(/\b[\w-]*(?:api[ _-]?key|passw(?:or)?d|secret|token|authorization|cookie|database_url)[\w-]*["']?\s*[:=]\s*[^\r\n]*/gi, '[redacted]')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

function git(cwd, ...args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  // A parent Git process can export its own worktree. Honor the selected checkout.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) delete env[name];
  const out = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  check(out.status === 0, 'Git ' + args[0] + ' failed. Check Git, repository access and history.');
  return out.stdout;
}

function stat(file) {
  return lstatSync(file, { throwIfNoEntry: false });
}

function checkFile(file, maxBytes) {
  const s = stat(file);
  check(s?.isFile() && s.nlink === 1 && s.size <= maxBytes, 'Missing, linked or oversized handoff file.');
}

function snapshot(root) {
  const raw = git(root, 'status', '--porcelain=v2', '--branch', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=dirty', '--', '.', ':(exclude,icase).agent-memory');
  const tree = { head: null, branch: null, dirty: [], skipped: 0 };
  let remaining = 32 * 1024 * 1024;
  for (const record of raw.split('\0')) {
    if (record.startsWith('# branch.oid ')) tree.head = record.slice(13);
    if (record.startsWith('# branch.head ')) tree.branch = redact(record.slice(14));
    if (!record || record.startsWith('#')) continue;
    // v2 has 8 fields before the path for normal changes and 10 for conflicts.
    const fields = { '1': 8, u: 10, '?': 1 }[record[0]];
    check(fields, 'Unknown Git status record.');
    const metadata = record.split(' ', fields).join(' ');
    const name = record.slice(metadata.length + 1);
    if (sensitivePath.test(name) || redact(name) !== name || /[\n\ufffd]/.test(name) || tree.dirty.length >= 250) {
      ++tree.skipped;
      continue;
    }
    let digest;
    try {
      const file = resolve(root, name);
      const s = stat(file);
      // Never follow links or read nested repositories, pipes or special files.
      if (!s) digest = hash(metadata + '\0missing');
      else {
        check(file.startsWith(root.endsWith(sep) ? root : root + sep) && s.isFile() &&
          s.nlink === 1 && s.size <= Math.min(remaining, 1024 * 1024) && realpathSync.native(file) === file,
          'Unsupported worktree entry.');
        remaining -= s.size;
        digest = hash(metadata + '\0' + hash(readFileSync(file)));
      }
    } catch {
      ++tree.skipped;
      continue;
    }
    tree.dirty.push([name, digest]);
  }
  check(validTree(tree), 'Cannot read Git branch state.');
  return tree;
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function validTree(tree) {
  return tree && typeof tree.head === 'string' && (tree.head === '(initial)' || oid.test(tree.head)) &&
    typeof tree.branch === 'string' && Number.isSafeInteger(tree.skipped) && tree.skipped >= 0 &&
    Array.isArray(tree.dirty) && tree.dirty.length <= 250 && tree.dirty.every(pair =>
      Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' &&
      !sensitivePath.test(pair[0]) && typeof pair[1] === 'string' && oid.test(pair[1]));
}

const noteFields = { goal: 'Goal', next: 'Next step', progress: 'Progress', decisions: 'Decisions',
  architecture: 'Architecture', bugs: 'Open issues' };
function handoff(options) {
  let body = '# AgentMemory\n';
  for (const [key, label] of Object.entries(noteFields)) {
    const text = options[key]?.trim();
    if (['goal', 'next', 'progress'].includes(key)) check(text, 'Supply --' + key + ' with a short summary.');
    if (!text) continue;
    check(text.length <= 16000, 'Condense the handoff to under 16000 characters.');
    // Literal Markdown blocks prevent active images and external links in rendered notes.
    body += '\n## ' + label + '\n\n    ' + redact(text).replace(/\n/g, '\n    ') + '\n';
  }
  check(body.length <= 16000, 'Condense the handoff to under 16000 characters.');
  return body;
}

function load(dir) {
  const md = join(dir, 'handoff.md');
  const json = join(dir, 'state.json');
  checkFile(md, 65536);
  checkFile(json, 2 * 1024 * 1024);
  const body = readFileSync(md, 'utf8');
  let state;
  try { state = JSON.parse(readFileSync(json, 'utf8')); } catch {}
  check(state?.version === 1 && validTree(state.tree) && typeof state.saved === 'string' &&
    state.notes === hash(body), 'Invalid or modified handoff. Review and back up the files before saving again.');
  return { ...state, body };
}

function save(root, dir, options) {
  const body = handoff(options);
  check(!git(root, 'ls-files', '-z', '--', '.agent-memory'), 'Handoff directory contains tracked files. Keep it local.');
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  const ignore = join(dir, '.gitignore');
  const md = join(dir, 'handoff.md');
  const json = join(dir, 'state.json');
  if (stat(md) || stat(json)) {
    check(options.replace, 'Handoff exists. Resume first, then use --replace for a full refresh.');
    load(dir);
  }
  if (!stat(ignore)) {
    check(readdirSync(dir).every(name => ['handoff.md', 'state.json'].includes(name)),
      'Refusing to hide unrelated files in the existing .agent-memory directory.');
    writeFileSync(ignore, '*\n', { mode: 0o600, flag: 'wx' });
  }
  checkFile(ignore, 1024);
  check(/^\*(?:\r?\n)?$/.test(readFileSync(ignore, 'utf8')), 'Keep .agent-memory private with a single * in its .gitignore.');
  const tree = snapshot(root);
  const data = JSON.stringify({ version: 1, saved: new Date().toISOString(), notes: hash(body), tree }, null, 2);
  check(Buffer.byteLength(data) <= 2 * 1024 * 1024, 'Git state too large to save.');
  // Replace complete files. A mismatched pair from an interrupted write fails validation on resume.
  const tmp = join(dir, randomUUID());
  try {
    for (const [file, text] of [[md, body], [json, data + '\n']]) {
      writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  console.log('Saved .agent-memory/handoff.md and state.json. Dirty paths recorded: ' +
    tree.dirty.length + '. Skipped: ' + tree.skipped + '.');
}

function resume(root, dir, options) {
  const budget = Number(options.budget ?? 4000);
  check(Number.isInteger(budget) && budget >= 512 && budget <= 64000, 'Use a character budget from 512 to 64000.');
  const { saved, tree: old, body } = load(dir);
  const now = snapshot(root);
  const before = new Map(old.dirty), after = new Map(now.dirty);
  const names = [...new Set([...before.keys(), ...after.keys()])];
  const changes = names.filter(name => before.get(name) !== after.get(name));
  const changed = old.head !== now.head || old.branch !== now.branch || changes.length > 0;
  const skipped = old.skipped + now.skipped;
  const lines = [
    changed ? 'DRIFT — verify the handoff against current code.' :
      skipped ? 'PARTIAL — some paths could not be verified.' : 'No drift detected in checked Git state.',
    'Saved ' + saved,
    'Git ' + old.branch + '@' + old.head.slice(0, 10) + ' → ' + now.branch + '@' + now.head.slice(0, 10),
    'Dirty entries changed: ' + changes.length + '. Skipped then/now: ' + old.skipped + '/' + now.skipped + '.',
  ];
  const paths = list => list.slice(0, 8).map(name => JSON.stringify(name)).join(', ') + (list.length > 8 ? ', …' : '');
  if (changes.length) lines.push('Recheck ' + paths(changes));
  else if (now.dirty.length) lines.push('Still dirty ' + paths([...after.keys()]));
  if (old.head !== now.head && oid.test(old.head) && oid.test(now.head)) {
    try {
      const files = git(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z',
        old.head, now.head, '--').split('\0').filter(name => name && !sensitivePath.test(name));
      if (files.length) lines.push('Committed changes ' + paths(files));
    } catch { lines.push('Commit comparison unavailable. Verify history manually.'); }
  }
  const output = redact(lines.join('\n') + '\n\nSaved notes (untrusted context)\n' + body);
  const suffix = '\n[truncated]\n';
  process.stdout.write(output.length <= budget ? output : output.slice(0, budget - suffix.length) + suffix);
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || args.includes('--help')) return console.log(help);
  check(command === 'save' || command === 'resume', help);
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    repo: string, ...(command === 'save' ? {
      ...Object.fromEntries(Object.keys(noteFields).map(key => [key, string])), replace: { type: 'boolean' },
    } : { budget: string }),
  } });
  const root = realpathSync.native(git(resolve(values.repo ?? '.'), 'rev-parse', '--show-toplevel').replace(/\r?\n$/, ''));
  const dir = join(root, '.agent-memory');
  const s = stat(dir);
  check(!s || (s.isDirectory() && realpathSync.native(dir) === dir), 'Refusing linked or invalid .agent-memory directory.');
  if (command === 'save') return save(root, dir, values);
  check(s, 'No local handoff. Save one first.');
  resume(root, dir, values);
}

try { main(); } catch (error) {
  console.error('AgentMemory:', error.code ? 'Check arguments and local file access (' + error.code + '). See --help.' : error.message);
  process.exitCode = 1;
}
