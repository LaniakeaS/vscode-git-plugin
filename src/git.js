const { execFile } = require('node:child_process');
const { access, lstat, readFile, readlink } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const pageSize = 100;
const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function createGit(executable = 'git') {
  return async (root, args, { onOutput, input, env, literalPaths = true, ...options } = {}) => {
    const execution = exec(executable, ['--no-pager', ...(literalPaths ? ['--literal-pathspecs'] : []), ...args], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env },
      windowsHide: true,
      ...options
    });
    if (input !== undefined) {
      execution.child.stdin.on('error', () => {});
      execution.child.stdin.end(input);
    }
    const { stdout, stderr } = await execution;
    onOutput?.(stdout, stderr);
    return stdout;
  };
}

async function readRepository(git, root) {
  const [head, rawRefs, status, remotes, headHash] = await Promise.all([
    git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(async error => {
      if (error.code === 128) return git(root, ['symbolic-ref', '--short', 'HEAD']);
      throw error;
    }),
    git(root, ['for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)%00%(upstream)%00%(upstream:track)',
      'refs/heads', 'refs/remotes', 'refs/tags']),
    readChanges(git, root),
    git(root, ['remote']),
    git(root, ['rev-parse', '--verify', '-q', 'HEAD']).catch(error => {
      if (error.code === 1) return '';
      throw error;
    })
  ]);
  const refs = rawRefs.trimEnd().split('\n').filter(Boolean).flatMap(line => {
    const [id, target, peeled, symbolic, upstream, track] = line.split('\0');
    if (symbolic) return [];
    const [, namespace, ...segments] = id.split('/');
    return [{
      id, name: segments.join('/'), type: namespace, target: peeled || target, upstream,
      ahead: Number(/ahead (\d+)/.exec(track)?.[1] || 0),
      behind: Number(/behind (\d+)/.exec(track)?.[1] || 0)
    }];
  });
  return { head: head.trim(), headHash: headHash.trim(), refs, hasRemotes: Boolean(remotes.trim()), ...status };
}

async function findMyBranches(git, root, refs, email) {
  if (!email) return [];
  const branches = refs.filter(item => item.type !== 'tags');
  const matches = [];
  const identity = email.toLowerCase();
  let next = 0;
  async function checkBranches() {
    while (next < branches.length) {
      const selected = branches[next++];
      const otherTips = [...new Set(branches.filter(item => item !== selected).map(item => item.target))];
      if (otherTips.includes(selected.target)) continue;
      const revisions = [selected.target, ...otherTips.map(hash => '^' + hash)].join('\n') + '\n';
      const authors = (await git(root, ['log', '--stdin', '--no-show-signature', '--format=%aE', '--'],
        { input: revisions })).trim();
      if (authors && authors.split('\n').every(author => author.toLowerCase() === identity)) matches.push(selected.id);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, branches.length) }, checkBranches));
  return matches;
}

async function readChanges(git, root) {
  const raw = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const fields = raw.split('\0');
  const staged = [];
  const unstaged = [];
  for (let index = 0; index < fields.length && fields[index]; index++) {
    const record = fields[index];
    const [indexStatus, workingStatus] = record;
    const path = record.slice(3);
    const previous = /[RC]/.test(indexStatus + workingStatus) ? fields[++index] : undefined;
    const conflict = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(indexStatus + workingStatus);
    if (conflict) {
      unstaged.push({ status: 'U', path });
    } else if (indexStatus === '?') {
      unstaged.push({ status: '?', path });
    } else {
      if (indexStatus !== ' ') staged.push({ status: indexStatus, path, previous });
      if (workingStatus !== ' ') {
        const workingPrevious = /[RC]/.test(workingStatus) ? previous : undefined;
        unstaged.push({ status: workingStatus, path, previous: workingPrevious });
      }
    }
  }
  return { staged, unstaged };
}

async function changeVersion(git, root, filename) {
  const absolute = path.join(root, filename);
  const entry = await lstat(absolute).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const index = await git(root, ['ls-files', '--stage', '-z', '--', filename]);
  if (!entry) return index + 'missing';
  if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('只能回滚文件或符号链接。');
  const content = entry.isSymbolicLink() ? await readlink(absolute)
    : await git(root, ['hash-object', '--no-filters', '--', filename]);
  return index + entry.mode + ':' + content;
}

async function readIntegration(git, root) {
  const markers = ['rebase-merge', 'rebase-apply/rebasing', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer/todo'];
  const paths = (await git(root, ['rev-parse', ...markers.flatMap(marker => ['--git-path', marker])]))
    .trimEnd().split('\n');
  const present = await Promise.all(paths.map(async filename => {
    try {
      await access(path.resolve(root, filename));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  }));
  if (present[0] || present[1]) return 'rebase';
  if (present[2]) return 'merge';
  if (present[3]) return 'cherry-pick';
  if (present[4]) return 'revert';
  if (present[5]) {
    const todo = await readFile(path.resolve(root, paths[5]), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (/^pick /m.test(todo)) return 'cherry-pick';
    if (/^revert /m.test(todo)) return 'revert';
  }
}

async function readConflictStages(git, root, filename) {
  const output = await git(root, ['ls-files', '--unmerged', '-z', '--', filename]);
  return new Map(output.split('\0').filter(Boolean).flatMap(record => {
    const separator = record.indexOf('\t');
    if (record.slice(separator + 1) !== filename) return [];
    const [mode, hash, stage] = record.slice(0, separator).split(' ');
    return [[Number(stage), { mode, hash }]];
  }));
}

async function readLog(git, root, filters, offset = 0, limit = pageSize, range) {
  const args = ['log', filters.sort === 'date' ? '--date-order' : '--topo-order', '-z', '--use-mailmap', '--no-show-signature',
    '--format=%H%x00%P%x00%aN%x00%aI%x00%s', '--max-count=' + (limit + 1), '--skip=' + offset];
  if (filters.firstParent) args.push('--first-parent');
  if (filters.noMerges) args.push('--no-merges');
  if (filters.query || filters.author) args.push(filters.regex ? '--extended-regexp' : '--fixed-strings');
  if (!filters.matchCase) args.push('--regexp-ignore-case');
  if (filters.query) args.push('--grep=' + filters.query);
  if (filters.author) {
    const author = filters.regex ? filters.author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : filters.author;
    args.push('--author=' + author);
  }
  if (filters.since) args.push('--since-as-filter=' + filters.since + 'T00:00:00');
  if (filters.until) args.push('--until=' + filters.until + 'T23:59:59');
  if (range) {
    args.push(...(Array.isArray(range) ? range : [range]));
  } else if (filters.anchor || filters.ref) {
    if (!filters.anchor && filters.ref === 'HEAD') {
      try {
        await git(root, ['rev-parse', '--verify', 'HEAD']);
      } catch (error) {
        if (error.code === 128) return { commits: [], hasMore: false };
        throw error;
      }
    }
    args.push(filters.anchor || filters.ref);
  } else {
    args.push('--exclude=refs/stash', '--all');
    const head = await git(root, ['rev-parse', '--verify', 'HEAD']).catch(error => {
      if (error.code === 128) return '';
      throw error;
    });
    if (head) args.push(head.trim());
  }
  args.push('--');
  if (filters.path) args.push(filters.path);
  const fields = (await git(root, args)).split('\0');
  const commits = [];
  for (let index = 0; index + 4 < fields.length; index += 5) {
    const [hash, parents, author, date, subject] = fields.slice(index, index + 5);
    commits.push({ hash, parents: parents.split(' ').filter(Boolean), author, date, subject });
  }
  const page = commits.slice(0, limit);
  if (filters.currentBranchHead && page.length) {
    const input = page.map(commit => commit.hash).join('\n') + '\n';
    const outside = await git(root, ['rev-list', '--stdin', '^' + filters.currentBranchHead, '--'], { input });
    const outsideCurrentBranch = new Set(outside.trim().split(/\r?\n/));
    for (const commit of page) commit.inCurrentBranch = !outsideCurrentBranch.has(commit.hash);
  }
  return { commits: page, hasMore: commits.length > limit };
}

function parseChangedFiles(raw) {
  const fields = raw.split('\0');
  const files = [];
  for (let index = 0; index < fields.length && fields[index];) {
    const status = fields[index++][0];
    const firstPath = fields[index++];
    files.push(/[RC]/.test(status)
      ? { status, previous: firstPath, path: fields[index++] }
      : { status, path: firstPath });
  }
  return files;
}

async function readCommitMetadata(git, root, hash) {
  const raw = await git(root, ['show', '--no-show-signature', '--no-patch',
    '--format=format:%P%x00%aN%x00%aE%x00%aI%x00%B', hash, '--']);
  const [parentList, author, email, date, message] = raw.split('\0');
  const parents = parentList.split(' ').filter(Boolean);
  return { hash, author, email, date, message: message.trimEnd(), parents };
}

async function readCommit(git, root, hash, parentIndex = 0) {
  const detail = await readCommitMetadata(git, root, hash);
  const { parents } = detail;
  if (!Number.isInteger(parentIndex) || parentIndex < 0 || parentIndex >= Math.max(1, parents.length)) {
    throw new Error('所选父提交无效。');
  }
  const parent = parents[parentIndex];
  const args = parent
    ? ['diff', '--name-status', '-z', '-M', parent, hash, '--']
    : ['diff-tree', '--root', '--no-commit-id', '-r', '--name-status', '-z', '-M', hash, '--'];
  const files = parseChangedFiles(await git(root, args));
  return { ...detail, parentIndex, parent, files };
}

async function readComparison(git, root, revision, working) {
  const before = (await git(root, ['rev-parse', '--verify', revision + '^{commit}'])).trim();
  const after = working ? ':working' : (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  const args = ['diff', '--name-status', '-z', '-M', before, ...(working ? [] : [after]), '--'];
  const files = parseChangedFiles(await git(root, args));
  if (working) {
    const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
    const untrackedPaths = new Set(untracked.split('\0').filter(Boolean));
    for (const file of files) {
      if (file.status === 'D' && untrackedPaths.has(file.path)) file.status = 'M';
    }
    const paths = new Set(files.flatMap(file => [file.path, file.previous]));
    files.push(...[...untrackedPaths].filter(file => !paths.has(file))
      .map(path => ({ status: '?', path })));
    return { before, after, files };
  }
  const counts = await git(root, ['rev-list', '--left-right', '--count', before + '...' + after]);
  const [selectedOnly, currentOnly] = counts.trim().split(/\s+/).map(Number);
  return { before, after, files, selectedOnly, currentOnly };
}

async function readBranchComparison(git, root, before, after, offset = 0) {
  const log = readLog(git, root, {}, offset, pageSize, before + '..' + after);
  if (offset) return log;
  const [page, files] = await Promise.all([log, readRevisionFiles(git, root, before, after)]);
  return { ...page, files };
}

async function readRevisionFiles(git, root, before, after) {
  return parseChangedFiles(await git(root, ['diff', '--name-status', '-z', '-M', before, after, '--']));
}

async function readFileHistory(git, root, cursor, limit = pageSize) {
  const entries = [];
  let next = cursor;
  while (next && entries.length < limit) {
    const { hash, path: filename, offset = 0 } = next;
    if (!objectId.test(hash) || !filename || !Number.isSafeInteger(offset) || offset < 0) throw new Error('文件历史参数无效。');
    const raw = await git(root, ['log', '--topo-order', '--no-show-signature', '--no-renames',
      '--diff-merges=first-parent', '--name-status', '-z', '--format=%H%x00%P%x00%aN%x00%aI%x00%s',
      '--skip=' + offset, '--max-count=' + (limit - entries.length + 1), hash, '--', filename]);
    const fields = raw.split('\0');
    next = undefined;
    let skipped = offset;
    for (let index = 0; index + 4 < fields.length;) {
      if (entries.length === limit) {
        next = { hash, path: filename, offset: skipped };
        break;
      }
      const [revision, parents, author, date, subject] = fields.slice(index, index + 5);
      index += 5;
      const status = fields[index]?.startsWith('\n') ? fields[index].trim() : 'M';
      if (fields[index]?.startsWith('\n')) index += 2;
      const entry = { hash: revision, author, date, subject, status, path: filename };
      entries.push(entry);
      skipped++;
      if (status !== 'A') continue;
      // Follow the old name from its parent only. Earlier uses of the new name are unrelated.
      for (const parent of parents.split(' ').filter(Boolean)) {
        const files = await readRevisionFiles(git, root, parent, revision);
        const rename = files.find(file => file.path === filename && file.status === 'R');
        if (rename) {
          Object.assign(entry, rename);
          next = { hash: parent, path: rename.previous };
          break;
        }
      }
      break;
    }
  }
  return { entries, next };
}

async function batchArguments(git, root, action, hashes) {
  if (!Array.isArray(hashes) || hashes.length < 2 || hashes.some(hash => !objectId.test(hash)) ||
      new Set(hashes).size !== hashes.length) throw new Error('请选择多个不同的提交。');
  const records = await git(root, ['rev-list', '--parents', '--no-walk=unsorted', '--stdin'], {
    input: hashes.join('\n') + '\n'
  });
  const parents = records.trim().split('\n').map(line => line.split(' '));
  if (parents.length !== hashes.length || parents.some(([hash], index) => hash !== hashes[index])) {
    throw new Error('请选择有效的提交。');
  }
  if (parents.some(record => record.length > 2)) throw new Error('合并提交需要单独选择父提交，请单独操作。');
  return action === 'cherryPick' ? ['cherry-pick', '--no-edit', ...hashes.slice().reverse()]
    : ['revert', '--no-edit', ...hashes];
}

const patchFlags = ['--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv',
  '--src-prefix=a/', '--dst-prefix=b/', '-M'];

async function readCommitPatch(git, root, hash, parentIndex) {
  const { parents } = await readCommitMetadata(git, root, hash);
  const parent = parents[parentIndex];
  if (parents.length && !parent) throw new Error('所选父提交无效。');
  const args = parent ? ['diff', ...patchFlags, parent, hash, '--']
    : ['diff-tree', '--root', '--no-commit-id', '-r', '-p', ...patchFlags, hash, '--'];
  return git(root, args, { encoding: 'buffer' });
}

async function readChangePatch(git, root, file, staged) {
  const options = { encoding: 'buffer' };
  if (file.status === '?') {
    try {
      return await git(root, ['diff', '--no-index', ...patchFlags, '--', '/dev/null', file.path], options);
    } catch (error) {
      if (error.code === 1 && error.stdout.length && !error.stderr.length) return error.stdout;
      throw error;
    }
  }
  return git(root, ['diff', ...patchFlags, ...(staged ? ['--cached'] : []), '--', ...stagingPaths(file)], options);
}

async function findCommitChildren(git, root, hash) {
  const raw = await git(root, ['log', '--all', 'HEAD', '--no-show-signature',
    '--ancestry-path=' + hash, '--format=%H %P', '^' + hash, '--']);
  return raw.trim().split('\n').flatMap(line => {
    const [child, ...parents] = line.split(' ');
    return parents.includes(hash) ? [child] : [];
  });
}

const shelfPrefix = '[Git Workbench Shelf] ';

function shelfMessage(name, paths) {
  return shelfPrefix + Buffer.from(JSON.stringify({ name, paths })).toString('base64url');
}

async function readStashes(git, root) {
  const raw = await git(root, ['stash', 'list', '-z', '--format=%gd%x00%H%x00%aI%x00%gs']);
  const fields = raw.split('\0');
  const stashes = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [selector, hash, date, subject] = fields.slice(index, index + 4);
    const marker = subject.indexOf(shelfPrefix);
    let metadata;
    if (marker > -1) {
      try {
        const decoded = JSON.parse(Buffer.from(subject.slice(marker + shelfPrefix.length), 'base64url').toString());
        if (typeof decoded.name === 'string' && Array.isArray(decoded.paths) && decoded.paths.every(file => typeof file === 'string')) {
          metadata = decoded;
        }
      } catch {
        // Ordinary stash descriptions can also contain the shelf prefix.
      }
    }
    stashes.push({ selector, hash, date, name: metadata?.name || subject, shelf: Boolean(metadata), paths: metadata?.paths });
  }
  return stashes;
}

async function readStashFiles(git, root, hash) {
  const detail = await readCommit(git, root, hash);
  const files = detail.files.map(file => ({ ...file, before: detail.parent, after: hash }));
  if (detail.parents[2]) {
    const raw = await git(root, ['ls-tree', '-r', '-z', '--name-only', detail.parents[2]]);
    for (const path of raw.split('\0').filter(Boolean)) {
      files.push({ status: '?', path, after: detail.parents[2] });
    }
  }
  return files;
}

async function restoreShelf(git, root, shelf) {
  const patch = revision => git(root, ['diff', '--binary', '--full-index', '--no-color', '--no-ext-diff',
    '--no-renames', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', shelf.hash + '^1', revision, '--',
    ...shelf.paths], { encoding: 'buffer' });
  const [staged, working] = await Promise.all([patch(shelf.hash + '^2'), patch(shelf.hash)]);
  const apply = (patch, flags) => {
    if (!patch.length) return;
    return git(root, ['apply', '--whitespace=nowarn', ...flags, '-'], { input: patch });
  };

  await Promise.all([apply(staged, ['--cached', '--check']), apply(working, ['--check'])]);
  await apply(staged, ['--cached']);
  try {
    await apply(working, []);
  } catch (error) {
    try {
      await apply(staged, ['--cached', '--reverse']);
    } catch {
      throw new Error('工作区恢复失败，暂存区已有并发改动。搁置快照仍保留，请检查暂存区。', { cause: error });
    }
    throw error;
  }
}

function stagingPaths(file) {
  return file.status === 'R' && file.previous ? [file.previous, file.path] : [file.path];
}

module.exports = { createGit, readRepository, readChanges, readIntegration, readConflictStages, readLog, readCommit, readComparison, readBranchComparison, readRevisionFiles,
  readCommitMetadata, readCommitPatch, readChangePatch, findCommitChildren, findMyBranches, readStashes, readStashFiles,
  shelfMessage, restoreShelf, stagingPaths, changeVersion, batchArguments, readFileHistory, pageSize, objectId };
