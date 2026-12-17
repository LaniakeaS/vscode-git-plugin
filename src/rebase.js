const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { objectId, readIntegration } = require('./git');

// Git invokes editors via its shell, including Git for Windows. Only trusted program paths enter the command.
const quote = filename => "'" + filename.split(path.sep).join('/').replaceAll("'", "'\\''") + "'";
const editor = 'ELECTRON_RUN_AS_NODE=1 ' + quote(process.execPath) + ' ' + quote(path.join(__dirname, 'rebase-editor.js'));
const rebaseEditor = editor + ' message';

async function readRebasePlan(git, root, hash) {
  if (!objectId.test(hash)) throw new Error('提交无效。');
  const branch = (await git(root, ['symbolic-ref', '-q', 'HEAD']).catch(error => {
    if (error.code === 1) return '';
    throw error;
  })).trim();
  if (!branch || await readIntegration(git, root)) throw new Error('请在本地分支上完成当前 Git 操作后再变基。');
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
  await git(root, ['merge-base', '--is-ancestor', hash, head]).catch(error => {
    if (error.code === 1) throw new Error('请选择当前分支历史中的提交。');
    throw error;
  });
  const base = (await git(root, ['show', '-s', '--no-show-signature', '--format=%P', hash, '--'])).trim().split(' ')[0];
  const raw = await git(root, ['log', '--reverse', '--topo-order', '--no-show-signature', '-z',
    '--format=%H%x00%P%x00%B', base ? base + '..' + head : head, '--']);
  const fields = raw.split('\0');
  const entries = [];
  let merges = 0;
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [revision, parents, message] = fields.slice(index, index + 3);
    if (parents.includes(' ')) merges++;
    else entries.push({ hash: revision, message: message.trimEnd(), action: 'pick' });
  }
  if (!entries.length) throw new Error('所选范围没有可变基的普通提交。');
  const published = Boolean((await git(root, ['for-each-ref', '--count=1', '--contains=' + hash,
    '--format=%(refname)', 'refs/remotes'])).trim());
  return { hash, head, branch, base, entries, published, merges };
}

function prepareSequence(plan, entries) {
  const remaining = new Map(plan.entries.map(entry => [entry.hash, entry.message]));
  const messages = {};
  const commands = [];
  let previous;
  for (const { hash, action, message } of entries) {
    if (!remaining.has(hash) || !['pick', 'reword', 'squash', 'fixup', 'drop'].includes(action)) {
      throw new Error('变基计划包含无效或重复的提交。');
    }
    const original = remaining.get(hash);
    remaining.delete(hash);
    if (action === 'squash' || action === 'fixup') {
      if (previous === undefined) throw new Error('首个保留的提交不能合并到前一条。');
      if (action === 'squash') previous += '\n\n' + original;
      messages[hash] = previous;
    } else if (action === 'reword') {
      if (typeof message !== 'string' || !message.trim() || message.includes('\0')) throw new Error('提交说明不能为空或包含空字符。');
      messages[hash] = previous = message.trimEnd();
    } else if (action === 'pick') previous = original;
    commands.push(action + ' ' + hash);
  }
  if (remaining.size) throw new Error('变基计划缺少提交。');
  if (!plan.base && previous === undefined) throw new Error('从根提交变基需要保留至少一个提交。');
  return { commands, messages };
}

async function runInteractiveRebase(git, root, data, runGit) {
  const plan = await readRebasePlan(git, root, data.hash);
  if (plan.head !== data.head || plan.branch !== data.branch || plan.base !== data.base || plan.published !== data.published) {
    throw new Error('仓库状态已变化，请重新打开变基计划。');
  }
  const sequence = prepareSequence(plan, data.entries);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'git-workbench-rebase-'));
  try {
    const filename = path.join(directory, 'plan.json');
    await fs.writeFile(filename, JSON.stringify(sequence), { mode: 0o600 });
    return await runGit(['-c', 'rebase.abbreviateCommands=false', '-c', 'rebase.instructionFormat=%s',
      '-c', 'rebase.updateRefs=false', 'rebase', '--interactive', '--no-autosquash', '--no-rebase-merges',
      '--autostash', '--reapply-cherry-picks', plan.base || '--root'], {
      env: { GIT_SEQUENCE_EDITOR: editor + ' sequence', GIT_EDITOR: rebaseEditor, GIT_WORKBENCH_PLAN: filename }
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

module.exports = { readRebasePlan, runInteractiveRebase, rebaseEditor };
