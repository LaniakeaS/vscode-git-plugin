let changeDiff;
let includedLines = new Set();
let diffRequest = 0;
const diffRows = byId('diffRows');
const includeAll = byId('includeAll');

function showChangeDiff(initial) {
  root = initial.root;
  byId('empty').hidden = true;
  byId('changeDiff').hidden = false;
  byId('diffPath').textContent = byId('diffPath').title = initial.path;
  byId('nativeDiff').onclick = () => call('diff').catch(report);
  byId('reloadDiff').onclick = () => refreshChangeDiff(true).catch(report);
  byId('prevBlock').onclick = () => jumpBlock(-1);
  byId('nextBlock').onclick = () => jumpBlock(1);
  includeAll.onchange = () => toggleLines(changeDiff.blocks.flat(), includeAll.checked);
  renderChangeDiff(initial.diff);
}

async function refreshChangeDiff(force = false) {
  if (!root || busy) return;
  const request = ++diffRequest;
  const result = await call('refreshDiff', { force });
  if (request !== diffRequest || busy || !result) return;
  renderChangeDiff(result.diff);
  if (force) notice.hidden = true;
}

function jumpBlock(direction) {
  const blocks = [...diffRows.querySelectorAll('.edit-block')];
  if (direction < 0) blocks.reverse();
  const top = diffRows.getBoundingClientRect().top;
  const target = blocks.find(block => (block.getBoundingClientRect().top - top) * direction > 2) || blocks[0];
  target?.scrollIntoView({ block: 'start' });
}

function syncInclusion() {
  if (!changeDiff) return;
  const total = changeDiff.changes;
  includeAll.checked = includedLines.size === total;
  includeAll.indeterminate = includedLines.size > 0 && !includeAll.checked;
  includeAll.title = includeAll.checked ? '全部取消暂存' : '全部暂存';
  let stagedBlocks = 0;
  let partialBlocks = 0;
  for (const block of diffRows.querySelectorAll('.edit-block')) {
    const ids = changeDiff.blocks[block.dataset.block];
    const count = ids.filter(id => includedLines.has(id)).length;
    const checkbox = block.querySelector('.block-check');
    checkbox.checked = count === ids.length;
    checkbox.indeterminate = count > 0 && !checkbox.checked;
    if (checkbox.checked) stagedBlocks++;
    if (checkbox.indeterminate) partialBlocks++;
    checkbox.title = checkbox.checked ? '取消暂存此代码块' : '暂存此代码块';
    block.classList.toggle('partial', checkbox.indeterminate);
    block.classList.toggle('included', checkbox.checked);
    for (const input of block.querySelectorAll('.line-check')) {
      input.checked = includedLines.has(Number(input.dataset.line));
      input.title = input.checked ? '取消暂存此行' : '暂存此行';
    }
    for (const button of block.querySelectorAll('.restore-lines')) {
      button.hidden = button.dataset.line ? includedLines.has(Number(button.dataset.line)) : checkbox.checked;
    }
  }
  byId('diffSummary').textContent = '已暂存 ' + stagedBlocks + ' / ' + changeDiff.blocks.length + ' 个代码块' +
    (partialBlocks ? ' · ' + partialBlocks + ' 个部分暂存' : '');
  byId('diffSummary').title = '勾选暂存，取消勾选移出暂存区。将鼠标移到行号处可单独勾选一行。';
}

async function toggleLines(ids, checked, rollback = false) {
  if (!changeDiff || busy) return;
  const action = rollback ? 'rollbackLines' : checked ? 'stageLines' : 'unstageLines';
  busy = true;
  ++diffRequest;
  notice.hidden = true;
  const controls = byId('changeDiff').querySelectorAll('input, button');
  for (const control of controls) control.disabled = true;
  let reload = false;
  try {
    const result = await call('operation', { action, ids, token: changeDiff.token });
    if (result?.included) includedLines = new Set(result.included);
    reload = result?.reload;
  } catch (error) {
    report(error);
    reload = true;
  } finally {
    busy = false;
    for (const control of controls) control.disabled = false;
    syncInclusion();
  }
  if (reload) refreshChangeDiff().catch(report);
}

function inclusionBox(className, ids, label) {
  const input = element('input', className);
  input.type = 'checkbox';
  input.setAttribute('aria-label', label);
  input.onchange = () => toggleLines(ids, input.checked);
  return input;
}

function restoreButton(ids, label) {
  const restore = button('↶', 'restore-lines', () => toggleLines(ids, false, true));
  restore.title = label;
  restore.setAttribute('aria-label', label);
  return restore;
}

function diffCell(line, number, other, individual) {
  const cell = element('div', 'diff-cell');
  if (!line) {
    cell.classList.add('filler');
    return cell;
  }
  const text = line.text.slice(1).replace(/\r$/, '');
  const gutter = element('span', 'line-gutter');
  const code = element('code', '', text);
  if (line.id !== undefined) {
    const added = line.text.startsWith('+');
    cell.classList.add(added ? 'added' : 'removed');
    if (individual) {
      const input = inclusionBox('line-check', [line.id], (added ? '新版本' : '原版本') + '第 ' + number + ' 行');
      input.dataset.line = line.id;
      gutter.append(input);
      if (changeDiff.canRollback) {
        const restore = restoreButton([line.id], '回滚此行…');
        restore.dataset.line = line.id;
        gutter.append(restore);
      }
    }
    if (other) highlightDifference(code, text, other.text.slice(1).replace(/\r$/, ''));
  }
  if (line.noNewline) code.append(element('span', 'no-newline', ' ↵ 无末尾换行'));
  cell.append(gutter, element('span', 'line-number', number), code);
  return cell;
}

function highlightDifference(code, text, other) {
  let start = 0;
  let end = 0;
  const length = Math.min(text.length, other.length);
  while (start < length && text[start] === other[start]) start++;
  while (end < length - start && text.at(-1 - end) === other.at(-1 - end)) end++;
  if (start + end === 0 || start + end === text.length) return;
  code.replaceChildren(text.slice(0, start), element('mark', '', text.slice(start, text.length - end)), text.slice(text.length - end));
}

function renderChangeDiff(diff) {
  const scroll = diffRows.scrollTop;
  changeDiff = diff;
  diffRows.replaceChildren();
  byId('diffHead').hidden = !diff;
  byId('prevBlock').disabled = byId('nextBlock').disabled = !diff;
  if (!diff) {
    byId('diffSummary').textContent = '';
    diffRows.append(element('div', 'hint', '当前没有可勾选的文本改动。'));
    return;
  }
  includedLines = new Set(diff.included);
  byId('diffLeft').textContent = diff.left;
  byId('diffRight').textContent = diff.right;
  const lines = diff.hunks[0].lines;
  let left = 1;
  let right = 1;
  let blockIndex = 0;
  const appendContext = (parent, start, end, oldNumber, newNumber) => {
    for (let index = start; index < end; index++) {
      const row = element('div', 'diff-grid');
      row.append(diffCell(lines[index], oldNumber++), element('span', 'diff-divider'), diffCell(lines[index], newNumber++));
      parent.append(row);
    }
  };
  for (let start = 0; start < lines.length;) {
    const changed = lines[start].id !== undefined;
    let end = start + 1;
    while (end < lines.length && (lines[end].id !== undefined) === changed) end++;
    if (!changed) {
      const from = start === 0 ? start : start + 4;
      const to = end === lines.length ? end : end - 4;
      if (to - from > 4) {
        appendContext(diffRows, start, from, left, right);
        const oldNumber = left + from - start;
        const newNumber = right + from - start;
        const fold = button('展开 ' + (to - from) + ' 行未改动的代码', 'context-fold', () => {
          const fragment = document.createDocumentFragment();
          appendContext(fragment, from, to, oldNumber, newNumber);
          fold.replaceWith(fragment);
        });
        diffRows.append(fold);
        appendContext(diffRows, to, end, left + to - start, right + to - start);
      } else appendContext(diffRows, start, end, left, right);
      left += end - start;
      right += end - start;
    } else {
      const block = element('section', 'edit-block');
      block.dataset.block = blockIndex;
      const ids = diff.blocks[blockIndex++];
      const removed = lines.slice(start, end).filter(line => line.text.startsWith('-'));
      const added = lines.slice(start, end).filter(line => line.text.startsWith('+'));
      for (let index = 0; index < Math.max(removed.length, added.length); index++) {
        const row = element('div', 'diff-grid');
        const gutter = element('div', 'diff-divider');
        if (!index) {
          gutter.append(inclusionBox('block-check', ids, '代码块 ' + blockIndex));
          if (diff.canRollback) gutter.append(restoreButton(ids, '回滚此块未暂存的改动…'));
        }
        row.append(diffCell(removed[index], left + index, added[index], ids.length > 1), gutter,
          diffCell(added[index], right + index, removed[index], ids.length > 1));
        block.append(row);
      }
      left += removed.length;
      right += added.length;
      diffRows.append(block);
    }
    start = end;
  }
  syncInclusion();
  diffRows.scrollTop = scroll;
}
