const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rename, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createGit, readRepository, readIntegration, readConflictStages, readLog, readCommit, readChangePatch, stagingPaths } = require('../src/git');
const { layoutGraph } = require('../media/graph');

const git = createGit();

async function repository(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'git-workbench-test-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args) => git(root, args);
  await run('init', '-b', 'main');
  await run('config', 'user.name', 'Workbench Test');
  await run('config', 'user.email', 'test@example.com');
  await run('config', 'commit.gpgsign', 'false');
  return { root, run, write: (file, content) => writeFile(path.join(root, file), content) };
}

test('merge and rebase expose their live Git state and conflict stages', async context => {
  const { root, run, write } = await repository(context);
  const filename = 'report [draft].txt';
  await write(filename, 'base\n');
  await run('add', '--', filename);
  await run('commit', '-m', 'base');
  await run('switch', '-c', 'topic');
  await run('rm', '--', filename);
  await run('commit', '-m', 'delete report');
  await run('switch', 'main');
  await write(filename, 'edited on main\n');
  await run('add', '--', filename);
  await run('commit', '-m', 'edit report');

  await assert.rejects(run('merge', '--no-edit', '--', 'topic'));
  assert.equal(await readIntegration(git, root), 'merge');
  assert.deepEqual([...(await readConflictStages(git, root, filename)).keys()], [1, 2]);
  assert.equal((await readConflictStages(git, root, filename + '.other')).size, 0);
  await run('merge', '--abort');
  assert.equal(await readIntegration(git, root), undefined);

  await run('switch', 'topic');
  await assert.rejects(run('rebase', '--merge', '--', 'main'));
  assert.equal(await readIntegration(git, root), 'rebase');
  assert.deepEqual([...(await readConflictStages(git, root, filename)).keys()], [1, 2]);
  await run('rebase', '--abort');
  assert.equal(await readIntegration(git, root), undefined);
  assert.equal((await readConflictStages(git, root, filename)).size, 0);
});

test('an unborn branch can stage and unstage a literal filename and show an empty log', async context => {
  const { root, run, write } = await repository(context);
  assert.deepEqual(await readLog(git, root, {}), { commits: [], hasMore: false });
  const file = '[draft] new.txt';
  await write(file, 'first\n');
  const state = await readRepository(git, root);
  assert.equal(state.head, 'main');
  assert.deepEqual(state.unstaged, [{ status: '?', path: file }]);
  await run('add', '-A', '--', ...stagingPaths(state.unstaged[0]));
  assert.equal((await readRepository(git, root)).staged[0].path, file);
  await run('reset', '-q', '--', file);
  assert.equal((await readRepository(git, root)).unstaged[0].status, '?');
});

test('history paginates and filters branch, message, author and literal paths', async context => {
  const { root, run, write } = await repository(context);
  await write('common.txt', 'base\n');
  await run('add', '.');
  await run('commit', '-m', 'Start');
  const initial = (await run('rev-parse', 'HEAD')).trim();
  await run('switch', '-c', 'work/feature');
  await write('[feature].txt', 'feature\n');
  await run('add', '.');
  await run('commit', '-m', 'Ship [feature]', '-m', 'Some context\n\nMore context.');
  const feature = (await run('rev-parse', 'HEAD')).trim();
  await run('tag', '-a', 'v0.1', '-m', 'First tag');
  await run('switch', 'main');
  await write('main.txt', 'main\n');
  await run('add', '.');
  await run('commit', '-m', 'Main change');
  await run('merge', '--no-edit', 'work/feature');
  const merge = (await run('rev-parse', 'HEAD')).trim();
  const first = await readLog(git, root, {}, 0, 2);
  const second = await readLog(git, root, {}, 2, 2);
  assert.equal(first.commits[0].hash, merge);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  const all = [...first.commits, ...second.commits];
  assert.equal(new Set(all.map(commit => commit.hash)).size, 4);
  assert.equal(all.at(-1).hash, initial);
  assert.deepEqual((await readLog(git, root, { ref: 'refs/heads/work/feature' })).commits.map(commit => commit.hash), [feature, initial]);
  for (const filter of [{ query: 'SHIP [FEATURE]' }, { path: '[feature].txt', author: 'workbench test' }]) {
    assert.deepEqual((await readLog(git, root, filter)).commits.map(commit => commit.hash), [feature]);
  }
  assert.equal((await readLog(git, root, { since: '2099-01-01' })).commits.length, 0);
  const state = await readRepository(git, root);
  assert.equal(state.refs.find(ref => ref.name === 'v0.1').target, feature);
  assert.deepEqual((await readCommit(git, root, initial)).files, [{ status: 'A', path: 'common.txt' }]);
  assert.match((await readCommit(git, root, feature)).message, /Some context\n\nMore context\./);
  const firstParent = await readCommit(git, root, merge);
  const secondParent = await readCommit(git, root, merge, 1);
  assert.equal(firstParent.parents.length, 2);
  assert.equal(secondParent.parent, feature);
  assert.deepEqual(firstParent.files, [{ status: 'A', path: '[feature].txt' }]);
  assert.deepEqual(secondParent.files, [{ status: 'A', path: 'main.txt' }]);
  const graph = layoutGraph(all);
  assert.equal(graph.rows[0].edges.length, 2);
  assert.equal(graph.rows.at(-1).incoming, true);
  assert.equal(graph.rows.at(-1).edges.length, 0);
});

test('branch history marks current branch membership across pages and filters', async context => {
  const { root, run } = await repository(context);
  await run('commit', '--allow-empty', '-m', 'Shared base');
  await run('switch', '-c', 'feature');
  await run('commit', '--allow-empty', '-m', 'Shared feature');
  await run('switch', 'main');
  await run('commit', '--allow-empty', '-m', 'Main work');
  await run('merge', '--no-ff', '--no-edit', 'feature');
  const { headHash } = await readRepository(git, root);
  await run('switch', 'feature');
  await run('commit', '--allow-empty', '-m', 'Feature only');
  await run('switch', 'main');
  const filters = { ref: 'refs/heads/feature', currentBranchHead: headHash };

  const first = await readLog(git, root, filters, 0, 1);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.commits.map(({ subject, inCurrentBranch }) => [subject, inCurrentBranch]), [['Feature only', false]]);
  const second = await readLog(git, root, filters, 1, 2);
  assert.deepEqual(second.commits.map(({ subject, inCurrentBranch }) => [subject, inCurrentBranch]), [
    ['Shared feature', true], ['Shared base', true]
  ]);
  const filtered = await readLog(git, root, { ...filters, firstParent: true, query: 'Shared feature' });
  assert.deepEqual(filtered.commits.map(({ subject, inCurrentBranch }) => [subject, inCurrentBranch]), [['Shared feature', true]]);
});

test('a staged rename keeps both paths and supports further unstaged edits', async context => {
  const { root, run, write } = await repository(context);
  await write('old name.txt', 'original\n');
  await run('add', '.');
  await run('commit', '-m', 'Start');
  await rename(path.join(root, 'old name.txt'), path.join(root, 'new name.txt'));
  await run('add', '-A');
  await write('new name.txt', 'new content after staging\n');
  const state = await readRepository(git, root);
  assert.deepEqual(state.staged, [{ status: 'R', path: 'new name.txt', previous: 'old name.txt' }]);
  assert.deepEqual(state.unstaged, [{ status: 'M', path: 'new name.txt', previous: undefined }]);
  assert.deepEqual(stagingPaths(state.staged[0]), ['old name.txt', 'new name.txt']);
  const stagedPatch = (await readChangePatch(git, root, state.staged[0], true)).toString();
  assert.match(stagedPatch, /rename from old name\.txt/);
  assert.doesNotMatch(stagedPatch, /new content after staging/);
  const workingPatch = (await readChangePatch(git, root, state.unstaged[0], false)).toString();
  assert.match(workingPatch, /^\+new content after staging$/m);
  await run('commit', '-m', 'Rename');
  const hash = (await run('rev-parse', 'HEAD')).trim();
  assert.deepEqual((await readCommit(git, root, hash)).files, [{ status: 'R', previous: 'old name.txt', path: 'new name.txt' }]);
});

test('an untracked binary file exports an applicable patch without changing the index', async context => {
  const { root, run, write } = await repository(context);
  const filename = 'new [draft].bin';
  await write(filename, Buffer.from([0, 128, 255]));
  const [file] = (await readRepository(git, root)).unstaged;
  const patch = await readChangePatch(git, root, file, false);
  assert.match(patch.toString(), /GIT binary patch/);
  assert.equal(await run('ls-files'), '');
  await rm(path.join(root, filename));
  await git(root, ['apply', '--check', '-'], { input: patch });
});

test('a detached HEAD commit remains visible in the all-commits view', async context => {
  const { root, run, write } = await repository(context);
  await run('commit', '--allow-empty', '-m', 'Start');
  await run('switch', '--detach');
  await write('detached.txt', 'detached');
  await run('add', '.');
  await run('commit', '-m', 'Detached work');
  assert.equal((await readRepository(git, root)).head, 'HEAD');
  assert.equal((await readLog(git, root, {})).commits[0].subject, 'Detached work');
});

test('branch prefixes, remote namespaces and flat names form separate collapsible groups', () => {
  const { groupRefs } = require('../media/controls');
  const local = groupRefs([{ name: 'fix/a' }, { name: 'fix/deep/b' }, { name: 'main' }], true, false);
  assert.deepEqual(local.items.map(item => item.label), ['main']);
  const fix = local.folders.get('fix');
  assert.deepEqual(fix.items.map(item => item.label), ['a']);
  assert.deepEqual(fix.folders.get('deep').items.map(item => item.label), ['b']);
  const remote = groupRefs([{ name: 'origin/fix/a' }, { name: 'origin/main' }], false, true);
  assert.deepEqual(remote.folders.get('origin').items.map(item => item.label), ['fix/a', 'main']);
});

test('branch comparison reverses exclusive commits and file changes while worktree comparison includes local files', async context => {
  const { readComparison, readBranchComparison } = require('../src/git');
  const { root, run, write } = await repository(context);
  await write('common.txt', 'initial\n');
  await run('add', '.');
  await run('commit', '-m', 'Start');
  await run('switch', '-c', 'fix/login');
  await write('fix.txt', 'fix\n');
  await run('add', '.');
  await run('commit', '-m', 'Apply fix');
  const feature = (await run('rev-parse', 'HEAD')).trim();
  await run('switch', 'main');
  await write('main.txt', 'main\n');
  await run('add', '.');
  await run('commit', '-m', 'Document change');
  const main = (await run('rev-parse', 'HEAD')).trim();
  const forward = await readBranchComparison(git, root, main, feature);
  const reverse = await readBranchComparison(git, root, feature, main);
  assert.deepEqual(forward.commits.map(commit => commit.hash), [feature]);
  assert.deepEqual(reverse.commits.map(commit => commit.hash), [main]);
  assert.deepEqual(forward.files, [{ status: 'A', path: 'fix.txt' }, { status: 'D', path: 'main.txt' }]);
  assert.deepEqual(reverse.files, [{ status: 'D', path: 'fix.txt' }, { status: 'A', path: 'main.txt' }]);
  await write('local.txt', 'untracked\n');
  const worktree = await readComparison(git, root, 'refs/heads/fix/login', true);
  assert.deepEqual(worktree.files.at(-1), { status: '?', path: 'local.txt' });
});

test('merge patches use the chosen parent and both parents find the merge as a direct child', async context => {
  const { readCommitPatch, findCommitChildren } = require('../src/git');
  const { root, run, write } = await repository(context);
  await write('base.txt', 'base\n');
  await run('add', '.');
  await run('commit', '-m', 'Base');
  const base = (await run('rev-parse', 'HEAD')).trim();
  const rootPatch = (await readCommitPatch(git, root, base, 0)).toString();
  assert.match(rootPatch, /new file mode/);
  assert.match(rootPatch, /\+base/);
  await run('switch', '-c', 'feature');
  await write('feature.txt', 'feature\n');
  await run('add', '.');
  await run('commit', '-m', 'Feature');
  const feature = (await run('rev-parse', 'HEAD')).trim();
  await run('switch', 'main');
  await write('main.txt', 'main\n');
  await run('add', '.');
  await run('commit', '-m', 'Main');
  const main = (await run('rev-parse', 'HEAD')).trim();
  await run('merge', '--no-ff', '--no-edit', 'feature');
  const merge = (await run('rev-parse', 'HEAD')).trim();
  const firstPatch = (await readCommitPatch(git, root, merge, 0)).toString();
  const secondPatch = (await readCommitPatch(git, root, merge, 1)).toString();
  assert.match(firstPatch, /\+feature/);
  assert.doesNotMatch(firstPatch, /main\.txt/);
  assert.match(secondPatch, /\+main/);
  assert.doesNotMatch(secondPatch, /feature\.txt/);
  assert.deepEqual(await findCommitChildren(git, root, feature), [merge]);
  assert.deepEqual(new Set(await findCommitChildren(git, root, base)), new Set([main, feature]));
});

test('log traverses first parents or hides merges and filters with regular expressions', async context => {
  const { root, run } = await repository(context);
  await run('commit', '--allow-empty', '-m', 'Start');
  await run('switch', '-c', 'fix/login');
  await run('commit', '--allow-empty', '-m', 'Fix 123');
  await run('switch', 'main');
  await run('commit', '--allow-empty', '-m', 'Main 456');
  await run('merge', '--no-ff', '--no-edit', 'fix/login');
  assert.deepEqual((await readLog(git, root, {
    ref: 'HEAD', query: '^fix [0-9]+$', regex: true, sort: 'date'
  })).commits.map(commit => commit.subject), ['Fix 123']);
  assert.equal((await readLog(git, root, {
    ref: 'HEAD', query: '^fix [0-9]+$', regex: true, matchCase: true
  })).commits.length, 0);
  assert.equal((await readLog(git, root, { ref: 'HEAD', firstParent: true })).commits.length, 3);
  assert.ok((await readLog(git, root, { ref: 'HEAD', noMerges: true })).commits.every(commit => commit.parents.length < 2));
});


test('my branches require nonempty exclusive commits all authored by the configured user', async context => {
  const { findMyBranches } = require('../src/git');
  const { root, run } = await repository(context);
  await run('commit', '--allow-empty', '-m', 'Base');
  await run('branch', 'unchanged');
  await run('switch', '-c', 'fix/mine');
  await run('commit', '--allow-empty', '-m', 'Mine');
  await run('switch', '-c', 'fix/mixed', 'main');
  await run('-c', 'user.email=other@example.com', 'commit', '--allow-empty', '-m', 'Other');
  await run('commit', '--allow-empty', '-m', 'Mine on top');
  const { refs } = await readRepository(git, root);
  assert.deepEqual(await findMyBranches(git, root, refs, 'test@example.com'), ['refs/heads/fix/mine']);
});

test('a shelf restores only selected files, including their staged and unstaged states', async context => {
  const { readStashes, shelfMessage, restoreShelf } = require('../src/git');
  const { root, run, write } = await repository(context);
  await write('selected.txt', 'base\n');
  await write('other.txt', 'base\n');
  await run('add', '.');
  await run('commit', '-m', 'Base');
  await write('selected.txt', 'selected staged\n');
  await write('other.txt', 'other staged\n');
  await run('add', '.');
  await write('selected.txt', 'selected staged\nselected unstaged\n');
  await write('untracked.txt', 'keep untracked\n');
  await git(root, ['stash', 'push', '-m', shelfMessage('Named shelf', ['selected.txt']),
    '--', ':(literal)selected.txt'], { literalPaths: false });
  const [shelf] = await readStashes(git, root);
  assert.equal(shelf.name, 'Named shelf');
  assert.equal(shelf.shelf, true);
  assert.equal((await run('diff', '--cached', '--name-only')).trim(), 'other.txt');
  assert.match(await run('status', '--short'), /\?\? untracked.txt/);
  assert.deepEqual((await readLog(git, root, {})).commits.map(commit => commit.subject), ['Base']);
  await restoreShelf(git, root, shelf);
  assert.equal((await run('diff', '--cached', '--name-only')).trim(), 'other.txt\nselected.txt');
  assert.equal((await run('diff', '--name-only')).trim(), 'selected.txt');
  assert.match(await run('diff', '--', 'selected.txt'), /selected unstaged/);
  assert.equal((await readStashes(git, root))[0].hash, shelf.hash);
});

test('normal stashes can be distinguished from shelves and preview untracked files', async context => {
  const { readStashes, readStashFiles } = require('../src/git');
  const { root, run, write } = await repository(context);
  await run('commit', '--allow-empty', '-m', 'Base');
  await write('untracked.txt', 'stashed untracked\n');
  await git(root, ['stash', 'push', '--include-untracked', '-m', 'Ordinary'], { literalPaths: false });
  assert.equal(await run('status', '--porcelain'), '');
  const [stash] = await readStashes(git, root);
  assert.equal(stash.shelf, false);
  assert.match(stash.name, /Ordinary/);
  const [file] = await readStashFiles(git, root, stash.hash);
  assert.equal(file.status, '?');
  assert.equal(file.path, 'untracked.txt');
  assert.equal(await run('show', file.after + ':' + file.path), 'stashed untracked\n');
});

test('long graph edges have matching jump arrows without reserving a lane', () => {
  const commits = Array.from({ length: 31 }, (_, index) => ({
    hash: String(index), parents: index < 30 ? [String(index + 1)] : []
  }));
  commits[0].parents.unshift('30');
  const { rows, width } = layoutGraph(commits);
  assert.equal(width, 2);
  assert.equal(rows[0].edges.length, 2);
  assert.ok(rows.every(row => !row.through.length));
  assert.deepEqual(rows[1].arrows.map(arrow => arrow.target), ['30']);
  assert.deepEqual(rows[29].arrows.map(arrow => arrow.target), ['0']);
  assert.equal(rows[1].arrows[0].color, rows[29].arrows[0].color);
  assert.equal(rows[30].incoming, true);
  commits[0].parents[0] = '29';
  const short = layoutGraph(commits);
  assert.equal(short.rows[0].edges.length, 2);
  assert.equal(short.rows[1].arrows.length, 0);
});

test('only offer jumps to unloaded parents when more unfiltered history is available', () => {
  const commits = Array.from({ length: 30 }, (_, index) => ({
    hash: String(index), parents: [String(index + 1)]
  }));
  commits[0].parents.push('older');
  assert.equal(layoutGraph(commits).rows[1].arrows.length, 0);
  const { rows } = layoutGraph(commits, true);
  assert.deepEqual(rows[1].arrows.map(arrow => arrow.target), ['older']);
  assert.equal(rows.at(-1).arrows.length, 0);
});

test('consecutive long edges reuse arrow columns without overlapping', () => {
  const commits = Array.from({ length: 40 }, (_, index) => ({
    hash: String(index), parents: index < 10 ? [String(index + 30)] : []
  }));
  const { rows, width } = layoutGraph(commits);
  assert.equal(width, 3);
  assert.notEqual(rows[1].arrows[0].column, rows[1].edges[0].column);
});
