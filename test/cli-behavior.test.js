import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/pruneplan.js', import.meta.url));
const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

async function fixture(t, manifest = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pruneplan fixtures with spaces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project with spaces');
  const knip = path.join(project, 'node_modules', 'knip', 'bin');
  const tools = path.join(root, 'commands with spaces');
  await mkdir(knip, { recursive: true });
  await mkdir(tools);
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', ...manifest }));
  await writeFile(path.join(knip, 'knip.js'), `
const fs = require('node:fs');
const countFile = process.env.PRUNEPLAN_SCAN_COUNT;
const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
fs.writeFileSync(countFile, String(count + 1));
const reports = JSON.parse(process.env.PRUNEPLAN_REPORTS);
process.stdout.write(JSON.stringify(reports[Math.min(count, reports.length - 1)]));
`);
  const managerScript = path.join(tools, 'manager.cjs');
  await writeFile(managerScript, `
const fs = require('node:fs');
fs.appendFileSync(process.env.PRUNEPLAN_COMMANDS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.PRUNEPLAN_FAIL_CHECK === '1') process.exit(1);
`);
  for (const manager of ['npm', 'pnpm', 'yarn', 'bun']) {
    const wrapper = path.join(tools, process.platform === 'win32' ? `${manager}.cmd` : manager);
    const contents = process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${managerScript}" ${manager} %*\r\n`
      : `#!/bin/sh\nexec '${process.execPath}' '${managerScript}' ${manager} "$@"\n`;
    await writeFile(wrapper, contents);
    await chmod(wrapper, 0o755);
  }
  const commands = path.join(root, 'commands.jsonl');
  const env = {
    ...process.env, PATH: `${tools}${path.delimiter}${process.env.PATH ?? ''}`,
    PRUNEPLAN_SCAN_COUNT: path.join(root, 'count'), PRUNEPLAN_COMMANDS: commands,
    PRUNEPLAN_REPORTS: JSON.stringify([{ issues: [] }]),
  };
  return {
    root, project, commands,
    run(args, reports = [{ issues: [] }], extraEnv = {}) {
      return spawnSync(process.execPath, [cli, ...args], {
        cwd: project, encoding: 'utf8',
        env: { ...env, PRUNEPLAN_REPORTS: JSON.stringify(reports), ...extraEnv },
      });
    },
  };
}

test('version and help use installed metadata without needing a project', async (t) => {
  const f = await fixture(t);
  for (const flag of ['--version', '-v']) {
    const result = f.run([flag, path.join(f.root, 'missing')]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${metadata.version}\n`);
    assert.equal(result.stderr, '');
  }
  assert.match(f.run(['--help']).stdout, /--version/);
  assert.notEqual(f.run(['--unknown']).status, 0);
});

test('missing manifests are actionable and preview needs no manager', async (t) => {
  const f = await fixture(t);
  const missing = path.join(f.root, 'missing');
  const error = f.run([missing]);
  assert.notEqual(error.status, 0);
  assert.ok(error.stderr.includes(`No package.json found in ${missing}`));
  const before = await readFile(path.join(f.project, 'package.json'), 'utf8');
  const result = f.run(['--json'], [{ issues: [{ file: 'unused.js', files: [{ name: 'unused.js' }] }] }]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).schemaVersion, 1);
  assert.equal(await readFile(path.join(f.project, 'package.json'), 'utf8'), before);
  await writeFile(path.join(f.project, 'unused.js'), 'keep');
  const preview = f.run([], [{ issues: [{ file: 'unused.js', files: [{ name: 'unused.js' }] }] }]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(await readFile(path.join(f.project, 'unused.js'), 'utf8'), 'keep');
});

test('yes leaves configuration files and workspace dependencies for review', async (t) => {
  const f = await fixture(t, { packageManager: 'npm@11', dependencies: { unused: '1.0.0' } });
  await writeFile(path.join(f.project, 'unused.js'), 'remove');
  await writeFile(path.join(f.project, 'vite.config.js'), 'keep');
  const report = { issues: [
    { file: 'unused.js', files: [{ name: 'unused.js' }] },
    { file: 'vite.config.js', files: [{ name: 'vite.config.js' }] },
    { file: 'package.json', dependencies: [{ name: 'unused' }] },
    { file: 'packages/app/package.json', dependencies: [{ name: 'unused' }] },
  ] };
  const result = f.run(['--yes'], [report]);
  assert.equal(result.status, 0, result.stderr);
  await assert.rejects(readFile(path.join(f.project, 'unused.js')));
  assert.equal(await readFile(path.join(f.project, 'vite.config.js'), 'utf8'), 'keep');
  assert.deepEqual(JSON.parse((await readFile(f.commands, 'utf8')).trim()), ['npm', 'uninstall', 'unused', '--ignore-scripts']);
  assert.match(result.stdout, /manual review only.*packages\/app\/package.json/);
});

test('changed findings abort yes before any changes', async (t) => {
  const f = await fixture(t, { packageManager: 'npm@11' });
  const target = path.join(f.project, 'unused.js');
  await writeFile(target, 'keep');
  const result = f.run(['--yes'], [
    { issues: [{ file: 'unused.js', files: [{ name: 'unused.js' }] }] }, { issues: [] },
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /findings changed/i);
  assert.equal(await readFile(target, 'utf8'), 'keep');
});

test('validation failure returns a nonzero status', async (t) => {
  const f = await fixture(t, { packageManager: 'npm@11', scripts: { test: 'unused' } });
  await writeFile(path.join(f.project, 'unused.js'), 'remove');
  const result = f.run(['--yes'], [{ issues: [{ file: 'unused.js', files: [{ name: 'unused.js' }] }] }], { PRUNEPLAN_FAIL_CHECK: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Validation failed/);
});

for (const [manager, expected] of [
  ['npm', ['uninstall', 'unused', '--ignore-scripts']],
  ['pnpm', ['remove', 'unused', '--ignore-scripts']],
  ['yarn', ['remove', 'unused']],
  ['bun', ['remove', 'unused']],
]) {
  test(`${manager} removal constructs the expected command in a path with spaces`, async (t) => {
    const f = await fixture(t, { packageManager: `${manager}@1.0.0`, dependencies: { unused: '1.0.0' } });
    const result = f.run(['--yes'], [{ issues: [{ file: 'package.json', dependencies: [{ name: 'unused' }] }] }]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse((await readFile(f.commands, 'utf8')).trim()), [manager, ...expected]);
  });
}
