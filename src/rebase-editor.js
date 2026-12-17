// Git editor entry point. Keep pending messages with Git's rebase state across conflicts and restarts.
const fs = require('node:fs');
const path = require('node:path');
const [mode, filename] = process.argv.slice(2);
const directory = mode === 'sequence' ? path.dirname(filename) : path.join(path.dirname(filename), 'rebase-merge');
const messagesFile = path.join(directory, 'git-workbench-messages.json');

if (mode === 'sequence') {
  const { commands, messages } = JSON.parse(fs.readFileSync(process.env.GIT_WORKBENCH_PLAN, 'utf8'));
  const todo = fs.readFileSync(filename, 'utf8').split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  const expected = new Set(commands.map(line => line.split(' ')[1]));
  for (const line of todo) {
    const match = /^pick ([a-f0-9]+)\b/.exec(line);
    const hash = match && [...expected].find(value => value.startsWith(match[1]));
    if (!hash) throw new Error('Git 生成的变基计划与预览不一致，已取消。');
    expected.delete(hash);
  }
  if (expected.size) throw new Error('Git 生成的变基计划缺少提交，已取消。');
  fs.writeFileSync(messagesFile, JSON.stringify(messages), { mode: 0o600 });
  fs.writeFileSync(filename, commands.join('\n') + '\n');
} else if (mode === 'message' && fs.existsSync(messagesFile)) {
  const messages = JSON.parse(fs.readFileSync(messagesFile, 'utf8'));
  const done = fs.readFileSync(path.join(directory, 'done'), 'utf8').trim().split('\n');
  const hash = done.at(-1).split(' ')[1];
  if (Object.hasOwn(messages, hash)) fs.writeFileSync(filename, messages[hash] + '\n');
}
