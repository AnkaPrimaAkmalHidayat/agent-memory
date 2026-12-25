import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../skills/agent-memory/scripts/memory.mjs', import.meta.url));
const summary = ['--goal', 'Support mobile', '--progress', 'Sidebar done', '--next', 'Check the menu'];

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory tests '));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  const path = name => join(root, name);
  const write = (name, bytes) => writeFileSync(path(name), bytes);
  const read = name => readFileSync(path('.agent-memory/' + name), 'utf8');
  const run = (...args) => spawnSync(process.execPath, [script, ...args, '--repo', root], { encoding: 'utf8' });
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { git, write, read, path, run, ok };
}

test('handoff stays local and detects same-length edits even before the first commit', t => {
  const { git, write, read, ok, run } = checkout(t);
  write('menu with spaces.js', 'first');
  assert.equal(run('resume').status, 1);
  ok('save', ...summary, '--decisions', 'Reuse links', '--architecture', 'Static', '--bugs', 'Menu clipped');
  assert.equal(git('ls-files', '--others', '--exclude-standard'), 'menu with spaces.js\n');
  assert.match(ok('resume'), /No drift detected/);
  assert.match(read('handoff.md'), /Reuse links/);
  assert.equal(run('save', ...summary).status, 1);
  write('menu with spaces.js', 'again');
  assert.match(ok('resume'), /DRIFT[\s\S]*Recheck "menu with spaces\.js"/);
  ok('save', ...summary, '--replace');
  assert.match(ok('resume'), /No drift detected/);
  assert.doesNotMatch(read('handoff.md'), /Reuse links/);
});

test('detects staged changes, changed commits and branch switches', t => {
  const { git, write, ok } = checkout(t);
  write('menu.js', 'let x = 1;\n');
  git('add', 'menu.js');
  git('commit', '-qm', 'initial');
  ok('save', ...summary);
  write('menu.js', 'let x = 2;\n');
  git('add', 'menu.js');
  assert.match(ok('resume'), /DRIFT[\s\S]*menu.js/);
  git('commit', '-qm', 'change');
  assert.match(ok('resume'), /DRIFT[\s\S]*Committed changes "menu.js"/);
  ok('save', ...summary, '--replace');
  git('switch', '-qc', 'menu-experiment');
  assert.match(ok('resume'), /DRIFT[\s\S]*menu-experiment/);
});

test('omits secrets, raw content and large files and respects the character budget', t => {
  const { read, write, ok, run } = checkout(t);
  write('.env.local', 'client_secret=xyz123');
  write('private.pem', 'do not read');
  write('large.bin', Buffer.alloc(1024 * 1024 + 1));
  write('menu.js', 'RAW_CONTENT');
  ok('save', ...summary, '--decisions', 'API_KEY=xyz123\nhttps://user:xyz123@host.invalid\n' +
    'Bearer xyz123\nghp_xyz123abc123\n-----BEGIN PRIVATE KEY-----\nxyz123\n-----END PRIVATE KEY-----',
    '--bugs', 'z'.repeat(4000));
  const state = read('state.json');
  const notes = read('handoff.md');
  assert.doesNotMatch(state + notes + ok('resume'), /xyz123|\.env|private.pem|RAW_CONTENT|large.bin/);
  assert.equal(JSON.parse(state).tree.skipped, 3);
  assert.match(notes, /redacted/);
  const short = ok('resume', '--budget', '512');
  assert.ok(short.length <= 512);
  assert.match(short, /PARTIAL[\s\S]*truncated/);
  assert.equal(run('resume', '--budget', '-1').status, 1);
});

test('keeps ordinary words about basic features while removing authentication data', t => {
  const { ok, read } = checkout(t);
  const credential = Buffer.from('demo:pass').toString('base64');
  ok('save', '--goal', 'Implement basic checkout UI', '--next', 'Verify basic accessibility.',
    '--progress', 'Checked basic authentication\nAuthorization: Basic short123\nBasic ' + credential +
      '\nProxy-Authorization: Basic synthetic\nBearer privateABC');
  const notes = read('handoff.md');
  for (const result of [notes, ok('resume')]) {
    assert.match(result, /Implement basic checkout UI/);
    assert.match(result, /Verify basic accessibility\./);
    assert.match(result, /Checked basic authentication/);
    assert.equal(result.includes(credential), false);
    assert.doesNotMatch(result, /short123|synthetic|privateABC/);
  }
});

test('rejects an ineffective ignore rule and accepts a real CRLF wildcard', t => {
  const { path, write, run, ok, git } = checkout(t);
  mkdirSync(path('.agent-memory'));
  write('.agent-memory/.gitignore', '  *\n');
  assert.equal(run('save', ...summary).status, 1);
  assert.equal(existsSync(path('.agent-memory/handoff.md')), false);
  assert.equal(existsSync(path('.agent-memory/state.json')), false);
  write('.agent-memory/.gitignore', '*\r\n');
  ok('save', ...summary);
  assert.equal(git('ls-files', '--others', '--exclude-standard'), '');
});

test('refuses a linked output directory', t => {
  const { path, run } = checkout(t);
  mkdirSync(path('elsewhere'));
  try {
    symlinkSync(path('elsewhere'), path('.agent-memory'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'ENOTSUP') return t.skip('File system prohibits symlinks');
    throw e;
  }
  assert.equal(run('save', ...summary).status, 1);
  assert.equal(existsSync(path('elsewhere/handoff.md')), false);
});

test('refuses hard-linked handoff files', t => {
  const { path, run, ok } = checkout(t);
  ok('save', ...summary);
  try {
    linkSync(path('.agent-memory/handoff.md'), path('shared.md'));
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'ENOTSUP') return t.skip('File system prohibits hard links');
    throw e;
  }
  assert.equal(run('save', ...summary, '--replace').status, 1);
  assert.equal(run('resume').status, 1);
});

test('protects hand-edited notes on refresh', t => {
  const { run, ok, write, read } = checkout(t);
  ok('save', ...summary);
  write('.agent-memory/handoff.md', 'User notes');
  assert.equal(run('save', ...summary, '--replace').status, 1);
  assert.equal(run('resume').status, 1);
  assert.equal(read('handoff.md'), 'User notes');
});

test('leaves unrelated directories and files untouched', t => {
  const { path, run, write, read } = checkout(t);
  write('.agent-memory', 'Personal file');
  assert.equal(run('save', ...summary).status, 1);
  assert.equal(readFileSync(path('.agent-memory'), 'utf8'), 'Personal file');
  renameSync(path('.agent-memory'), path('original'));
  mkdirSync(path('.agent-memory'));
  write('.agent-memory/old.md', 'My previous notes');
  assert.equal(run('save', ...summary, '--replace').status, 1);
  assert.equal(read('old.md'), 'My previous notes');
  assert.equal(existsSync(path('.agent-memory/.gitignore')), false);
});

test('honors the requested repo even with a parent Git environment', t => {
  const outer = checkout(t), target = checkout(t);
  const result = spawnSync(process.execPath, [script, 'save', ...summary, '--repo', target.path('.')], {
    encoding: 'utf8', env: { ...process.env, GIT_DIR: outer.path('.git'), GIT_WORK_TREE: outer.path('.') },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(outer.path('.agent-memory')), false);
  assert.match(target.read('handoff.md'), /Check the menu/);
});

test('rejects corrupt state and refuses tracked handoff files', t => {
  const { git, write, path, run, ok } = checkout(t);
  ok('save', ...summary);
  git('add', '-f', '.agent-memory/state.json');
  assert.equal(run('save', ...summary, '--replace').status, 1);
  write('.agent-memory/state.json', 'bad data');
  assert.equal(run('resume').status, 1);
  renameSync(path('.agent-memory'), path('old'));
  assert.equal(run('save', ...summary).status, 1);
  assert.equal(existsSync(path('.agent-memory')), false);
});
