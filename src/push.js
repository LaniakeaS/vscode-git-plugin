const { createHash } = require('node:crypto');
const { readLog, readRevisionFiles } = require('./git');

async function resolvePush(git, root, ref, chooseRemote) {
  const source = ref || (await git(root, ['rev-parse', '--symbolic-full-name', 'HEAD'])).trim();
  if (!source.startsWith('refs/heads/')) throw new Error('请选择要推送的本地分支。');
  const format = '%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(push:remotename)%00%(push:remoteref)';
  const [record, listing] = await Promise.all([
    git(root, ['for-each-ref', '--format=' + format, '--', source]),
    git(root, ['remote'])
  ]);
  const [id, hash, upstream, tracked, pushRemote, pushRef] = record.trimEnd().split('\0');
  if (id !== source) throw new Error('该分支不存在或还没有提交。');
  const remotes = listing.trim().split('\n').filter(Boolean);
  if (!remotes.length) throw new Error('请先配置远程仓库。');
  let remote = pushRemote || upstream;
  if (!remote || remote === '.') remote = remotes.length === 1 ? remotes[0] : await chooseRemote(remotes);
  if (!remote) return;
  if (!remotes.includes(remote)) throw new Error('推送远程已变化，请重新选择。');
  const branch = source.slice('refs/heads/'.length);
  const target = pushRef || (remote === upstream && tracked) || source;
  if (!target.startsWith('refs/heads/')) throw new Error('此推送目标不是远程分支，不能按分支预览。');
  const destination = target.slice('refs/heads/'.length);
  const trackingRef = 'refs/remotes/' + remote + '/' + destination;
  const before = (await git(root, ['rev-parse', '--verify', '-q', '--end-of-options', trackingRef]).catch(error => {
    if (error.code === 1) return '';
    throw error;
  })).trim();
  const urls = await git(root, ['remote', 'get-url', '--push', '--all', remote]);
  const urlKey = createHash('sha256').update(urls).digest('hex');
  return { source, branch, remote, destination, hash, before, setup: !upstream, urlKey };
}

async function readOutgoing(git, root, target, offset = 0) {
  const { hash, before, remote } = target;
  const range = before ? [before + '..' + hash] : [hash, '--not', '--remotes=' + remote];
  const { commits, hasMore } = await readLog(git, root, {}, offset, 1000, range);
  if (offset) return { commits, hasMore };
  let base = before;
  let diverged = false;
  if (before && before !== hash) {
    base = (await git(root, ['merge-base', hash, before]).catch(error => {
      if (error.code === 1) return '';
      throw error;
    })).trim();
    diverged = base !== before;
  } else if (!before) {
    const boundary = await git(root, ['rev-list', '--boundary', ...range, '--']);
    base = boundary.split('\n').find(line => line.startsWith('-'))?.slice(1);
  }
  let files = [];
  if (commits.length) {
    if (!base) base = (await git(root, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
    files = await readRevisionFiles(git, root, base, hash);
  }
  return { commits, files, hasMore, base, diverged };
}

module.exports = { resolvePush, readOutgoing };
