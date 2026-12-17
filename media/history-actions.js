let comparison;
let comparisonRequest = 0;

function batchActions() {
  const rows = commits.filter(commit => selectedCommits.has(commit.hash));
  const hashes = rows.map(commit => commit.hash);
  const hasMerge = rows.some(commit => commit.parents.length > 1);
  const operation = (label, action) => ({
    label, enabled: !busy && !hasMerge, reason: hasMerge ? '请单独操作合并提交' : '',
    run: () => operate(action, { hash: hashes[0], hashes })
  });
  const items = [operation('批量拣选…', 'cherryPick'), operation('批量还原…', 'revert')];
  if (hashes.length === 2) {
    const [after, before] = hashes;
    items.push({ label: '比较两次提交', run: () => loadComparison({
      before, after, baseName: before.slice(0, 8), targetName: after.slice(0, 8), revisions: true
    }, true) });
  }
  items.push({ label: '取消多选', run: () => selectCommit(selectedHash) });
  return items;
}

function renderBatchTools() {
  const tools = byId('batchTools');
  tools.hidden = selectedCommits.size < 2;
  if (tools.hidden) return;
  tools.replaceChildren(element('span', '', '已选 ' + selectedCommits.size + ' 条提交'));
  for (const item of batchActions()) {
    const control = button(item.label, '', () => Promise.resolve(item.run()).catch(report));
    control.disabled = item.enabled === false;
    control.title = item.reason || '';
    tools.append(control);
  }
}

function showComparisonView() {
  byId('comparison').hidden = !state || !comparison || view !== 'comparison';
  byId('comparisonTab').hidden = byId('closeComparison').hidden = !comparison;
  byId('comparisonTab').textContent = comparison?.revisions ? '提交比较' : '分支比较';
  byId('comparisonTab').setAttribute('aria-pressed', String(view === 'comparison'));
}

function clearComparison() {
  ++comparisonRequest;
  comparison = undefined;
  if (view === 'comparison') setView('history');
  else showComparisonView();
}

async function openComparison(ref) {
  const repository = root;
  const request = ++comparisonRequest;
  const direction = await call('prepareComparison', { ref }, repository);
  if (request !== comparisonRequest || repository !== root) return;
  await loadComparison(direction);
}

async function loadComparison(direction, allFiles = false) {
  const current = comparison = { ...direction, commits: [], files: [], loading: true, allFiles };
  const list = byId('comparisonCommits');
  list.replaceChildren(element('div', 'hint', '正在读取比较结果…'));
  byId('comparisonDirection').textContent = current.baseName + ' → ' + current.targetName +
    ' · ' + current.targetName + ' 独有的提交';
  byId('comparisonMore').hidden = true;
  renderComparisonFiles();
  setView('comparison');
  try {
    const page = await call('branchComparison', { before: current.before, after: current.after });
    if (comparison !== current) return;
    Object.assign(current, page);
    renderComparisonLog();
    await selectComparisonCommit(current.commits[0]?.hash, 0, allFiles);
  } catch (error) {
    if (comparison !== current) return;
    list.replaceChildren(element('div', 'hint', '无法读取比较结果。'));
    throw error;
  } finally {
    if (comparison === current) {
      current.loading = false;
      renderComparisonFiles();
    }
  }
}

function renderComparisonLog() {
  const list = byId('comparisonCommits');
  list.replaceChildren(...comparison.commits.map(commit => {
    const row = button('', 'commit-row comparison-row', () => selectComparisonCommit(commit.hash).catch(report));
    row.dataset.hash = commit.hash;
    row.setAttribute('aria-pressed', String(comparison.selected === commit.hash));
    const subject = element('span', 'subject', commit.subject || '（无提交说明）');
    subject.title = commit.subject;
    row.append(subject, element('span', 'metadata', commit.author),
      element('time', 'metadata', formatDate(commit.date)), element('code', 'metadata', commit.hash.slice(0, 8)));
    wireCommitMenu(row, commit, () => {
      if (comparison.selected !== commit.hash) selectComparisonCommit(commit.hash).catch(report);
    });
    return row;
  }));
  if (!comparison.commits.length) list.append(element('div', 'hint', '这个方向没有独有提交。'));
  byId('comparisonMore').hidden = !comparison.hasMore;
}

async function selectComparisonCommit(hash, parentIndex = 0, showAll = false) {
  const current = comparison;
  const selection = { hash, parentIndex };
  current.selection = selection;
  current.selected = hash;
  current.detail = undefined;
  current.allFiles = showAll || !hash;
  for (const row of byId('comparisonCommits').querySelectorAll('[data-hash]')) {
    row.setAttribute('aria-pressed', String(row.dataset.hash === hash));
  }
  renderComparisonFiles();
  if (!hash) return;
  const detail = await call('detail', selection);
  if (comparison !== current || current.selection !== selection) return;
  current.detail = detail;
  renderComparisonFiles();
}

function renderComparisonFiles() {
  const { detail, allFiles, before, after, files, loading } = comparison;
  const showAll = Boolean(allFiles);
  byId('comparisonCommitFiles').setAttribute('aria-pressed', String(!showAll));
  byId('comparisonCommitFiles').disabled = !comparison.selected;
  byId('comparisonAllFiles').setAttribute('aria-pressed', String(showAll));
  byId('comparisonAllFiles').disabled = loading;
  const parents = byId('comparisonParents');
  parents.hidden = showAll || !detail || detail.parents.length < 2;
  if (!parents.hidden) {
    parents.replaceChildren(...detail.parents.map((hash, index) => {
      const option = element('option', '', '父提交 ' + (index + 1) + ' · ' + hash.slice(0, 8));
      option.value = index;
      return option;
    }));
    parents.value = detail.parentIndex;
  }
  const list = byId('comparisonFiles');
  if (showAll && loading && !comparison.commits.length) {
    list.replaceChildren(element('div', 'hint', '正在读取分支差异…'));
    return;
  }
  if (!showAll && !detail) {
    list.replaceChildren(element('div', 'hint', comparison.selected ? '正在读取提交…' : '选择一个提交查看改动。'));
    return;
  }
  const rows = showAll ? files.map(file => fileRow(file, { before, after }, undefined, file.path, 'branchDiff'))
    : detail.files.map(file => fileRow(file, { hash: detail.hash, parentIndex: detail.parentIndex }));
  list.replaceChildren(...rows);
  if (!rows.length) list.append(element('div', 'hint', '没有文件差异。'));
}

byId('comparisonTab').addEventListener('click', () => setView('comparison'));
byId('closeComparison').addEventListener('click', clearComparison);
byId('swapBranches').addEventListener('click', () => {
  const { before, after, baseName, targetName, allFiles } = comparison;
  loadComparison({ before: after, after: before, baseName: targetName, targetName: baseName, revisions: comparison.revisions }, allFiles).catch(report);
});
byId('comparisonCommitFiles').addEventListener('click', () => {
  comparison.allFiles = false;
  renderComparisonFiles();
});
byId('comparisonAllFiles').addEventListener('click', () => {
  comparison.allFiles = true;
  renderComparisonFiles();
});
byId('comparisonParents').addEventListener('change', event => {
  selectComparisonCommit(comparison.selected, Number(event.target.value)).catch(report);
});
byId('comparisonMore').addEventListener('click', async event => {
  const current = comparison;
  const trigger = event.currentTarget;
  trigger.disabled = true;
  try {
    const { before, after } = current;
    const page = await call('branchComparison', { before, after, offset: current.commits.length });
    if (comparison !== current) return;
    current.commits.push(...page.commits);
    current.hasMore = page.hasMore;
    renderComparisonLog();
  } catch (error) {
    if (comparison === current) report(error);
  } finally {
    trigger.disabled = false;
  }
});

function wireCommitMenu(row, commit, select) {
  row.setAttribute('aria-haspopup', 'menu');
  const show = async position => {
    if (view === 'history' && selectedCommits.size > 1 && selectedCommits.has(commit.hash)) {
      openPopup(batchActions(), row, position);
      return;
    }
    const repository = root;
    const { hash, parents } = commit;
    const invoke = (label, type, extra, enabled = true) => ({
      label, enabled, run: () => call(type, { hash, ...extra }, repository)
    });
    const operation = (label, action, eligible, reason) => ({
      label, eligible, reason, enabled: !busy && !eligible, run: () => operate(action, { hash }, repository)
    });
    const jump = child => async () => {
      const target = await call('commitRelative', { hash, child }, repository);
      if (!target || repository !== root) return;
      if (view === 'comparison' && comparison?.commits.some(item => item.hash === target)) {
        await selectComparisonCommit(target);
        const row = byId('comparisonCommits').querySelector('[data-hash="' + target + '"]');
        row?.focus();
        row?.scrollIntoView({ block: 'nearest' });
        return;
      }
      setView('history');
      await jumpTo(target);
    };
    const merge = parents.length > 1 ? '（选择父提交）' : '';
    const items = [
      invoke('复制哈希', 'copy'),
      invoke('导出补丁…' + merge, 'exportPatch'),
      operation('拣选…' + merge, 'cherryPick', available => available.cherryPick),
      null,
      operation('检出此版本…', 'checkoutCommit'),
      invoke('与工作区比较…', 'compareWorking'),
      null,
      operation('将当前分支重置到此处…', 'reset', available => available.reset),
      { label: '从此提交开始交互式变基…', enabled: false, eligible: available => available.interactiveRebase,
        reason: '仅适用于当前本地分支历史中的提交', run: () => editRebasePlan(repository, hash) },
      operation('还原提交…' + merge, 'revert', available => available.revert),
      operation('撤销最新提交…', 'undo', available => parents.length === 1 && available.undo,
        '仅适用于有一个父提交、尚未发布的当前分支最新提交，且没有已跟踪改动'),
      null,
      { label: '修改提交说明…', enabled: false, eligible: available => available.reword,
        reason: '仅适用于尚未发布的当前分支最新提交',
        run: () => editCommitMessage(repository, hash) },
      null,
      operation('从此处新建分支…', 'branchFromCommit'),
      operation('从此处新建标签…', 'tagCommit'),
      null,
      { label: '跳转到子提交…', run: jump(true) },
      { label: '跳转到父提交…', enabled: Boolean(parents.length), run: jump(false) }
    ];
    openPopup(items.map(item => item?.eligible ? { ...item, reason: '正在检查 Git 操作是否可用…' } : item), row, position);
    const menu = byId('popup');
    const nodes = [...menu.children];
    const isCurrent = () => !menu.hidden && menu.firstElementChild === nodes[0] && root === repository;
    select();
    const available = await call('commitMenu', { hash }, repository).catch(error => {
      if (isCurrent()) report(error);
    });
    if (!isCurrent()) return;
    items.forEach((item, index) => {
      if (!item?.eligible) return;
      nodes[index].disabled = busy || !available || !item.eligible(available);
      nodes[index].title = available ? item.reason || '' : '无法确认 Git 操作是否可用';
    });
  };
  row.addEventListener('contextmenu', event => {
    event.preventDefault();
    show({ x: event.clientX, y: event.clientY }).catch(report);
  });
  row.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    show().catch(report);
  });
}

async function editCommitMessage(repository, hash) {
  const detail = await call('detail', { hash }, repository);
  if (root !== repository) return;
  const dialog = byId('rewordDialog');
  const input = byId('rewordMessage');
  byId('rewordTitle').textContent = '修改提交说明 · ' + hash.slice(0, 8);
  input.value = detail.message;
  dialog.returnValue = '';
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'save' && input.value.trim() && input.value !== detail.message) {
      operate('reword', { hash, message: input.value }, repository);
    }
  }, { once: true });
  dialog.showModal();
}
