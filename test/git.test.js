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

test('a long edge across pages returns to its original child instead of the first commit', () => {
  const commits = Array.from({ length: 260 }, (_, index) => ({
    hash: String(index), parents: index < 259 ? [String(index + 1)] : []
  }));
  commits[25].parents.push('220');
  const firstPage = layoutGraph(commits.slice(0, 100), true);
  const [down] = firstPage.rows[26].arrows;
  assert.equal(down.target, '220');
  const { rows } = layoutGraph(commits);
  const [up] = rows[219].arrows;
  assert.equal(up.target, '25');
  assert.equal(up.up, true);
});

test('consecutive long edges reuse arrow columns without overlapping', () => {
  const commits = Array.from({ length: 40 }, (_, index) => ({
    hash: String(index), parents: index < 10 ? [String(index + 30)] : []
  }));
  const { rows, width } = layoutGraph(commits);
  assert.equal(width, 3);
  assert.notEqual(rows[1].arrows[0].column, rows[1].edges[0].column);
});

test('rollback snapshots detect concurrent edits with the same status and index changes', async context => {
  const { root, run, write } = await repository(context);
  const { changeVersion } = require('../src/git');
  const filename = '[draft].txt';
  await write(filename, 'base');
  await run('add', '--', filename);
  await run('commit', '-m', 'base');
  await write(filename, 'work');
  const original = await changeVersion(git, root, filename);
  assert.equal(await changeVersion(git, root, filename), original);
  await write(filename, 'edit');
  assert.notEqual(await changeVersion(git, root, filename), original);
  await run('add', '--', filename);
  await write(filename, 'work');
  assert.notEqual(await changeVersion(git, root, filename), original);
  await rm(path.join(root, filename));
  const missing = await changeVersion(git, root, filename);
  assert.equal(await changeVersion(git, root, filename), missing);
  assert.notEqual(missing, original);
});

for (const operation of ['cherry-pick', 'revert']) {
  test(operation + ' remains active after resolving a conflict until continued or aborted', async context => {
    const { root, run, write } = await repository(context);
    await write('file', 'base');
    await run('add', 'file');
    await run('commit', '-m', 'base');
    await run('switch', '-c', 'topic');
    await write('file', 'target');
    await run('commit', '-am', 'target');
    await run('switch', 'main');
    await write('file', 'local');
    await run('commit', '-am', 'local');
    for (const step of ['--abort', '--continue']) {
      await assert.rejects(run(operation, '--no-edit', 'topic'));
      assert.equal(await readIntegration(git, root), operation);
      await write('file', 'resolved');
      await run('add', 'file');
      assert.equal(await readIntegration(git, root), operation);
      await git(root, [operation, step], { env: { GIT_EDITOR: 'true' } });
      assert.equal(await readIntegration(git, root), undefined);
      assert.equal(await run('show', 'HEAD:file'), step === '--abort' ? 'local' : 'resolved');
    }
  });
}

test('stage, unstage and roll back selected lines across hunks without touching other edits', async context => {
  const { readPartial, selectedPatch } = require('../src/partial');
  const { root, run, write } = await repository(context);
  const filename = '[partial] 变更.txt';
  const base = Array.from({ length: 22 }, (_, index) => 'line ' + index).join('\n');
  const edited = 'first\n' + base.replace('line 12', 'middle').replace('line 21', 'last');
  await write(filename, base);
  await run('add', '--', filename);
  await run('commit', '-m', 'base');
  await write(filename, edited);
  const apply = async (action, choose) => {
    const staged = action === 'unstage';
    const file = (await readRepository(git, root))[staged ? 'staged' : 'unstaged'][0];
    const diff = await readPartial(git, root, file, staged);
    const ids = diff.hunks.flatMap(hunk => hunk.lines.filter(line => choose(line, hunk)).map(line => line.id));
    const patch = selectedPatch(diff, ids, action !== 'stage');
    await git(root, ['apply', ...(action === 'rollback' ? [] : ['--cached']), '--whitespace=nowarn', '-'], { input: patch });
  };
  await apply('stage', line => ['+first', '-line 21', '+last'].includes(line.text));
  assert.equal(await run('show', ':' + filename), 'first\n' + base.replace('line 21', 'last'));
  await apply('unstage', line => line.text === '+first');
  assert.equal(await run('show', ':' + filename), base.replace('line 21', 'last'));
  await apply('rollback', line => ['-line 12', '+middle'].includes(line.text));
  assert.equal(await require('node:fs/promises').readFile(path.join(root, filename), 'utf8'), 'first\n' + base.replace('line 21', 'last'));
  assert.equal(await run('show', ':' + filename), base.replace('line 21', 'last'));
});

test('partial additions and deletions respect missing paths and reject invalid selections', async context => {
  const { readPartial, selectedPatch } = require('../src/partial');
  const { root, run, write } = await repository(context);
  const filename = 'added.txt';
  await write(filename, 'one\ntwo\nthree\n');
  const partial = async staged => {
    const state = await readRepository(git, root);
    return readPartial(git, root, (staged ? state.staged : state.unstaged)[0], staged);
  };
  const changes = await partial(false);
  assert.throws(() => selectedPatch(changes, [999], false));
  await git(root, ['apply', '--cached', '-'], { input: selectedPatch(changes, [1], false) });
  assert.equal(await run('show', ':' + filename), 'two\n');
  await git(root, ['apply', '--cached', '-'], { input: selectedPatch(await partial(true), [0], true) });
  assert.equal(await run('ls-files'), '');
  await run('add', '--', filename);
  await run('commit', '-m', 'create');
  await rm(path.join(root, filename));
  await git(root, ['apply', '-'], { input: selectedPatch(await partial(false), [1], true) });
  assert.equal(await require('node:fs/promises').readFile(path.join(root, filename), 'utf8'), 'two\n');
});

test('batch operations pick oldest first, revert newest first, and reject duplicates and merges', async context => {
  const { batchArguments } = require('../src/git');
  const { root, run, write } = await repository(context);
  await run('commit', '--allow-empty', '-m', 'base');
  await run('switch', '-c', 'feature');
  const commits = [];
  for (const content of ['first', 'second']) {
    await write('story', content);
    await run('add', 'story');
    await run('commit', '-m', content);
    commits.unshift((await run('rev-parse', 'HEAD')).trim());
  }
  await run('switch', 'main');
  await run('commit', '--allow-empty', '-m', 'diverge');
  await run(...await batchArguments(git, root, 'cherryPick', commits));
  assert.equal(await run('show', 'HEAD:story'), 'second');
  const picked = (await run('log', '-2', '--format=%H')).trim().split('\n');
  await run(...await batchArguments(git, root, 'revert', picked));
  assert.equal(await run('ls-files'), '');
  await assert.rejects(batchArguments(git, root, 'revert', [picked[0], picked[0]]));
  await run('merge', '--no-ff', '--no-edit', 'feature');
  const merge = (await run('rev-parse', 'HEAD')).trim();
  await assert.rejects(batchArguments(git, root, 'revert', [merge, ...picked]), /合并/);
});

test('file history follows renames across pages, includes edits and stops at same-name recreation', async context => {
  const { readFileHistory } = require('../src/git');
  const { root, run, write } = await repository(context);
  await write('old [1]', 'original');
  await run('add', '.');
  await run('commit', '-m', 'original');
  await run('mv', 'old [1]', 'middle');
  await run('commit', '-m', 'rename once');
  await write('old [1]', 'different');
  await run('add', '.');
  await run('commit', '-m', 'unrelated');
  await run('mv', 'middle', 'new.txt');
  await run('commit', '-m', 'rename twice');
  await write('new.txt', 'edited');
  await run('commit', '-am', 'edit');
  const head = (await run('rev-parse', 'HEAD')).trim();
  const page = await readFileHistory(git, root, { path: 'new.txt', hash: head }, 2);
  assert.deepEqual(page.entries.map(entry => entry.subject), ['edit', 'rename twice']);
  assert.equal(page.entries[1].previous, 'middle');
  const next = await readFileHistory(git, root, page.next, 2);
  assert.deepEqual(next.entries.map(entry => entry.path), ['middle', 'old [1]']);
  assert.equal(next.next, undefined);
  const separate = await readFileHistory(git, root, { path: 'old [1]', hash: head });
  assert.deepEqual(separate.entries.map(entry => entry.subject), ['unrelated']);
});

test('interactive rebase rewrites messages, squashes, fixes up, drops and reorders from the root', async context => {
  const { readRebasePlan, runInteractiveRebase } = require('../src/rebase');
  const { root, run, write } = await repository(context);
  for (const name of ['one', 'two', 'three', 'four', 'five', 'six']) {
    await write(name, name);
    await run('add', name);
    await run('commit', '-m', name);
  }
  const first = (await run('rev-list', '--max-parents=0', 'HEAD')).trim();
  const plan = await readRebasePlan(git, root, first);
  const [one, two, three, four, five, six] = plan.entries;
  const entries = [{ ...one, action: 'reword', message: 'title\n\nbody' },
    { ...two, action: 'squash' }, { ...three, action: 'fixup' }, { ...four, action: 'drop' },
    six, { ...five, action: 'reword', message: 'new five\n\n说明' }];
  const execute = args => runInteractiveRebase(git, root, args, (params, options) => git(root, params, options));
  await assert.rejects(execute({ ...plan, entries: entries.slice(1) }));
  await assert.rejects(execute({ ...plan, entries: [{ ...one, action: 'exec' }, ...entries.slice(1)] }));
  await assert.rejects(execute({ ...plan, entries: [{ ...one, action: 'fixup' }, ...entries.slice(1)] }));
  await execute({ ...plan, entries });
  assert.deepEqual((await run('log', '--reverse', '--format=%s')).trim().split('\n'), ['title', 'six', 'new five']);
  assert.equal((await run('log', '-1', '--format=%B', 'HEAD~2')).trim(), 'title\n\nbody\n\ntwo');
  assert.equal((await run('log', '-1', '--format=%B')).trim(), 'new five\n\n说明');
  assert.equal(await run('ls-files', 'four'), '');
  assert.equal(await run('show', 'HEAD:three'), 'three');
  await assert.rejects(execute(plan), /变化|当前分支/);
});

test('interactive rebase can continue after a conflict and use pending reword messages', async context => {
  const { readRebasePlan, runInteractiveRebase, rebaseEditor } = require('../src/rebase');
  const { root, run, write } = await repository(context);
  for (const name of ['base', 'first', 'second', 'third']) {
    await write('text', name);
    await run('add', 'text');
    await run('commit', '-m', name);
  }
  const plan = await readRebasePlan(git, root, (await run('rev-parse', 'HEAD~2')).trim());
  plan.entries[0].action = 'drop';
  plan.entries[2].action = 'reword';
  plan.entries[2].message = 'changed after conflict';
  await assert.rejects(runInteractiveRebase(git, root, plan, (args, options) => git(root, args, options)));
  assert.equal(await readIntegration(git, root), 'rebase');
  await write('text', 'second');
  await run('add', 'text');
  await git(root, ['rebase', '--continue'], { env: { GIT_EDITOR: rebaseEditor } });
  assert.equal(await readIntegration(git, root), undefined);
  assert.equal((await run('log', '-1', '--format=%s')).trim(), 'changed after conflict');
});

test('push preview shows only outgoing commits and their net file diff, including new branches and divergence', async context => {
  const { resolvePush, readOutgoing } = require('../src/push');
  const { root, run, write } = await repository(context);
  const remote = await mkdtemp(path.join(os.tmpdir(), 'git-wb-bare-'));
  context.after(() => rm(remote, { recursive: true, force: true }));
  await git(remote, ['init', '--bare']);
  await run('remote', 'add', 'origin', remote);
  await write('readme', 'initial');
  await run('add', 'readme');
  await run('commit', '-m', 'initial');
  const first = await resolvePush(git, root);
  assert.equal(first.setup, true);
  assert.deepEqual((await readOutgoing(git, root, first)).files, [{ path: 'readme', status: 'A' }]);
  await run('push', '-u', 'origin', 'main:trunk');
  const upToDate = await resolvePush(git, root);
  assert.equal(upToDate.destination, 'trunk');
  assert.equal((await readOutgoing(git, root, upToDate)).commits.length, 0);
  await run('switch', '-c', 'feature');
  await write('readme', 'changes');
  await run('commit', '-am', 'changed');
  const feature = await resolvePush(git, root);
  const outgoing = await readOutgoing(git, root, feature);
  assert.deepEqual(outgoing.commits.map(commit => commit.subject), ['changed']);
  assert.equal(outgoing.files[0].status, 'M');
  await run('switch', 'main');
  await run('commit', '--allow-empty', '-m', 'new');
  await run('update-ref', 'refs/remotes/origin/trunk', 'feature');
  const diverged = await resolvePush(git, root);
  assert.notEqual(diverged.hash, upToDate.hash);
  assert.equal((await readOutgoing(git, root, diverged)).diverged, true);
  await run('config', 'remote.origin.push', 'refs/heads/*:refs/heads/review/*');
  assert.equal((await resolvePush(git, root, 'refs/heads/main')).destination, 'review/main');
});

test('a batch cherry-pick can skip a conflicting commit and continue the remaining sequence', async context => {
  const { batchArguments } = require('../src/git');
  const { root, run, write } = await repository(context);
  await write('conflict', 'base');
  await run('add', '.');
  await run('commit', '-m', 'base');
  await run('switch', '-c', 'topic');
  for (const file of ['first', 'conflict', 'last']) {
    await write(file, 'new ' + file);
    await run('add', file);
    await run('commit', '-m', file);
  }
  const hashes = (await run('log', '-3', '--format=%H')).trim().split('\n');
  await run('switch', 'main');
  await write('conflict', 'main');
  await run('commit', '-am', 'local');
  const args = await batchArguments(git, root, 'cherryPick', hashes);
  await assert.rejects(run(...args));
  assert.equal(await readIntegration(git, root), 'cherry-pick');
  await run('cherry-pick', '--skip');
  assert.equal(await readIntegration(git, root), undefined);
  assert.equal(await run('show', 'HEAD:conflict'), 'main');
  assert.deepEqual((await run('log', '-2', '--format=%s')).trim().split('\n'), ['last', 'first']);
});

test('file history retains a manual merge resolution and its earlier renamed path', async context => {
  const { readFileHistory } = require('../src/git');
  const { root, run, write } = await repository(context);
  await write('old', 'base');
  await run('add', '.');
  await run('commit', '-m', 'base');
  await run('mv', 'old', 'current');
  await run('commit', '-m', 'rename');
  await run('switch', '-c', 'topic');
  await write('current', 'topic');
  await run('commit', '-am', 'topic');
  await run('switch', 'main');
  await write('current', 'main');
  await run('commit', '-am', 'main');
  await assert.rejects(run('merge', '--no-edit', 'topic'));
  await write('current', 'combined');
  await run('commit', '-am', 'resolved');
  const hash = (await run('rev-parse', 'HEAD')).trim();
  const history = await readFileHistory(git, root, { hash, path: 'current' });
  assert.deepEqual(history.entries.map(item => item.subject), ['resolved', 'topic', 'main', 'rename', 'base']);
  assert.equal(history.entries.at(-1).path, 'old');
});

test('partial selection rejects binary content and detects a stale preview', async context => {
  const { readPartial } = require('../src/partial');
  const { root, run, write } = await repository(context);
  await write('test', 'base\n');
  await run('add', 'test');
  await run('commit', '-m', 'base');
  await write('test', 'changed\n');
  const file = (await readRepository(git, root)).unstaged[0];
  const preview = await readPartial(git, root, file, false);
  await write('test', 'different\n');
  assert.notEqual((await readPartial(git, root, file, false)).version, preview.version);
  await write('test', Buffer.from([0, 3, 7]));
  await assert.rejects(readPartial(git, root, file, false), /文本/);
});

test('inline diff separates nearby blocks in one Git hunk and toggles them without losing staged lines', async context => {
  const { readInlineDiff, selectedPatch } = require('../src/partial');
  const { root, run, write } = await repository(context);
  const filename = 'changes [1].txt';
  await write(filename, 'top\nbefore\nunchanged\nother\nend\n');
  await run('add', filename);
  await run('commit', '-m', 'base');
  await write(filename, 'top\nafter\nunchanged\nother\nend\n');
  await run('add', filename);
  const working = 'top\nafter\nunchanged\nnext\nend\n';
  await write(filename, working);
  const diff = await readInlineDiff(git, root, await readRepository(git, root), filename, false);
  assert.equal(diff.blocks.length, 2);
  assert.deepEqual(diff.included, diff.blocks[0]);
  const included = new Set(diff.included);
  const toggle = async (ids, checked) => {
    const patch = selectedPatch(diff, ids, !checked, included);
    await git(root, ['apply', '--cached', '-'], { input: patch });
    for (const id of ids) checked ? included.add(id) : included.delete(id);
  };
  await toggle(diff.blocks[1], true);
  assert.equal(await run('show', ':' + filename), working);
  await toggle(diff.blocks[0], false);
  assert.equal(await run('show', ':' + filename), 'top\nbefore\nunchanged\nnext\nend\n');
  await toggle(diff.blocks[0], true);
  await toggle(diff.blocks[1], false);
  assert.equal(await run('show', ':' + filename), 'top\nafter\nunchanged\nother\nend\n');
  assert.equal(await require('node:fs/promises').readFile(path.join(root, filename), 'utf8'), working);
});

test('overlapping staged and working changes keep the original index as the unchecked version', async context => {
  const { readInlineDiff, selectedPatch } = require('../src/partial');
  const { root, run, write } = await repository(context);
  await write('text', 'old');
  await run('add', 'text');
  await run('commit', '-m', 'base');
  await write('text', 'index');
  await run('add', 'text');
  await write('text', 'local');
  const diff = await readInlineDiff(git, root, await readRepository(git, root), 'text', false);
  assert.equal(diff.blocks.length, 1);
  assert.equal(diff.left, '暂存区');
  const ids = diff.blocks[0];
  await git(root, ['apply', '--cached', '-'], { input: selectedPatch(diff, ids, false, new Set()) });
  assert.equal(await run('show', ':text'), 'local');
  await git(root, ['apply', '--cached', '-'], { input: selectedPatch(diff, ids, true, new Set(ids)) });
  assert.equal(await run('show', ':text'), 'index');
});

test('a single addition next to an unterminated last line can be checked and unchecked', async context => {
  const { readInlineDiff, selectedPatch } = require('../src/partial');
  const { root, run, write } = await repository(context);
  await write('text', 'before');
  await run('add', 'text');
  await run('commit', '-m', 'base');
  await write('text', 'after');
  const diff = await readInlineDiff(git, root, await readRepository(git, root), 'text', false);
  const added = diff.blocks[0][1];
  await git(root, ['apply', '--cached', '-'], { input: selectedPatch(diff, [added], false, new Set()) });
  assert.equal(await run('show', ':text'), 'before\nafter');
  await git(root, ['apply', '--cached', '-'], { input: selectedPatch(diff, [added], true, new Set([added])) });
  assert.equal(await run('show', ':text'), 'before');
});

test('a staged rename still allows a working edit on the destination to be checked', async context => {
  const { readInlineDiff, selectedPatch } = require('../src/partial');
  const { root, run, write } = await repository(context);
  await write('old', 'first\nsecond\nthird\n');
  await run('add', 'old');
  await run('commit', '-m', 'base');
  await run('mv', 'old', 'new');
  await write('new', 'first\nupdated\nthird\n');
  const diff = await readInlineDiff(git, root, await readRepository(git, root), 'new', false);
  assert.equal(diff.left, '暂存区');
  await git(root, ['apply', '--cached', '-'], { input: selectedPatch(diff, diff.blocks[0], false, new Set()) });
  assert.equal(await run('show', ':new'), 'first\nupdated\nthird\n');
  assert.equal(await run('ls-files'), 'new\n');
});

test('native diff controls follow the editable line numbers and show the real index selection', async context => {
  const { readInlineDiff, nativeBlocks } = require('../src/partial');
  const { root, write, run } = await repository(context);
  await write('sample.ts', 'a\nb\nc\nd\ne\nf\n');
  await run('add', 'sample.ts');
  await run('commit', '-m', 'base');
  await write('sample.ts', 'a\nb1\nb2\nc\nd\ne\nf\n');
  await run('add', 'sample.ts');
  await write('sample.ts', 'a\nb1\nb2\nc\ne\nf\ng\n');
  const diff = await readInlineDiff(git, root, await readRepository(git, root), 'sample.ts', false);
  assert.deepEqual(nativeBlocks(diff), [
    { line: 1, checked: true, partial: false },
    { line: 4, checked: false, partial: false },
    { line: 6, checked: false, partial: false }
  ]);
  diff.included = [diff.blocks[0][0]];
  assert.deepEqual(nativeBlocks(diff)[0], { line: 1, checked: false, partial: true });
});
