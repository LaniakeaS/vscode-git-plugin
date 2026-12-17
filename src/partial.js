const { createHash } = require('node:crypto');
const { readChangePatch, changeVersion } = require('./git');

class UnsupportedDiff extends Error {}

async function readPartial(git, root, file, staged, versionKey) {
  if (!['?', 'A', 'M', 'D', 'R'].includes(file.status)) throw new UnsupportedDiff('此改动不能按行处理。');
  const before = versionKey ?? await changeVersion(git, root, file.path);
  const patch = await readChangePatch(git, root, file, staged);
  const text = patch.toString('utf8');
  if (!Buffer.from(text).equals(patch) || /^GIT binary patch$|^(?:index .* |.*mode )(?:120000|160000)$/m.test(text)) {
    throw new UnsupportedDiff('按行操作仅支持 UTF-8 文本文件。');
  }
  const hunks = [];
  let hunk;
  let changes = 0;
  for (const line of text.split('\n')) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match) {
      hunk = {
        title: line, lines: [],
        oldOffset: Number(match[1]) - (match[2] === '0' ? 0 : 1),
        newOffset: Number(match[3]) - (match[4] === '0' ? 0 : 1)
      };
      hunks.push(hunk);
    } else if (hunk && line.startsWith('\\')) {
      hunk.lines.at(-1).noNewline = true;
    } else if (hunk && /^[ +\-]/.test(line)) {
      hunk.lines.push({ text: line, id: line[0] === ' ' ? undefined : changes++ });
    }
  }
  if (!changes) throw new UnsupportedDiff('此文件没有可按行处理的文本改动。');
  const version = createHash('sha256').update(before).update(patch).digest('hex');
  const added = /^new file mode (\d+)$/m.exec(text)?.[1];
  const deleted = /^deleted file mode (\d+)$/m.exec(text)?.[1];
  return { path: file.path, hunks, changes, added, deleted, version };
}

// Anchor both diffs at the index. A Git hunk may contain several independently selectable edits.
function indexEdits(diff, staged) {
  const edits = [];
  for (const hunk of diff.hunks) {
    let offset = staged ? hunk.newOffset : hunk.oldOffset;
    let edit;
    for (const line of hunk.lines) {
      if (line.id === undefined) {
        edit = undefined;
        offset++;
        continue;
      }
      if (!edit) {
        edit = { start: offset, end: offset, staged, lines: [] };
        edits.push(edit);
      }
      edit.lines.push(line);
      if (line.text[0] === (staged ? '+' : '-')) edit.end = ++offset;
    }
  }
  return edits;
}

async function readInlineDiff(git, root, state, filename, staged) {
  const cached = state.staged.find(item => item.path === filename);
  const local = state.unstaged.find(item => item.path === filename);
  if (!cached && !local) return;
  const version = await changeVersion(git, root, filename);
  const readSide = async (file, isStaged) => {
    if (!file) return;
    try {
      return await readPartial(git, root, file, isStaged, version);
    } catch (error) {
      // A pure rename or mode change on the other side has no selectable text.
      if (!(error instanceof UnsupportedDiff) || staged === isStaged) throw error;
    }
  };
  const [index, fromHead, toLocal] = await Promise.all([
    cached?.status === 'D' || local?.status === '?' ? '' : git(root, ['show', ':' + filename]),
    readSide(cached, true),
    readSide(local, false)
  ]);
  if (!fromHead && !toLocal) return;
  const source = index ? index.split('\n') : [];
  const trailingNewline = index.endsWith('\n');
  if (trailingNewline) source.pop();
  let edits = [...(fromHead ? indexEdits(fromHead, true) : []), ...(toLocal ? indexEdits(toLocal, false) : [])];
  edits.sort((first, second) => first.start - second.start || first.end - second.end);
  // If a line has three distinct versions, preserve the middle version on an undo.
  const overlap = Boolean(cached && local && (!fromHead || !toLocal || cached.status === 'D' ||
    edits.some((edit, index) => index && edits[index - 1].end > edit.start)));
  if (overlap) edits = edits.filter(edit => edit.staged === staged);
  const lines = [];
  const blocks = [];
  const included = [];
  let position = 0;
  let changes = 0;
  const contextUntil = end => {
    while (position < end) {
      lines.push({ text: ' ' + source[position], noNewline: !trailingNewline && position === source.length - 1 });
      position++;
    }
  };
  for (const edit of edits) {
    if (edit.start > position || !blocks.length) blocks.push([]);
    contextUntil(edit.start);
    for (const line of edit.lines) {
      const id = changes++;
      lines.push({ ...line, id });
      blocks.at(-1).push(id);
      if (edit.staged) included.push(id);
    }
    position = edit.end;
  }
  contextUntil(source.length);
  const baseline = overlap ? (staged ? fromHead : toLocal) : undefined;
  return {
    path: filename, changes, version, included, blocks, hunks: [{ oldOffset: 0, lines }],
    added: baseline ? baseline.added : fromHead?.added || toLocal?.added,
    deleted: baseline ? baseline.deleted : toLocal?.deleted || fromHead?.deleted,
    left: overlap && !staged ? '暂存区' : 'HEAD', right: overlap && staged ? '暂存区' : '工作区',
    canRollback: (!fromHead?.added || overlap) && local?.status !== '?' && !(overlap && staged)
  };
}

// Generate a patch between two selections of the same snapshot, without changing the worktree.
function selectedPatch(diff, ids, reverse, included) {
  const selected = new Set(ids);
  if (!selected.size || [...selected].some(id => !Number.isInteger(id) || id < 0 || id >= diff.changes)) {
    throw new Error('请选择有效的改动行。');
  }
  const wasIncluded = id => included ? included.has(id) : reverse;
  const existsBefore = line => line.id === undefined || (line.text[0] === '+') === wasIncluded(line.id);
  const existsAfter = line => selected.has(line.id) ? (line.text[0] === '+') !== reverse : existsBefore(line);
  const previousCount = included ? included.size : reverse ? diff.changes : 0;
  const nextCount = previousCount + [...selected].reduce((delta, id) =>
    delta + Number(!reverse) - Number(wasIncluded(id)), 0);
  const added = (!previousCount && diff.added) || (previousCount === diff.changes && diff.deleted);
  const deleted = (!nextCount && diff.added) || (nextCount === diff.changes && diff.deleted);
  const left = JSON.stringify('a/' + diff.path);
  const right = JSON.stringify('b/' + diff.path);
  const output = ['diff --git ' + left + ' ' + right];
  if (added) output.push('new file mode ' + added);
  if (deleted) output.push('deleted file mode ' + deleted);
  output.push('--- ' + (added ? '/dev/null' : left), '+++ ' + (deleted ? '/dev/null' : right));
  let oldDelta = 0;
  let newDelta = 0;
  for (const hunk of diff.hunks) {
    const lines = [];
    const oldLast = hunk.lines.findLast(existsBefore);
    const newLast = hunk.lines.findLast(existsAfter);
    let oldCount = 0;
    let newCount = 0;
    let baseCount = 0;
    for (const line of hunk.lines) {
      const oldLine = existsBefore(line);
      const newLine = existsAfter(line);
      if (line.text[0] !== '+') baseCount++;
      if (!oldLine && !newLine) continue;
      if (oldLine) oldCount++;
      if (newLine) newCount++;
      // A formerly unterminated line needs a separator if another selected line follows.
      const oldEnd = line.noNewline && line === oldLast;
      const newEnd = line.noNewline && line === newLast;
      if (oldLine && newLine && oldEnd === newEnd) {
        lines.push(' ' + line.text.slice(1));
        if (oldEnd) lines.push('\\ No newline at end of file');
      } else {
        if (oldLine) lines.push('-' + line.text.slice(1));
        if (oldEnd) lines.push('\\ No newline at end of file');
        if (newLine) lines.push('+' + line.text.slice(1));
        if (newEnd) lines.push('\\ No newline at end of file');
      }
    }
    if (hunk.lines.some(line => selected.has(line.id))) {
      const oldStart = hunk.oldOffset + oldDelta + (oldCount ? 1 : 0);
      const newStart = hunk.oldOffset + newDelta + (newCount ? 1 : 0);
      output.push('@@ -' + oldStart + ',' + oldCount + ' +' + newStart + ',' + newCount + ' @@', lines.join('\n'));
    }
    oldDelta += oldCount - baseCount;
    newDelta += newCount - baseCount;
  }
  return output.join('\n') + '\n';
}

function nativeBlocks(diff) {
  const included = new Set(diff.included);
  const blocks = [];
  let line = 0;
  for (const row of diff.hunks[0].lines) {
    const ids = diff.blocks[blocks.length];
    if (ids && row.id === ids[0]) {
      const count = ids.filter(id => included.has(id)).length;
      blocks.push({ line, checked: count === ids.length, partial: count > 0 && count < ids.length });
    }
    if (!row.text.startsWith('-')) line++;
  }
  return blocks;
}

module.exports = { readPartial, readInlineDiff, selectedPatch, nativeBlocks, UnsupportedDiff };
